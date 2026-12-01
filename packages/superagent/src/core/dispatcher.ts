import { Engine } from './engine.ts'
import { dispatchRotation } from './dispatch-rotation.ts'
import {
  DeliveryError,
  type CodexAdapter,
  type Effect,
  type RouterInbox,
  type Worker,
} from './types.ts'

export interface DispatcherOptions {
  pollMs: number
  retryMs: number
  maxAttempts: number
  concurrency: number
}
/** Runs independent workers concurrently and serializes each worker's native operations. */
export class Dispatcher {
  private timer?: ReturnType<typeof setInterval>
  private readonly active = new Map<string, Promise<void>>()
  private closing = false
  private recovering?: Promise<void>
  private nextRecovery = 0
  constructor(
    private readonly engine: Engine,
    private readonly codex: CodexAdapter,
    private readonly inbox: RouterInbox,
    private readonly options: DispatcherOptions,
    private readonly report: (error: unknown) => void = () => {},
  ) {}
  private lane(effect: Effect): string {
    return effect.kind === 'notify' ? 'router' : effect.workerId
  }
  start(): void {
    this.recovering = this.recover()
      .catch(this.report)
      .finally(() => {
        this.recovering = undefined
        this.kick()
      })
    this.timer = setInterval(() => {
      if (
        !this.closing &&
        !this.recovering &&
        !this.active.size &&
        Date.now() >= this.nextRecovery &&
        this.engine.store.list('worker').some((w) => w.status === 'unknown' && w.sessionId)
      ) {
        this.nextRecovery = Date.now() + this.options.retryMs
        this.recovering = this.recover()
          .catch(this.report)
          .finally(() => {
            this.recovering = undefined
            this.kick()
          })
      } else this.kick()
    }, this.options.pollMs)
    this.timer.unref()
  }
  kick(): void {
    if (this.closing || this.recovering) return
    const effects = this.engine.store.list('effect')
    const lanes = new Set<string>()
    // Cancellation must reach the native turn even when an earlier delivery is uncertain.
    const priority = (e: Effect) =>
      e.kind === 'interrupt'
        ? 0
        : e.kind === 'retire'
          ? 0.5
          : e.kind === 'send' && this.engine.store.require('message', e.targetId).internal
            ? 1
            : e.kind === 'rotate'
              ? 2
              : 3
    const ordered = [...effects].sort((a, b) => priority(a) - priority(b))
    for (const effect of ordered) {
      if (['done', 'cancelled'].includes(effect.status)) continue
      const lane = this.lane(effect)
      if (lanes.has(lane)) continue
      lanes.add(lane)
      if (
        this.active.has(lane) ||
        this.active.size >= this.options.concurrency ||
        effect.status !== 'pending' ||
        effect.availableAt > Date.now()
      )
        continue
      const worker = this.engine.worker(effect.workerId)
      if (
        effect.kind === 'rotate' &&
        (worker.paused ||
          !worker.sessionId ||
          worker.status === 'running' ||
          worker.status === 'approval')
      )
        continue
      if (
        effect.kind === 'send' &&
        worker.rotationId &&
        !this.engine.store.require('message', effect.targetId).internal
      )
        continue
      if (
        effect.kind === 'send' &&
        (worker.paused ||
          !worker.sessionId ||
          worker.status === 'running' ||
          worker.status === 'approval')
      )
        continue
      const run = this.execute(effect)
        .catch(this.report)
        .finally(() => {
          this.active.delete(lane)
          this.kick()
        })
      this.active.set(lane, run)
    }
  }
  /** Used by the terminal launcher after pausing; no Engine send can still race a human input. */
  async drainWorker(workerId: string): Promise<void> {
    await this.active.get(workerId)
  }
  async settle(): Promise<void> {
    await this.recovering
    this.kick()
    while (this.active.size) await Promise.all(this.active.values())
  }
  async stop(): Promise<void> {
    this.closing = true
    if (this.timer) clearInterval(this.timer)
    await this.recovering
    await Promise.all(this.active.values())
    await this.codex.close()
  }
  async recover(): Promise<void> {
    const store = this.engine.store
    // Commit the uncertain classification before doing any remote read.
    store.atomic(() => {
      for (const effect of store.list('effect').filter((e) => e.status === 'running')) {
        effect.status = effect.kind === 'send' ? 'uncertain' : 'pending'
        effect.availableAt = 0
        store.put('effect', effect)
        if (effect.kind === 'send') {
          const message = store.require('message', effect.targetId)
          message.status = 'uncertain'
          store.put('message', message)
        }
      }
      for (const worker of store.list('worker').filter((w) => w.sessionId)) {
        worker.status = 'unknown'
        worker.reason = 'Reconnecting to native session'
        store.put('worker', worker)
      }
    })
    for (const worker of store.list('worker').filter((w) => w.sessionId)) {
      try {
        const session = await this.codex.ensure(
          worker,
          store.require('credential', `${worker.id}:${worker.generation}`),
        )
        store.put('session', { ...session, id: worker.sessionId! })
        this.engine.native({
          workerId: worker.id,
          generation: worker.generation,
          ...(await this.codex.inspect(worker)),
        })
        for (const effect of store
          .list('effect')
          .filter(
            (e) => e.workerId === worker.id && e.kind === 'send' && e.status === 'uncertain',
          )) {
          const receipt = await this.codex.reconcile(
            worker,
            store.require('message', effect.targetId),
          )
          if (receipt) this.delivered(effect, receipt.turnId)
        }
      } catch (error) {
        this.engine.native({
          workerId: worker.id,
          generation: worker.generation,
          status: 'unknown',
          reason: this.reason(error),
        })
      }
    }
  }
  private async execute(initial: Effect): Promise<void> {
    const store = this.engine.store
    store.atomic(() => {
      initial.status = 'running'
      initial.attempts++
      store.put('effect', initial)
      if (initial.kind === 'send') {
        const message = store.require('message', initial.targetId)
        message.status = 'sending'
        store.put('message', message)
      }
    })
    try {
      const worker = this.engine.worker(initial.workerId)
      if (initial.kind === 'launch') {
        const binding = await this.codex.ensure(
          worker,
          store.require('credential', `${worker.id}:${worker.generation}`),
        )
        store.atomic(() => {
          const current = this.engine.worker(worker.id)
          const session = { ...binding, id: `${worker.id}:${worker.generation}` }
          store.put('session', session)
          current.sessionId = session.id
          current.status = 'idle'
          current.reason = undefined
          store.put('worker', current)
          this.done(initial)
        })
      } else if (initial.kind === 'retire') {
        await this.codex.retire(store.require('session', initial.targetId))
        store.atomic(() => this.done(initial))
      } else if (initial.kind === 'rotate') {
        await dispatchRotation(this.engine, this.codex, initial)
        const current = store.require('effect', initial.id)
        if (current.status === 'running') {
          current.status = 'pending'
          current.attempts = 0
          current.availableAt = Date.now() + this.options.pollMs
          store.put('effect', current)
        }
      } else if (initial.kind === 'send') {
        const message = store.require('message', initial.targetId)
        const state = await this.codex.inspect(worker)
        this.engine.native({ workerId: worker.id, generation: worker.generation, ...state })
        const current = this.engine.worker(worker.id)
        if (current.paused || store.require('effect', initial.id).cancellationRequested)
          throw new DeliveryError('busy', 'Automatic delivery was paused or cancelled')
        if (!message.internal && !this.engine.beforeDelivery(worker.id, message.content))
          throw new DeliveryError('busy', 'Session rotation must finish before delivery')
        const receipt = await this.codex.send(current, message)
        this.delivered(initial, receipt.turnId)
      } else if (initial.kind === 'notify') {
        await this.inbox.send(this.engine.router, store.require('message', initial.targetId))
        store.atomic(() => this.done(initial))
      } else {
        // A cancellation can arrive before launch. There is then nothing native to interrupt.
        if (worker.sessionId) await this.codex.interrupt(worker)
        store.atomic(() => {
          const current = this.engine.worker(worker.id)
          if (current.assignmentId) {
            const assignment = store.require('assignment', current.assignmentId)
            if (assignment.status === 'cancelling') {
              assignment.status = 'cancelled'
              store.put('assignment', assignment)
            }
          }
          current.blockedReason = undefined
          store.put('worker', current)
          this.done(initial)
        })
      }
    } catch (error) {
      const kind =
        error instanceof DeliveryError
          ? error.kind
          : initial.kind === 'send'
            ? 'uncertain'
            : 'retry'
      store.atomic(() => {
        const effect = store.require('effect', initial.id)
        if (effect.status === 'cancelled' || effect.status === 'done') return
        effect.error =
          effect.kind === 'send' && store.require('message', effect.targetId).internal
            ? `Private runtime message delivery: ${kind}; inspect its native history before resolving or retrying`
            : this.reason(error)
        if (kind === 'busy') effect.attempts--
        effect.status =
          kind === 'uncertain'
            ? 'uncertain'
            : effect.cancellationRequested
              ? 'cancelled'
              : kind === 'fatal' || effect.attempts >= this.options.maxAttempts
                ? 'failed'
                : 'pending'
        effect.availableAt =
          Date.now() +
          this.options.retryMs *
            (kind === 'busy' ? 1 : Math.min(32, 2 ** Math.max(0, effect.attempts - 1)))
        store.put('effect', effect)
        if (effect.kind === 'send') {
          const message = store.require('message', effect.targetId)
          message.status =
            effect.status === 'pending'
              ? 'queued'
              : effect.status === 'uncertain'
                ? 'uncertain'
                : effect.status === 'cancelled'
                  ? 'cancelled'
                  : 'failed'
          store.put('message', message)
        }
        this.engine.event(
          effect.workerId,
          `effect/${effect.status}`,
          `${effect.kind}: ${effect.error}`,
        )
        if (
          (effect.kind === 'rotate' ||
            effect.kind === 'retire' ||
            (effect.kind === 'send' && store.require('message', effect.targetId).internal)) &&
          ['failed', 'uncertain'].includes(effect.status)
        )
          this.engine.rotationProblem(effect.workerId, effect.id)
        if (effect.kind === 'launch') {
          const worker = this.engine.worker(effect.workerId)
          worker.status = effect.status === 'pending' ? 'initializing' : 'error'
          worker.reason = effect.error
          store.put('worker', worker)
        }
      })
    }
  }
  private done(effect: Effect): void {
    effect.status = 'done'
    effect.error = undefined
    this.engine.store.put('effect', effect)
  }
  private delivered(effect: Effect, turnId: string): void {
    const store = this.engine.store
    store.atomic(() => {
      const message = store.require('message', effect.targetId)
      message.status = 'delivered'
      message.turnId = turnId
      store.put('message', message)
      if (message.assignmentId) {
        const assignment = store.require('assignment', message.assignmentId)
        if (assignment.status === 'accepted') {
          assignment.status = 'working'
          store.put('assignment', assignment)
        }
      }
      this.done(effect)
    })
  }
  private reason(error: unknown): string {
    let reason = error instanceof Error ? error.message : String(error)
    for (const credential of this.engine.store.list('credential'))
      reason = reason.replaceAll(credential.token, '[redacted]')
    return reason.slice(0, 2000)
  }
}
