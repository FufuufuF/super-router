import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, openSync, closeSync, writeFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import {
  DeliveryError,
  type CodexAdapter,
  type ContextUsage,
  type Credential,
  type Message,
  type NativeEvent,
  type NativeState,
  type SessionBinding,
  type Worker,
} from '../core/types.ts'
import { readManifest, savePrivate, manifestPath, type Manifest } from './files.ts'
import { RpcClient, RpcError } from './rpc.ts'

const Turn = z.object({
  id: z.string(),
  status: z.string(),
  items: z
    .array(
      z
        .object({
          type: z.string(),
          clientId: z.string().nullish(),
          content: z
            .array(z.object({ type: z.string(), text: z.string().optional() }).passthrough())
            .optional(),
        })
        .passthrough(),
    )
    .default([]),
})
const TokenUsageNotification = z.object({
  threadId: z.string(),
  tokenUsage: z.object({
    last: z.object({ totalTokens: z.number().int().nonnegative() }),
    modelContextWindow: z.number().int().positive().nullish(),
  }),
})
const Thread = z.object({
  id: z.string(),
  status: z.object({ type: z.string(), activeFlags: z.array(z.string()).optional() }),
  turns: z.array(Turn).default([]),
})
const ThreadResponse = z.object({ thread: Thread })
const TurnsResponse = z.object({ data: z.array(Turn), nextCursor: z.string().nullish() })
const Event = z
  .object({
    threadId: z.string().optional(),
    turn: Turn.optional(),
    status: z.object({ type: z.string(), activeFlags: z.array(z.string()).optional() }).optional(),
  })
  .passthrough()
export interface AdapterOptions {
  workerToolNames?: string[]
  workerInstructions?: string
  stateDir: string
  binary: string
  expectedVersion: string
  mcpUrl: string
  rpcTimeoutMs: number
  startupTimeoutMs: number
}
type Connection = { client: RpcClient; manifest: Manifest }
const marker = (message: Message) => `[dsh-message:${message.id}]`
export const workerInstructions = `You are a persistent Codex Worker managed by DSH Superagent. Work on the current assignment; do not create subordinate workers. Use the dsh_worker MCP tool worker_feedback to report progress, questions, blockers, and final results. Include the assignment ID from the assignment message while that assignment is active. After a result report, omit assignmentId for further discussion until a new assignment arrives. Reuse the same idempotency key when retrying the same report. A result report ends the assignment; an ordinary reply or turn ending does not. Direct human discussion remains in this native thread; report only necessary conclusions. Feedback acknowledgement means persisted, not read or answered by the Router. Router responses arrive later as native messages. When the runtime requests context rotation, use worker_handoff with its rotation ID to submit a private summary, then end the turn. This is not an assignment result; never send the handoff through worker_feedback.`

/** One authenticated app-server per generation; superseded processes are retired after binding. */
export class NativeCodexAdapter implements CodexAdapter {
  private readonly connections = new Map<string, Connection>()
  private readonly credentials = new Map<string, Credential>()
  private readonly contexts = new Map<string, ContextUsage>()
  constructor(
    private readonly options: AdapterOptions,
    private readonly onEvent: (event: NativeEvent) => void,
  ) {}
  private path(worker: Worker): string {
    return manifestPath(this.options.stateDir, worker.id, worker.generation)
  }
  private key(worker: Worker): string {
    return `${worker.id}:${worker.generation}`
  }
  async ensure(worker: Worker, credential: Credential) {
    this.credentials.set(this.key(worker), credential)
    const existing = this.connections.get(this.key(worker))
    if (existing?.client.alive) return this.binding(worker, existing.manifest)
    if (!statSync(worker.config.cwd).isDirectory())
      throw new DeliveryError('fatal', 'Worker cwd is not a directory')
    let version: string
    try {
      version = execFileSync(this.options.binary, ['--version'], {
        encoding: 'utf8',
        timeout: 5000,
      })
        .trim()
        .replace(/^codex-cli\s+/, '')
    } catch {
      throw new DeliveryError('fatal', 'Cannot run configured Codex binary')
    }
    if (version !== this.options.expectedVersion)
      throw new DeliveryError(
        'fatal',
        `Codex version mismatch: expected ${this.options.expectedVersion}, got ${version}`,
      )
    const configHash = createHash('sha256')
      .update(JSON.stringify({ config: worker.config, mcpUrl: this.options.mcpUrl }))
      .digest('hex')
    let manifest = readManifest(this.path(worker))
    if (
      manifest &&
      (manifest.workerId !== worker.id ||
        manifest.generation !== worker.generation ||
        manifest.configHash !== configHash ||
        manifest.codexVersion !== version)
    )
      throw new DeliveryError(
        'fatal',
        'Saved native configuration is incompatible; refusing silent replacement',
      )
    let client: RpcClient | undefined
    if (manifest) {
      try {
        client = await this.connect(worker, manifest)
      } catch (error) {
        if (manifest.pid && alive(manifest.pid))
          throw new DeliveryError(
            'retry',
            'Saved process is still alive but unreachable; refusing to start a second executor',
          )
      }
    }
    if (!client) {
      if (!manifest)
        manifest = {
          workerId: worker.id,
          generation: worker.generation,
          configHash,
          endpoint: '',
          token: randomBytes(32).toString('hex'),
          creating: false,
          registered: false,
          codexVersion: version,
          binary: this.options.binary,
        }
      manifest.endpoint = `ws://127.0.0.1:${await freePort()}`
      const dir = dirname(this.path(worker))
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const tokenFile = join(dir, 'native-token')
      writeFileSync(tokenFile, manifest.token, { mode: 0o600 })
      savePrivate(this.path(worker), manifest)
      const log = openSync(join(dir, 'app-server.log'), 'a', 0o600)
      const child = spawn(
        this.options.binary,
        [
          'app-server',
          '--listen',
          manifest.endpoint,
          '--ws-auth',
          'capability-token',
          '--ws-token-file',
          tokenFile,
          '-c',
          `mcp_servers={dsh_worker={url=${JSON.stringify(this.options.mcpUrl)},bearer_token_env_var="DSH_WORKER_TOKEN",required=true}}`,
        ],
        {
          cwd: worker.config.cwd,
          env: { ...workerEnvironment(), DSH_WORKER_TOKEN: credential.token },
          detached: true,
          stdio: ['ignore', log, log],
        },
      )
      closeSync(log)
      let failed = false
      child.on('error', () => {
        failed = true
      })
      child.unref()
      manifest.pid = child.pid
      savePrivate(this.path(worker), manifest)
      const deadline = Date.now() + this.options.startupTimeoutMs
      while (Date.now() < deadline && !failed) {
        try {
          client = await this.connect(worker, manifest)
          break
        } catch {
          await delay(100)
        }
      }
      if (!client)
        throw new DeliveryError(
          'retry',
          'Codex app-server did not become ready; inspect its private log',
        )
    }
    if (!manifest) throw new Error('Missing native manifest')
    try {
      // Codex merges TOML tables. Explicitly disable inherited registrations instead of
      // assuming an mcp_servers table replaces all user/project/plugin configuration.
      const effective = z
        .object({
          config: z.object({
            mcp_servers: z.record(z.string(), z.unknown()).optional(),
            plugins: z.record(z.string(), z.unknown()).optional(),
          }),
        })
        .parse(
          await client.call('config/read', { cwd: worker.config.cwd, includeLayers: false }),
        ).config
      const mcpServers: Record<string, object> = Object.fromEntries(
        Object.keys(effective.mcp_servers ?? {}).map((name) => [name, { enabled: false }]),
      )
      const workerToolNames = [
        'worker_feedback',
        'worker_handoff',
        ...(this.options.workerToolNames ?? []),
      ]
      mcpServers.dsh_worker = {
        enabled: true,
        url: this.options.mcpUrl,
        bearer_token_env_var: 'DSH_WORKER_TOKEN',
        required: true,
        enabled_tools: workerToolNames,
        tools: Object.fromEntries(
          workerToolNames.map((name) => [name, { approval_mode: 'approve' }]),
        ),
      }
      const plugins = Object.fromEntries(
        Object.keys(effective.plugins ?? {}).map((name) => [name, { enabled: false }]),
      )
      if (manifest.creating && !manifest.threadId)
        throw new DeliveryError(
          'uncertain',
          'Thread creation outcome is unknown; inspect the native process before creating another worker',
        )
      const creating = !manifest.threadId
      if (creating) {
        manifest.creating = true
        savePrivate(this.path(worker), manifest)
      }
      let raw: unknown
      try {
        raw = await client.call(creating ? 'thread/start' : 'thread/resume', {
          ...(creating
            ? { ephemeral: false }
            : { threadId: manifest.threadId, excludeTurns: true }),
          cwd: worker.config.cwd,
          model: worker.config.model ?? manifest.model,
          sandbox: worker.config.sandbox,
          approvalPolicy: worker.config.approvalPolicy,
          developerInstructions: `${workerInstructions}\n${this.options.workerInstructions ?? ''}\n${worker.config.instructions}`,
          config: { mcp_servers: mcpServers, plugins },
        })
      } catch (error) {
        if (creating && error instanceof RpcError) {
          manifest.creating = false
          savePrivate(this.path(worker), manifest)
        }
        throw error
      }
      const response = ThreadResponse.parse(raw)
      const config = z
        .object({
          cwd: z.string(),
          model: z.string(),
          approvalPolicy: z.unknown(),
          sandbox: z.object({ type: z.string() }),
        })
        .parse(raw)
      const expectedSandbox = {
        'read-only': 'readOnly',
        'workspace-write': 'workspaceWrite',
        'danger-full-access': 'dangerFullAccess',
      }[worker.config.sandbox]
      manifest.threadId = response.thread.id
      manifest.creating = false
      savePrivate(this.path(worker), manifest)
      const expectedModel = worker.config.model ?? manifest.model
      if (
        config.cwd !== worker.config.cwd ||
        config.approvalPolicy !== worker.config.approvalPolicy ||
        config.sandbox.type !== expectedSandbox ||
        (expectedModel && config.model !== expectedModel)
      )
        throw new DeliveryError(
          'fatal',
          'Codex did not apply the saved working directory, model or permission policy',
        )
      manifest.model = config.model
      savePrivate(this.path(worker), manifest)
      if (!manifest.registered) {
        await client.call('thread/inject_items', {
          threadId: manifest.threadId,
          items: [
            {
              type: 'message',
              role: 'assistant',
              content: [
                {
                  type: 'output_text',
                  text: `[DSH] Worker ${worker.name} registered. Waiting for an assignment.`,
                },
              ],
            },
          ],
        })
        manifest.registered = true
        savePrivate(this.path(worker), manifest)
      }
      this.connections.set(this.key(worker), { client, manifest })
      return this.binding(worker, manifest)
    } catch (error) {
      client.close()
      throw error
    }
  }
  private binding(worker: Worker, manifest: Manifest) {
    if (!manifest.threadId) throw new DeliveryError('uncertain', 'No native thread acknowledgement')
    return {
      workerId: worker.id,
      generation: worker.generation,
      threadId: manifest.threadId,
      endpoint: manifest.endpoint,
      codexVersion: manifest.codexVersion,
      model: manifest.model,
    }
  }
  private connect(worker: Worker, manifest: Manifest): Promise<RpcClient> {
    return RpcClient.connect(
      manifest.endpoint,
      manifest.token,
      this.options.rpcTimeoutMs,
      (method, raw, request) => {
        if (method === 'thread/tokenUsage/updated') {
          const parsed = TokenUsageNotification.safeParse(raw)
          if (
            !parsed.success ||
            parsed.data.threadId !== manifest.threadId ||
            !parsed.data.tokenUsage.modelContextWindow
          )
            return
          const context = {
            usedTokens: parsed.data.tokenUsage.last.totalTokens,
            contextWindow: parsed.data.tokenUsage.modelContextWindow,
          }
          this.contexts.set(this.key(worker), context)
          this.onEvent({ workerId: worker.id, generation: worker.generation, context })
          return
        }
        const parsed = Event.safeParse(raw)
        if (!parsed.success) return
        const params = parsed.data
        if (manifest.threadId && params.threadId && params.threadId !== manifest.threadId) return
        const base = { workerId: worker.id, generation: worker.generation }
        if (request)
          this.onEvent({
            ...base,
            status: 'approval',
            reason: `Native input required (${method}); open the Worker terminal`,
          })
        else if (method === 'turn/started')
          this.onEvent({ ...base, status: 'running', turnId: params.turn?.id })
        else if (method === 'turn/completed')
          this.onEvent({
            ...base,
            status: params.turn?.status === 'failed' ? 'error' : 'idle',
            turnId: params.turn?.id,
            reason:
              params.turn?.status === 'failed'
                ? 'Codex turn failed; inspect native history'
                : undefined,
          })
        else if (method === 'thread/status/changed' && params.status)
          this.onEvent({ ...base, ...state(params.status) })
      },
      () =>
        this.onEvent({
          workerId: worker.id,
          generation: worker.generation,
          status: 'unknown',
          reason: 'Codex connection disconnected',
        }),
    )
  }
  private async connection(worker: Worker): Promise<Connection> {
    let connection = this.connections.get(this.key(worker))
    if (!connection?.client.alive) {
      const credential = this.credentials.get(this.key(worker))
      if (!credential) throw new DeliveryError('retry', 'Native session has not been recovered')
      await this.ensure(worker, credential)
      connection = this.connections.get(this.key(worker))
    }
    if (!connection) throw new DeliveryError('retry', 'Native session is not connected')
    return connection
  }
  async inspect(worker: Worker): Promise<NativeState> {
    const { client, manifest } = await this.connection(worker)
    const { thread } = ThreadResponse.parse(
      await client.call('thread/read', { threadId: manifest.threadId, includeTurns: false }),
    )
    return { ...state(thread.status), context: this.contexts.get(this.key(worker)) }
  }
  async send(worker: Worker, message: Message): Promise<{ turnId: string }> {
    const { client, manifest } = await this.connection(worker)
    const current = await this.inspect(worker)
    if (current.status === 'running' || current.status === 'approval')
      throw new DeliveryError('busy', 'Native thread is busy')
    if (current.status !== 'idle') throw new DeliveryError('retry', 'Native thread is not ready')
    try {
      const response = z.object({ turn: Turn }).parse(
        await client.call('turn/start', {
          threadId: manifest.threadId,
          clientUserMessageId: message.id,
          input: [
            { type: 'text', text: `${marker(message)}\n${message.content}`, text_elements: [] },
          ],
        }),
      )
      return { turnId: response.turn.id }
    } catch (error) {
      if (error instanceof RpcError)
        throw new DeliveryError(
          /active turn|in progress|busy/i.test(error.message) ? 'busy' : 'fatal',
          error.message,
        )
      throw new DeliveryError(
        'uncertain',
        'Native message outcome is unknown; reconcile before retrying',
      )
    }
  }
  async reconcile(worker: Worker, message: Message): Promise<{ turnId: string } | undefined> {
    const { client, manifest } = await this.connection(worker)
    let cursor: string | undefined
    do {
      const page = TurnsResponse.parse(
        await client.call('thread/turns/list', {
          threadId: manifest.threadId,
          cursor,
          limit: 100,
          itemsView: 'full',
        }),
      )
      const turn = page.data.find((turn) =>
        turn.items.some(
          (item) =>
            item.type === 'userMessage' &&
            (item.clientId === message.id ||
              item.content?.some((part) => part.text?.startsWith(marker(message)))),
        ),
      )
      if (turn) return { turnId: turn.id }
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    // Absence in history does not prove that an interrupted RPC was never accepted.
    return undefined
  }
  async interrupt(worker: Worker): Promise<void> {
    const { client, manifest } = await this.connection(worker)
    const page = TurnsResponse.parse(
      await client.call('thread/turns/list', {
        threadId: manifest.threadId,
        limit: 20,
        itemsView: 'notLoaded',
      }),
    )
    const turn = page.data.find((turn) => turn.status === 'inProgress')
    if (turn) {
      await client.call('turn/interrupt', { threadId: manifest.threadId, turnId: turn.id })
      if ((await this.inspect(worker)).status !== 'idle')
        throw new DeliveryError('retry', 'Waiting for interrupted native turn to finish')
    } else if ((await this.inspect(worker)).status !== 'idle')
      throw new DeliveryError('retry', 'Native turn cannot yet be confirmed stopped')
  }
  async latestTurnId(worker: Worker): Promise<string | undefined> {
    const { client, manifest } = await this.connection(worker)
    const page = TurnsResponse.parse(
      await client.call('thread/turns/list', {
        threadId: manifest.threadId,
        limit: 1,
        sortDirection: 'desc',
        itemsView: 'notLoaded',
      }),
    )
    return page.data[0]?.id
  }
  async retire(session: SessionBinding): Promise<void> {
    const manifest = readManifest(
      manifestPath(this.options.stateDir, session.workerId, session.generation),
    )
    if (!manifest || manifest.threadId !== session.threadId)
      throw new DeliveryError('fatal', 'Superseded native manifest does not match its session')
    const key = `${session.workerId}:${session.generation}`
    if (!manifest.pid || !alive(manifest.pid)) {
      this.connections.get(key)?.client.close()
      this.connections.delete(key)
      return
    }
    // Authenticate to the managed endpoint before using its recorded PID. An unreachable
    // live process is never killed based on a possibly stale PID alone.
    const client = await RpcClient.connect(
      manifest.endpoint,
      manifest.token,
      this.options.rpcTimeoutMs,
    )
    try {
      const { thread } = ThreadResponse.parse(
        await client.call('thread/read', { threadId: manifest.threadId, includeTurns: false }),
      )
      if (state(thread.status).status !== 'idle')
        throw new DeliveryError(
          'busy',
          'Old Thread is active; finish its native discussion before continuing',
        )
      this.connections.get(key)?.client.close()
      this.connections.delete(key)
      process.kill(manifest.pid, 'SIGTERM')
      for (let attempt = 0; attempt < 40; attempt++) {
        if (!alive(manifest.pid)) {
          this.credentials.delete(key)
          this.contexts.delete(key)
          return
        }
        await delay(50)
      }
      throw new DeliveryError('retry', 'Waiting for superseded Codex process to exit')
    } finally {
      client.close()
    }
  }
  async close(): Promise<void> {
    for (const connection of this.connections.values()) connection.client.close()
    this.connections.clear()
  }
}
function state(status: { type: string; activeFlags?: string[] }): NativeState {
  if (status.type === 'idle') return { status: 'idle' }
  if (status.type === 'active')
    return {
      status: status.activeFlags?.some((flag) => /approval|userInput/i.test(flag))
        ? 'approval'
        : 'running',
    }
  return { status: status.type === 'systemError' ? 'error' : 'unknown' }
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}
function workerEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^CODEX_(THREAD_ID|SESSION_ID|TOOL_CALL_ID|APP_TOOLS_PIPE_PATH|INTERNAL_ORIGINATOR_OVERRIDE)$/.test(
          name,
        ),
    ),
  )
}
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No loopback port available')
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
  return address.port
}
