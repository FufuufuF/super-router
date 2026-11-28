import type { Engine } from './engine.ts'
import { DeliveryError, type CodexAdapter, type Effect } from './types.ts'

/** One bounded step, serialized in the Worker's normal dispatcher lane. */
export async function dispatchRotation(
  engine: Engine,
  codex: CodexAdapter,
  effect: Effect,
): Promise<void> {
  const rotation = engine.store.require('rotation', effect.targetId)
  const worker = engine.worker(effect.workerId)
  if (worker.paused) throw new DeliveryError('busy', 'Automatic delivery is paused')
  if (rotation.phase === 'completed' || rotation.phase === 'cancelled') return
  if (
    engine
      .pending(worker.id)
      .some((m) => !m.internal && ['sending', 'uncertain', 'failed'].includes(m.status))
  )
    throw new DeliveryError('busy', 'Resolve earlier deliveries before rotating the session')
  const state = await codex.inspect(worker)
  engine.native({ workerId: worker.id, generation: worker.generation, ...state })
  if (state.status !== 'idle')
    throw new DeliveryError('busy', 'Waiting for a native idle boundary to rotate')
  if (rotation.phase === 'requested') {
    engine.rotations.prepare(rotation.id)
    return
  }
  const message = engine.store.require('message', rotation.handoffMessageId!)
  if (message.status !== 'delivered')
    throw new DeliveryError('busy', 'Waiting for verified handoff request delivery')
  if ((await codex.latestTurnId(worker)) !== message.turnId) {
    engine.rotations.refresh(rotation.id)
    return
  }
  if (!rotation.handoff)
    throw new DeliveryError(
      'fatal',
      'Handoff turn ended without worker_handoff; open the old Thread and submit the requested handoff, then retry the rotation effect',
    )
  const next = engine.rotations.successor(rotation.id)
  const binding = await codex.ensure(next.worker, next.credential)
  if ((await codex.inspect(next.worker)).status !== 'idle')
    throw new DeliveryError('busy', 'Successor Thread is not idle')
  // Recheck the old Thread after preparing the successor, including direct human input.
  if ((await codex.inspect(worker)).status !== 'idle')
    throw new DeliveryError('busy', 'Old Thread became active during rotation')
  if ((await codex.latestTurnId(worker)) !== message.turnId) {
    engine.rotations.refresh(rotation.id)
    return
  }
  engine.rotations.commit(rotation.id, binding)
}
