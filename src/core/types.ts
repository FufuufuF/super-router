/** Durable collaboration records; execution and assignment completion are independent. */
export interface WorkerConfig {
  cwd: string
  model?: string
  instructions: string
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  approvalPolicy: 'on-request' | 'never'
}
export interface RouterBinding {
  id: string
  workspace: string
}
export interface Worker {
  id: string
  routerId: string
  name: string
  purpose: string
  config: WorkerConfig
  generation: number
  sessionId?: string
  assignmentId?: string
  paused: boolean
  status: 'initializing' | 'idle' | 'running' | 'unknown' | 'error' | 'approval'
  activityAt: number
  reason?: string
  blockedReason?: string
}
export interface SessionBinding {
  id: string
  workerId: string
  generation: number
  threadId: string
  endpoint: string
  codexVersion: string
  model?: string
}
export interface Assignment {
  id: string
  workerId: string
  brief: string
  rationale: string
  expected: string
  status: 'accepted' | 'working' | 'blocked' | 'completed' | 'cancelling' | 'cancelled'
  createdAt: number
  result?: string
}
export interface Message {
  id: string
  workerId: string
  assignmentId?: string
  generation: number
  direction: 'to_worker' | 'from_worker'
  content: string
  kind?: 'progress' | 'question' | 'blocked' | 'result'
  replyTo?: string
  status:
    'queued' | 'sending' | 'delivered' | 'uncertain' | 'failed' | 'cancelled' | 'recorded' | 'stale'
  createdAt: number
  turnId?: string
}
export interface Effect {
  id: string
  workerId: string
  kind: 'launch' | 'send' | 'notify' | 'interrupt'
  targetId: string
  status: 'pending' | 'running' | 'done' | 'uncertain' | 'failed' | 'cancelled'
  attempts: number
  availableAt: number
  error?: string
  cancellationRequested?: boolean
}
export interface RuntimeEvent {
  id: string
  workerId: string
  at: number
  type: string
  detail: string
}
export interface Credential {
  id: string
  workerId: string
  generation: number
  token: string
}
export interface Records {
  router: RouterBinding
  worker: Worker
  session: SessionBinding
  assignment: Assignment
  message: Message
  effect: Effect
  event: RuntimeEvent
  credential: Credential
}
export interface NativeState {
  status: Worker['status']
  turnId?: string
  reason?: string
}
export interface NativeEvent extends NativeState {
  workerId: string
  generation: number
}
/** Adapters must classify failures before the dispatcher chooses whether an I/O can be retried. */
export class DeliveryError extends Error {
  constructor(
    public readonly kind: 'busy' | 'retry' | 'uncertain' | 'fatal',
    message: string,
  ) {
    super(message)
  }
}
export interface CodexAdapter {
  ensure(worker: Worker, credential: Credential): Promise<Omit<SessionBinding, 'id'>>
  inspect(worker: Worker): Promise<NativeState>
  send(worker: Worker, message: Message): Promise<{ turnId: string }>
  reconcile(worker: Worker, message: Message): Promise<{ turnId: string } | undefined>
  interrupt(worker: Worker): Promise<void>
  close(): Promise<void>
}
export interface RouterInbox {
  send(router: RouterBinding, message: Message): Promise<void>
}
