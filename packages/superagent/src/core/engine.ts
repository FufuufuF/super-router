import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { Store } from './store.ts'
import { Rotations, defaultRotationPolicy, type RotationPolicy } from './rotation.ts'
import type {
  Assignment,
  Credential,
  Effect,
  Message,
  NativeEvent,
  RouterBinding,
  Worker,
} from './types.ts'

const text = z.string().trim().min(1).max(100_000)
export const WorkerInput = z
  .object({
    key: text,
    name: z.string().trim().min(1).max(200),
    purpose: text,
    config: z
      .object({
        cwd: text.refine(isAbsolute, 'cwd must be absolute'),
        model: text.optional(),
        instructions: z.string().max(100_000).default(''),
        sandbox: z
          .enum(['read-only', 'workspace-write', 'danger-full-access'])
          .default('workspace-write'),
        approvalPolicy: z.enum(['on-request', 'never']).default('on-request'),
      })
      .strict(),
  })
  .strict()
export const AssignmentInput = z
  .object({ key: text, workerId: text, brief: text, rationale: text, expected: text })
  .strict()
export const SendInput = z
  .object({
    key: text,
    workerId: text,
    content: text,
    assignmentId: text.optional(),
    replyTo: text.optional(),
  })
  .strict()
export const FeedbackInput = z
  .object({
    key: text.describe(
      'Required stable request key. Use the JSON field "key" and reuse its value when retrying this feedback.',
    ),
    content: text,
    kind: z.enum(['progress', 'question', 'blocked', 'result']),
    assignmentId: text.optional(),
    replyTo: text.optional(),
  })
  .strict()
const id = (prefix: string) => `${prefix}_${randomUUID()}`
const terminal = (assignment: Assignment) => ['completed', 'cancelled'].includes(assignment.status)

/** Deterministic collaboration commands. No network I/O runs inside a transaction. */
export class Engine {
  readonly rotations: Rotations
  constructor(
    readonly store: Store,
    readonly router: RouterBinding,
    private readonly now = Date.now,
    rotationPolicy: RotationPolicy = defaultRotationPolicy,
  ) {
    this.rotations = new Rotations(store, now, rotationPolicy)
    const bindings = store.list('router')
    if (
      bindings.some((binding) => binding.id !== router.id || binding.workspace !== router.workspace)
    )
      throw new Error('State directory belongs to another Router/workspace')
    store.put('router', router)
  }
  create(input: z.input<typeof WorkerInput>): Worker {
    const args = WorkerInput.parse(input)
    return this.store.request(`create:${this.router.id}`, args.key, args, () => {
      const worker: Worker = {
        id: id('worker'),
        routerId: this.router.id,
        name: args.name,
        purpose: args.purpose,
        config: args.config,
        generation: 1,
        paused: false,
        status: 'initializing',
        activityAt: this.now(),
      }
      this.store.put('worker', worker)
      this.store.put('credential', {
        id: `${worker.id}:1`,
        workerId: worker.id,
        generation: 1,
        token: randomBytes(32).toString('hex'),
      })
      this.effect(worker.id, 'launch', worker.id)
      this.event(worker.id, 'worker/created', worker.name)
      return worker
    })
  }
  assign(input: z.infer<typeof AssignmentInput>): Assignment {
    const args = AssignmentInput.parse(input)
    return this.store.request(`assign:${this.router.id}`, args.key, args, () => {
      const worker = this.worker(args.workerId)
      if (worker.rotationId)
        throw new Error('Wait for Worker session rotation before switching assignments')
      if (worker.assignmentId && !terminal(this.store.require('assignment', worker.assignmentId)))
        throw new Error('Worker already has an active assignment')
      if (['running', 'approval', 'unknown', 'error'].includes(worker.status))
        throw new Error('Worker must be initialized and idle before switching assignments')
      if (this.pending(worker.id).length)
        throw new Error('Resolve or deliver earlier messages before switching assignments')
      const assignment: Assignment = {
        id: id('assignment'),
        workerId: worker.id,
        brief: args.brief,
        rationale: args.rationale,
        expected: args.expected,
        status: 'accepted',
        createdAt: this.now(),
      }
      worker.assignmentId = assignment.id
      worker.blockedReason = undefined
      this.store.put('assignment', assignment)
      this.store.put('worker', worker)
      this.enqueue(
        worker,
        `Assignment: ${assignment.id}\nWork: ${args.brief}\nWhy this worker: ${args.rationale}\nExpected result: ${args.expected}`,
        assignment.id,
      )
      this.event(worker.id, 'assignment/accepted', assignment.id)
      return assignment
    })
  }
  send(input: z.infer<typeof SendInput>): Message {
    const args = SendInput.parse(input)
    return this.store.request(`send:${this.router.id}`, args.key, args, () => {
      const worker = this.worker(args.workerId)
      this.checkAssignment(worker, args.assignmentId)
      this.checkReply(worker.id, args.replyTo)
      const active = worker.assignmentId && this.store.require('assignment', worker.assignmentId)
      if (active && active.status === 'cancelling')
        throw new Error('Worker assignment is cancelling')
      return this.enqueue(
        worker,
        args.content,
        args.assignmentId ?? (active && !terminal(active) ? active.id : undefined),
        args.replyTo,
      )
    })
  }
  feedback(credential: Credential, input: z.infer<typeof FeedbackInput>): Message {
    const args = FeedbackInput.parse(input)
    return this.store.request(`feedback:${credential.id}`, args.key, args, () => {
      const worker = this.worker(credential.workerId)
      if (credential.generation > worker.generation)
        throw new Error('Successor session is not active yet')
      const stale = credential.generation !== worker.generation
      if (args.assignmentId) {
        const assignment = this.store.require('assignment', args.assignmentId)
        if (assignment.workerId !== worker.id)
          throw new Error('Assignment belongs to another worker')
      }
      this.checkReply(worker.id, args.replyTo)
      if (!stale) {
        const rotation = worker.rotationId && this.store.require('rotation', worker.rotationId)
        if (rotation && rotation.phase !== 'requested')
          throw new Error(
            'Session handoff must use worker_handoff; ordinary feedback resumes after rotation',
          )
        this.checkAssignment(worker, args.assignmentId)
        const current = worker.assignmentId && this.store.require('assignment', worker.assignmentId)
        if (current && !terminal(current) && args.assignmentId !== current.id)
          throw new Error('Feedback must name the current assignment')
        if (args.kind === 'result' && !args.assignmentId)
          throw new Error('Result feedback requires an assignment')
      }
      const message: Message = {
        id: id('feedback'),
        workerId: worker.id,
        generation: credential.generation,
        assignmentId: args.assignmentId,
        direction: 'from_worker',
        content: args.content,
        kind: args.kind,
        replyTo: args.replyTo,
        status: stale ? 'stale' : 'recorded',
        createdAt: this.now(),
      }
      this.store.put('message', message)
      if (stale) return message
      worker.activityAt = this.now()
      if (args.assignmentId) {
        const assignment = this.store.require('assignment', args.assignmentId)
        if (terminal(assignment) || assignment.status === 'cancelling')
          throw new Error('Assignment is already ended or cancelling')
        if (args.kind === 'result') {
          assignment.status = 'completed'
          assignment.result = args.content
        } else if (args.kind === 'blocked') assignment.status = 'blocked'
        else if (args.kind === 'progress') assignment.status = 'working'
        this.store.put('assignment', assignment)
      }
      if (args.kind === 'blocked') worker.blockedReason = args.content
      else if (args.kind === 'progress' || args.kind === 'result') worker.blockedReason = undefined
      this.store.put('worker', worker)
      if (args.kind !== 'progress') this.effect(worker.id, 'notify', message.id)
      this.event(worker.id, `feedback/${args.kind}`, message.id)
      return message
    })
  }
  authenticate(token: string): Credential | undefined {
    const supplied = Buffer.from(token)
    return this.store.list('credential').find((c) => {
      const expected = Buffer.from(c.token)
      return expected.length === supplied.length && timingSafeEqual(expected, supplied)
    })
  }
  pause(workerId: string, paused: boolean): Worker {
    return this.store.atomic(() => {
      const worker = this.worker(workerId)
      worker.paused = paused
      this.store.put('worker', worker)
      this.event(worker.id, paused ? 'delivery/paused' : 'delivery/resumed', '')
      return worker
    })
  }
  cancel(workerId: string, key: string): Worker {
    return this.store.request(`cancel:${this.router.id}`, key, { workerId }, () => {
      const worker = this.worker(workerId)
      worker.paused = true
      this.rotations.cancel(worker)
      for (const effect of this.store
        .list('effect')
        .filter(
          (e) =>
            e.workerId === workerId &&
            e.kind === 'send' &&
            !['done', 'cancelled'].includes(e.status),
        )) {
        effect.cancellationRequested = true
        if (effect.status === 'pending' || effect.status === 'failed') {
          effect.status = 'cancelled'
          const message = this.store.require('message', effect.targetId)
          message.status = 'cancelled'
          this.store.put('message', message)
        }
        this.store.put('effect', effect)
      }
      if (worker.assignmentId) {
        const assignment = this.store.require('assignment', worker.assignmentId)
        if (!terminal(assignment)) {
          assignment.status = 'cancelling'
          this.store.put('assignment', assignment)
        }
      }
      this.store.put('worker', worker)
      this.effect(workerId, 'interrupt', id('stop'))
      return worker
    })
  }
  /** Explicit reconciliation is required before a delivery with an unknown outcome can be retried. */
  resolveDelivery(messageId: string, decision: 'delivered' | 'not_sent', turnId?: string): Message {
    return this.store.atomic(() => {
      const message = this.store.require('message', messageId)
      this.worker(message.workerId)
      const effect = this.store.require('effect', `send:${messageId}`)
      if (message.status !== 'uncertain' && message.status !== 'failed')
        throw new Error('Message does not need reconciliation')
      if (decision === 'delivered' && !turnId)
        throw new Error('The verified native turn ID is required')
      const worker = this.worker(message.workerId)
      if (decision === 'not_sent' && !effect.cancellationRequested && message.assignmentId)
        this.checkAssignment(worker, message.assignmentId)
      if (decision === 'not_sent' && !worker.paused)
        throw new Error('Pause delivery before resolving a message for retry')
      message.status = decision === 'delivered' ? 'delivered' : 'queued'
      message.turnId = turnId
      effect.status = decision === 'delivered' ? 'done' : 'pending'
      effect.availableAt = this.now()
      effect.attempts = 0
      effect.error = undefined
      if (decision === 'not_sent' && effect.cancellationRequested) {
        effect.status = 'cancelled'
        message.status = 'cancelled'
      }
      this.store.put('message', message)
      this.store.put('effect', effect)
      this.event(worker.id, 'delivery/resolved', `${messageId}: ${decision}`)
      return message
    })
  }
  retryEffect(effectId: string): Effect {
    return this.store.atomic(() => {
      const effect = this.store.require('effect', effectId)
      this.worker(effect.workerId)
      if (effect.kind === 'send') throw new Error('Use delivery reconciliation for messages')
      if (effect.status !== 'failed')
        throw new Error('Only a definitively failed effect can be retried')
      effect.status = 'pending'
      effect.attempts = 0
      effect.availableAt = this.now()
      effect.error = undefined
      this.store.put('effect', effect)
      return effect
    })
  }
  native(event: NativeEvent): void {
    this.store.atomic(() => {
      const worker = this.worker(event.workerId)
      if (worker.generation !== event.generation) {
        this.event(worker.id, 'native/stale', String(event.generation))
        return
      }
      const changed =
        (event.status !== undefined && worker.status !== event.status) ||
        (event.reason !== undefined && worker.reason !== event.reason)
      if (event.status !== undefined) worker.status = event.status
      worker.activityAt = this.now()
      if (event.reason) worker.reason = event.reason
      else if (event.status === 'idle') worker.reason = undefined
      this.store.put('worker', worker)
      if (event.context) this.rotations.usage(worker, event.context)
      if (event.status)
        this.event(worker.id, `native/${event.status}`, event.reason ?? event.turnId ?? '')
      // A native turn ending does not complete its assignment.
      if (changed && (event.status === 'approval' || event.status === 'error')) {
        const message: Message = {
          id: id('notice'),
          workerId: worker.id,
          generation: worker.generation,
          direction: 'from_worker',
          content: event.reason ?? event.status,
          kind: 'blocked',
          status: 'recorded',
          createdAt: this.now(),
        }
        this.store.put('message', message)
        this.effect(worker.id, 'notify', message.id)
      }
    })
  }
  worker(workerId: string): Worker {
    const worker = this.store.require('worker', workerId)
    if (worker.routerId !== this.router.id) throw new Error('Worker belongs to another Router')
    return worker
  }
  pending(workerId: string): Message[] {
    return this.store
      .list('message')
      .filter(
        (m) =>
          m.workerId === workerId &&
          ['queued', 'sending', 'uncertain', 'failed'].includes(m.status),
      )
  }
  view(workerId?: string) {
    const workers = workerId
      ? [this.worker(workerId)]
      : this.store.list('worker').filter((w) => w.routerId === this.router.id)
    return workers.map((worker) => ({
      ...worker,
      assignment: worker.assignmentId
        ? this.store.get('assignment', worker.assignmentId)
        : undefined,
      session: worker.sessionId ? this.store.get('session', worker.sessionId) : undefined,
      pendingMessages: this.pending(worker.id).filter((m) => !m.internal).length,
      rotation: worker.rotationId ? this.rotationView(worker.rotationId) : undefined,
      ...(workerId
        ? {
            messages: this.store
              .list('message')
              .filter((m) => m.workerId === workerId)
              .map((m) =>
                m.internal ? { ...m, content: '[Private runtime handoff message]' } : m,
              ),
            rotations: this.store
              .list('rotation')
              .filter((r) => r.workerId === workerId)
              .map((r) => this.rotationView(r.id)),
            effects: this.store.list('effect').filter((e) => e.workerId === workerId),
            events: this.store
              .list('event')
              .filter((e) => e.workerId === workerId)
              .slice(-100),
          }
        : {}),
    }))
  }
  beforeDelivery(workerId: string, content: string): boolean {
    return this.store.atomic(() => {
      const worker = this.worker(workerId)
      this.rotations.request(worker, content)
      return !worker.rotationId && !worker.paused
    })
  }
  rotationProblem(workerId: string, effectId: string): void {
    const id = `rotation-notice:${effectId}`
    if (this.store.get('message', id)) return
    const worker = this.worker(workerId)
    this.store.put('message', {
      id,
      workerId,
      generation: worker.generation,
      direction: 'from_worker',
      kind: 'blocked',
      status: 'recorded',
      createdAt: this.now(),
      content: `Worker session rotation needs attention. Inspect effect ${effectId}; handoff content remains private.`,
    })
    this.effect(workerId, 'notify', id)
  }
  private rotationView(id: string) {
    const { handoff: _private, ...rotation } = this.store.require('rotation', id)
    return { ...rotation, handoffRecorded: Boolean(_private) }
  }
  event(workerId: string, type: string, detail: string): void {
    this.store.put('event', { id: id('event'), workerId, at: this.now(), type, detail })
  }
  effect(workerId: string, kind: Effect['kind'], targetId: string): void {
    this.store.put('effect', {
      id: `${kind}:${targetId}`,
      kind,
      workerId,
      targetId,
      status: 'pending',
      attempts: 0,
      availableAt: this.now(),
    })
  }
  private enqueue(
    worker: Worker,
    content: string,
    assignmentId?: string,
    replyTo?: string,
  ): Message {
    const message: Message = {
      id: id('message'),
      workerId: worker.id,
      generation: worker.generation,
      assignmentId,
      direction: 'to_worker',
      content,
      replyTo,
      createdAt: this.now(),
      status: 'queued',
    }
    this.store.put('message', message)
    this.effect(worker.id, 'send', message.id)
    this.rotations.request(worker, content)
    return message
  }
  private checkAssignment(worker: Worker, assignmentId?: string): void {
    if (!assignmentId) return
    const assignment = this.store.require('assignment', assignmentId)
    if (assignment.workerId !== worker.id || worker.assignmentId !== assignmentId)
      throw new Error('Assignment is not current for this worker')
    if (terminal(assignment) || assignment.status === 'cancelling')
      throw new Error('Assignment is no longer active')
  }
  private checkReply(workerId: string, replyTo?: string): void {
    if (replyTo && this.store.require('message', replyTo).workerId !== workerId)
      throw new Error('Reply belongs to another worker')
  }
}
