import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { Engine, FeedbackInput } from '../core/engine.ts'
import { HandoffInput } from '../core/rotation.ts'

export interface LocalServerOptions {
  port: number
  controlToken?: string
  pause: (workerId: string) => Promise<void>
  kick: () => void
  view: (workerId?: string) => unknown
  report: (error: unknown) => void
}
const Command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('pause'), workerId: z.string() }).strict(),
  z.object({ action: z.literal('resume'), workerId: z.string() }).strict(),
  z.object({ action: z.literal('status'), workerId: z.string().optional() }).strict(),
])
/** Loopback-only MCP endpoint. The bearer token, never a request field, selects the Worker. */
export class LocalServer {
  readonly controlToken: string
  private readonly server
  private endpoint?: string
  constructor(
    private readonly engine: Engine,
    private readonly options: LocalServerOptions,
  ) {
    this.controlToken = options.controlToken ?? randomBytes(32).toString('hex')
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((error) => {
        options.report(error)
        if (!res.headersSent) respond(res, 500, { error: 'Local request failed' })
        else res.end()
      })
    })
    this.server.requestTimeout = 30_000
    this.server.headersTimeout = 10_000
  }
  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.options.port, '127.0.0.1', resolve)
    })
    const address = this.server.address()
    if (!address || typeof address === 'string')
      throw new Error('Local MCP did not bind a loopback port')
    this.endpoint = `http://127.0.0.1:${address.port}`
    return this.endpoint
  }
  async close(): Promise<void> {
    if (!this.server.listening) return
    this.server.closeIdleConnections()
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve())),
    )
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin || req.headers.host !== new URL(this.endpoint!).host) {
      respond(res, 403, { error: 'Only direct loopback clients are allowed' })
      return
    }
    const token = req.headers.authorization?.replace(/^Bearer /, '') ?? ''
    if (req.url === '/control') {
      if (!equal(token, this.controlToken)) {
        respond(res, 401, { error: 'Unauthorized' })
        return
      }
      if (req.method !== 'POST') {
        respond(res, 405, { error: 'POST required' })
        return
      }
      let command: z.infer<typeof Command>
      try {
        command = Command.parse(await body(req))
      } catch {
        respond(res, 400, { error: 'Invalid control request' })
        return
      }
      try {
        if (command.action === 'pause') {
          this.engine.pause(command.workerId, true)
          await this.options.pause(command.workerId)
        }
        if (command.action === 'resume') {
          this.engine.pause(command.workerId, false)
          this.options.kick()
        }
        respond(res, 200, { workers: this.options.view(command.workerId) })
      } catch (error) {
        respond(res, 409, { error: error instanceof Error ? error.message : 'Control failed' })
      }
      return
    }
    if (req.url !== '/mcp') {
      respond(res, 404, { error: 'Not found' })
      return
    }
    const credential = this.engine.authenticate(token)
    if (!credential) {
      respond(res, 401, { error: 'Unauthorized' })
      return
    }
    if (req.method !== 'POST') {
      respond(res, 405, { error: 'POST required' })
      return
    }
    let data: unknown
    try {
      data = await body(req)
    } catch {
      respond(res, 400, { error: 'Invalid JSON or body exceeds 256 KiB' })
      return
    }
    const mcp = new McpServer({ name: 'dsh-worker', version: '0.1.0' })
    mcp.registerTool(
      'worker_feedback',
      {
        description:
          'Persist progress, a question, a blocker or an assignment result. Questions, blockers and results notify the Router asynchronously. Reuse key on retry; success means stored, not read.',
        inputSchema: FeedbackInput,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args) => {
        try {
          const message = this.engine.feedback(credential, args)
          this.options.kick()
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  feedbackId: message.id,
                  status: message.status,
                  notification:
                    args.kind === 'progress' || message.status === 'stale' ? 'none' : 'queued',
                }),
              },
            ],
          }
        } catch (error) {
          return {
            isError: true,
            content: [
              { type: 'text', text: error instanceof Error ? error.message : 'Feedback rejected' },
            ],
          }
        }
      },
    )
    mcp.registerTool(
      'worker_handoff',
      {
        description:
          'Submit a private runtime-requested session handoff. Does not finish the assignment or notify the Router. Only use with the rotationId provided by the runtime; reuse key on retry.',
        inputSchema: HandoffInput,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args) => {
        try {
          const receipt = this.engine.rotations.handoff(credential, args)
          this.options.kick()
          return { content: [{ type: 'text', text: JSON.stringify(receipt) }] }
        } catch (error) {
          return {
            isError: true,
            content: [
              { type: 'text', text: error instanceof Error ? error.message : 'Handoff rejected' },
            ],
          }
        }
      },
    )
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    await mcp.connect(transport)
    try {
      await transport.handleRequest(req, res, data)
    } finally {
      await mcp.close()
    }
  }
}
function equal(a: string, b: string): boolean {
  const left = Buffer.from(a),
    right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
function respond(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}
async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > 256 * 1024) throw new Error('Body too large')
    chunks.push(buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
