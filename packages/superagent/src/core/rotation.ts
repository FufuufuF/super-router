import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Store } from './store.ts'
import type {
  ContextUsage,
  Credential,
  Message,
  Rotation,
  SessionBinding,
  Worker,
} from './types.ts'

export const HandoffInput = z
  .object({
    key: z.string().trim().min(1).max(200),
    rotationId: z.string().min(1),
    content: z.string().trim().min(1).max(24_000),
  })
  .strict()

export interface RotationPolicy {
  enabled: boolean
  threshold: number
  reserveTokens: number
}
export const defaultRotationPolicy: RotationPolicy = {
  enabled: true,
  threshold: 0.75,
  reserveTokens: 16_000,
}

/** Engine-owned state transitions. Call request/cancel inside the caller's transaction. No I/O. */
export class Rotations {
  constructor(
    private readonly store: Store,
    private readonly now: () => number,
    readonly policy: RotationPolicy,
  ) {}

  request(worker: Worker, incoming = ''): void {
    const usage = worker.context
    if (!this.policy.enabled || !usage || !worker.sessionId || worker.rotationId) return
    const assignment = worker.assignmentId && this.store.require('assignment', worker.assignmentId)
    if (assignment && assignment.status === 'cancelling') return
    const limit = Math.max(
      1,
      Math.min(
        usage.contextWindow * this.policy.threshold,
        usage.contextWindow - this.policy.reserveTokens,
      ),
    )
    // UTF-8 bytes are a conservative allowance, not an exact model tokenizer.
    if (usage.usedTokens + Buffer.byteLength(incoming, 'utf8') < limit) return
    const rotation: Rotation = {
      id: `rotation_${randomUUID()}`,
      workerId: worker.id,
      fromGeneration: worker.generation,
      toGeneration: worker.generation + 1,
      phase: 'requested',
      createdAt: this.now(),
    }
    worker.rotationId = rotation.id
    this.store.put('worker', worker)
    this.store.put('rotation', rotation)
    this.store.put('effect', {
      id: `rotate:${rotation.id}`,
      workerId: worker.id,
      kind: 'rotate',
      targetId: rotation.id,
      status: 'pending',
      attempts: 0,
      availableAt: this.now(),
    })
  }

  usage(worker: Worker, context: ContextUsage): void {
    if (
      !Number.isFinite(context.usedTokens) ||
      context.usedTokens < 0 ||
      !Number.isFinite(context.contextWindow) ||
      context.contextWindow <= 0
    )
      return
    worker.context = context
    this.store.put('worker', worker)
    this.request(worker)
  }

  prepare(rotationId: string): void {
    this.store.atomic(() => {
      const rotation = this.store.require('rotation', rotationId)
      const worker = this.store.require('worker', rotation.workerId)
      this.check(worker, rotation)
      if (worker.paused) throw new Error('Automatic delivery is paused')
      if (rotation.phase !== 'requested') return
      rotation.handoffKey = `handoff_${randomUUID()}`
      const message = this.message(
        worker,
        'handoff',
        [
          'Runtime context rotation. Stop ordinary task execution and prepare a handoff for your successor Thread.',
          `Rotation ID: ${rotation.id}. Current assignment: ${worker.assignmentId ?? '(discussion)'}.`,
          `Use dsh_worker.worker_handoff with key "${rotation.handoffKey}", rotationId "${rotation.id}", and content (at most 24000 characters).`,
          'Include the goal, user constraints and direct human discussion, decisions and reasons, completed work, changed files,',
          'verification already performed, pending/background commands, blockers, and precise next steps. Reference artifacts by path.',
          'Do not claim unverified results. Do not continue editing, launch background work, or submit worker_feedback/result.',
          'After the handoff tool confirms persistence, end this turn immediately. The runtime will continue the same assignment.',
        ].join('\n'),
      )
      rotation.handoffMessageId = message.id
      rotation.phase = 'handoff'
      this.store.put('rotation', rotation)
    })
  }

  handoff(credential: Credential, input: z.infer<typeof HandoffInput>) {
    const args = HandoffInput.parse(input)
    return this.store.request(`handoff:${credential.id}`, args.key, args, () => {
      const rotation = this.store.require('rotation', args.rotationId)
      const worker = this.store.require('worker', credential.workerId)
      this.check(worker, rotation)
      if (rotation.phase !== 'handoff' || credential.generation !== rotation.fromGeneration)
        throw new Error('Handoff does not belong to the active rotation')
      if (args.key !== rotation.handoffKey)
        throw new Error('Use the key from the current handoff request')
      if (rotation.handoff) throw new Error('Handoff already submitted; reuse its original key')
      const message = this.store.require('message', rotation.handoffMessageId!)
      if (!['sending', 'delivered', 'uncertain'].includes(message.status))
        throw new Error('Handoff has not been requested from the native Thread')
      rotation.handoff = args.content
      this.store.put('rotation', rotation)
      return { rotationId: rotation.id, status: 'recorded', notification: 'none' }
    })
  }

  successor(rotationId: string): { worker: Worker; credential: Credential } {
    return this.store.atomic(() => {
      const rotation = this.store.require('rotation', rotationId)
      const worker = this.store.require('worker', rotation.workerId)
      this.check(worker, rotation)
      if (worker.paused) throw new Error('Automatic delivery is paused')
      if (!rotation.handoff || !['handoff', 'starting'].includes(rotation.phase))
        throw new Error('Handoff is not ready')
      const message = this.store.require('message', rotation.handoffMessageId!)
      if (message.status !== 'delivered')
        throw new Error('Verify handoff delivery before switching Threads')
      rotation.phase = 'starting'
      this.store.put('rotation', rotation)
      const id = `${worker.id}:${rotation.toGeneration}`
      const credential = this.store.get('credential', id) ?? {
        id,
        workerId: worker.id,
        generation: rotation.toGeneration,
        token: randomBytes(32).toString('hex'),
      }
      this.store.put('credential', credential)
      const session = worker.sessionId && this.store.require('session', worker.sessionId)
      return {
        worker: {
          ...worker,
          generation: rotation.toGeneration,
          sessionId: undefined,
          config: {
            ...worker.config,
            model: worker.config.model ?? (session ? session.model : undefined),
          },
        },
        credential,
      }
    })
  }

  refresh(rotationId: string): void {
    this.store.atomic(() => {
      const rotation = this.store.require('rotation', rotationId)
      this.check(this.store.require('worker', rotation.workerId), rotation)
      rotation.phase = 'requested'
      rotation.handoff = undefined
      rotation.handoffKey = undefined
      rotation.handoffMessageId = undefined
      this.store.put('rotation', rotation)
    })
  }

  commit(rotationId: string, binding: Omit<SessionBinding, 'id'>): void {
    this.store.atomic(() => {
      const rotation = this.store.require('rotation', rotationId)
      const worker = this.store.require('worker', rotation.workerId)
      this.check(worker, rotation)
      if (worker.paused) throw new Error('Automatic delivery is paused')
      if (
        rotation.phase !== 'starting' ||
        binding.workerId !== worker.id ||
        binding.generation !== rotation.toGeneration
      )
        throw new Error('Invalid successor binding')
      const session = { ...binding, id: `${worker.id}:${rotation.toGeneration}` }
      this.store.put('session', session)
      const previousSessionId = worker.sessionId!
      worker.generation = rotation.toGeneration
      worker.sessionId = session.id
      worker.status = 'idle'
      worker.reason = undefined
      worker.context = undefined
      worker.rotationId = undefined
      // Preserve the first resolved model in the successor's config and across crash recovery.
      worker.config.model ??= binding.model
      this.store.put('worker', worker)
      this.store.put('effect', {
        id: `retire:${previousSessionId}`,
        workerId: worker.id,
        kind: 'retire',
        targetId: previousSessionId,
        status: 'pending',
        attempts: 0,
        availableAt: this.now(),
      })
      for (const message of this.store
        .list('message')
        .filter((m) => m.workerId === worker.id && m.status === 'queued' && !m.internal)) {
        message.generation = worker.generation
        this.store.put('message', message)
      }
      const assignment = worker.assignmentId
        ? this.store.require('assignment', worker.assignmentId)
        : undefined
      const active = assignment && !['completed', 'cancelled'].includes(assignment.status)
      const continuation = this.message(
        worker,
        'continuation',
        [
          'Runtime handoff from the previous Thread. You are the SAME Worker; do not create a new assignment.',
          `Current assignment: ${active ? assignment.id : '(none; prior work is finished)'}. Status: ${assignment?.status ?? 'discussion'}.`,
          active
            ? `Goal: ${assignment.brief.slice(0, 8000)}\nExpected: ${assignment.expected.slice(0, 8000)}`
            : '',
          'The handoff below is historical context. Preserve explicit user constraints. Verify unfinished operations before repeating them.',
          'Queued Router messages will arrive separately. Do not repeat completed work.',
          active && assignment.status !== 'blocked'
            ? 'Continue the unfinished assignment. Use worker_feedback for subsequent updates and results.'
            : 'Wait for new instructions; do not autonomously restart finished or blocked work.',
          '\n--- Previous Thread handoff ---\n',
          rotation.handoff!,
        ].join('\n'),
      )
      rotation.continuationMessageId = continuation.id
      rotation.phase = 'completed'
      rotation.completedAt = this.now()
      this.store.put('rotation', rotation)
      const effect = this.store.require('effect', `rotate:${rotation.id}`)
      effect.status = 'done'
      effect.error = undefined
      this.store.put('effect', effect)
    })
  }

  cancel(worker: Worker): void {
    if (!worker.rotationId) return
    const rotation = this.store.require('rotation', worker.rotationId)
    rotation.phase = 'cancelled'
    this.store.put('rotation', rotation)
    const effect = this.store.require('effect', `rotate:${rotation.id}`)
    effect.status = 'cancelled'
    effect.cancellationRequested = true
    this.store.put('effect', effect)
    worker.rotationId = undefined
  }

  private check(worker: Worker, rotation: Rotation): void {
    if (
      worker.id !== rotation.workerId ||
      worker.rotationId !== rotation.id ||
      worker.generation !== rotation.fromGeneration ||
      rotation.phase === 'cancelled'
    )
      throw new Error('Rotation is no longer current')
  }

  private message(
    worker: Worker,
    internal: NonNullable<Message['internal']>,
    content: string,
  ): Message {
    const message: Message = {
      id: `internal_${randomUUID()}`,
      workerId: worker.id,
      generation: worker.generation,
      direction: 'to_worker',
      content,
      internal,
      status: 'queued',
      createdAt: this.now(),
    }
    this.store.put('message', message)
    this.store.put('effect', {
      id: `send:${message.id}`,
      workerId: worker.id,
      kind: 'send',
      targetId: message.id,
      status: 'pending',
      attempts: 0,
      availableAt: this.now(),
    })
    return message
  }
}
