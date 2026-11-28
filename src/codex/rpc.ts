import WebSocket from 'ws'
import { z } from 'zod'
import { DeliveryError } from '../core/types.ts'

const Frame = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
})
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}
type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}
/** Authenticated app-server client; approvals stay pending for the native terminal. */
export class RpcClient {
  private seq = 0
  private readonly pending = new Map<number, Pending>()
  private intentional = false
  private constructor(
    private readonly socket: WebSocket,
    private readonly timeoutMs: number,
    private readonly event: (method: string, params: unknown, request: boolean) => void,
    private readonly disconnected: () => void,
  ) {
    socket.on('message', (data) => {
      let raw: unknown
      try {
        raw = JSON.parse(data.toString())
      } catch {
        this.socket.close(1002, 'Invalid JSON')
        return
      }
      const parsed = Frame.safeParse(raw)
      if (!parsed.success) {
        this.socket.close(1002, 'Invalid RPC frame')
        return
      }
      const frame = parsed.data
      if (frame.method) {
        this.event(frame.method, frame.params, frame.id !== undefined)
        return
      }
      const pending = typeof frame.id === 'number' ? this.pending.get(frame.id) : undefined
      if (!pending) return
      this.pending.delete(frame.id as number)
      clearTimeout(pending.timer)
      if (frame.error) pending.reject(new RpcError(frame.error.code, frame.error.message))
      else pending.resolve(frame.result)
    })
    socket.on('close', () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(
          new DeliveryError('uncertain', 'Codex connection closed before acknowledgement'),
        )
      }
      this.pending.clear()
      if (!this.intentional) this.disconnected()
    })
    // The close handler reports transport failure without exposing authorization headers.
    socket.on('error', () => {})
  }
  static async connect(
    endpoint: string,
    token: string,
    timeoutMs: number,
    event: (method: string, params: unknown, request: boolean) => void = () => {},
    disconnected: () => void = () => {},
  ): Promise<RpcClient> {
    const socket = new WebSocket(endpoint, {
      headers: { Authorization: `Bearer ${token}` },
      handshakeTimeout: Math.min(timeoutMs, 2000),
      maxPayload: 32 * 1024 * 1024,
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', () =>
        reject(new DeliveryError('retry', 'Cannot connect to managed Codex app-server')),
      )
    })
    const client = new RpcClient(socket, timeoutMs, event, disconnected)
    try {
      await client.call('initialize', {
        clientInfo: { name: 'dsh_superagent', title: 'DSH Superagent', version: '0.1.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      })
      socket.send(JSON.stringify({ method: 'initialized', params: {} }))
      return client
    } catch (error) {
      client.close()
      throw error
    }
  }
  get alive(): boolean {
    return this.socket.readyState === WebSocket.OPEN
  }
  call(method: string, params: unknown): Promise<unknown> {
    if (!this.alive)
      return Promise.reject(new DeliveryError('retry', 'Codex connection is not open'))
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new DeliveryError('uncertain', `${method} acknowledgement timed out`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (!error || !this.pending.has(id)) return
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new DeliveryError('uncertain', `${method} transport failed`))
      })
    })
  }
  close(): void {
    this.intentional = true
    this.socket.terminate()
  }
}
