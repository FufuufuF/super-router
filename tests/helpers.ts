import { Engine } from '../packages/superagent/src/core/engine.ts'
import { Store } from '../packages/superagent/src/core/store.ts'
import type {
  CodexAdapter,
  Credential,
  Message,
  NativeState,
  Worker,
} from '../packages/superagent/src/core/types.ts'

export const workerInput = (key = 'worker') => ({
  key,
  name: key,
  purpose: 'Test worker',
  config: { cwd: '/tmp' },
})
export const assignmentInput = (workerId: string, key = 'assignment') => ({
  workerId,
  key,
  brief: 'Investigate a bug',
  rationale: 'Owns this area',
  expected: 'A tested fix',
})
export function setup(path = ':memory:') {
  const store = new Store(path)
  const engine = new Engine(store, { id: 'router', workspace: '/tmp' })
  return { store, engine }
}
export class FakeCodex implements CodexAdapter {
  sent: Message[] = []
  interrupted: string[] = []
  states = new Map<string, NativeState>()
  receipts = new Map<string, { turnId: string }>()
  sendHook?: (worker: Worker, message: Message) => Promise<{ turnId: string }>
  async ensure(worker: Worker, _credential: Credential) {
    return {
      workerId: worker.id,
      generation: worker.generation,
      threadId: `thread:${worker.id}`,
      endpoint: 'ws://127.0.0.1:1234',
      codexVersion: '0.172.0',
    }
  }
  async inspect(worker: Worker): Promise<NativeState> {
    return this.states.get(worker.id) ?? { status: 'idle' }
  }
  async send(worker: Worker, message: Message) {
    this.sent.push(message)
    return this.sendHook ? this.sendHook(worker, message) : { turnId: `turn:${message.id}` }
  }
  async reconcile(_worker: Worker, message: Message) {
    return this.receipts.get(message.id)
  }
  async interrupt(worker: Worker) {
    this.interrupted.push(worker.id)
  }
  async retire() {}
  async latestTurnId(worker: Worker) {
    const message = this.sent.filter((m) => m.workerId === worker.id).at(-1)
    return message ? (this.receipts.get(message.id)?.turnId ?? `turn:${message.id}`) : undefined
  }
  async close() {}
}
