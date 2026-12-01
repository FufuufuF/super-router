import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import lockfile from 'proper-lockfile'
import { z } from 'zod'
import { savePrivate } from '../codex/files.ts'
import { Runtime, RuntimeConfig } from '../runtime.ts'
import { DshInbox } from './inbox.ts'
import { resolveRouter } from './router.ts'
import { installTools } from './tools.ts'

export const PluginConfig = RuntimeConfig.extend({
  workspace: RuntimeConfig.shape.workspace.optional(),
  routerSessionId: RuntimeConfig.shape.routerSessionId.optional(),
}).refine(
  (config) => Boolean(config.workspace) === Boolean(config.routerSessionId),
  'workspace and routerSessionId must be configured together, or both omitted',
)
export type PluginConfig = z.infer<typeof PluginConfig>
const Binding = z
  .object({ id: z.string().min(1), workspace: z.string().refine(isAbsolute) })
  .strict()
type Binding = z.infer<typeof Binding>
const Registry = z.object({ version: z.literal(1), routers: z.array(Binding) }).strict()

/** Each opted-in DSH session owns a separate runtime; the registry survives UI/session disposal. */
export class RouterManager {
  private readonly registryDir: string
  private readonly registryPath: string
  private readonly bindings = new Map<string, Binding>()
  private readonly runtimes = new Map<string, Runtime>()
  private readonly pending = new Map<string, Promise<Runtime>>()
  private readonly decorations = new Map<Agent, () => void>()
  private readonly failures = new Map<string, string>()
  private readonly cancellation = new AbortController()
  private readonly inbox: DshInbox
  private release?: () => Promise<void>
  private initialization?: Promise<void>
  private stopping?: Promise<void>

  constructor(
    private readonly ctx: Context,
    readonly config: PluginConfig,
    private readonly report: (error: unknown) => void,
  ) {
    this.registryDir = join(config.stateDir, 'routers')
    this.registryPath = join(this.registryDir, 'registry.json')
    this.inbox = new DshInbox(ctx)
    ctx.on('agent/created', ({ agent }) => {
      this.decorate(agent)
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.decorations.get(agent)?.()
      this.decorations.delete(agent)
    })
  }

  initialize(): Promise<void> {
    return (this.initialization ??= this.restore())
  }

  private async restore(): Promise<void> {
    mkdirSync(this.config.stateDir, { recursive: true, mode: 0o700 })
    chmodSync(this.config.stateDir, 0o700)
    mkdirSync(this.registryDir, { recursive: true, mode: 0o700 })
    chmodSync(this.registryDir, 0o700)
    this.release = await lockfile.lock(this.registryDir, {
      realpath: false,
      stale: 30_000,
      update: 10_000,
      onCompromised: (error) => {
        this.report(error)
        void this.stop().catch(this.report)
      },
    })
    this.cancellation.signal.throwIfAborted()
    let saved: Binding[] = []
    try {
      saved = Registry.parse(JSON.parse(readFileSync(this.registryPath, 'utf8'))).routers
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    for (const binding of saved) {
      if (this.bindings.has(binding.id))
        throw new Error(`Duplicate Router in registry: ${binding.id}`)
      this.bindings.set(binding.id, binding)
    }
    const { routerSessionId, workspace } = this.config
    if (routerSessionId && workspace) {
      // Never silently move a command-created Router onto the legacy database.
      if (this.bindings.has(routerSessionId))
        throw new Error(
          'Configured Router already has a managed state directory; omit workspace and routerSessionId',
        )
      await this.activate({ id: routerSessionId, workspace })
    }
    // A deleted/unavailable session must not disable the command or healthy Routers.
    await Promise.all(
      saved.map(async (binding) => {
        try {
          await this.activate(binding)
        } catch (error) {
          this.report(new Error(`Could not restore Router ${binding.id}: ${reason(error)}`))
        }
      }),
    )
  }

  private stateDir(id: string): string {
    return id === this.config.routerSessionId
      ? this.config.stateDir
      : join(this.registryDir, createHash('sha256').update(id).digest('hex'))
  }

  private decorate(agent: Agent): void {
    if (this.cancellation.signal.aborted || this.decorations.has(agent)) return
    const runtime = this.runtimes.get(agent.id)
    if (runtime) this.decorations.set(agent, installTools(agent, runtime))
  }

  private activate(binding: Binding, current?: Agent): Promise<Runtime> {
    this.cancellation.signal.throwIfAborted()
    const live = this.runtimes.get(binding.id)
    if (live) {
      if (current) this.decorate(current)
      return Promise.resolve(live)
    }
    const existing = this.pending.get(binding.id)
    if (existing) return existing
    const operation = this.start(binding, current)
      .catch((error) => {
        this.failures.set(binding.id, reason(error))
        throw error
      })
      .finally(() => this.pending.delete(binding.id))
    this.pending.set(binding.id, operation)
    return operation
  }

  private async start(binding: Binding, current?: Agent): Promise<Runtime> {
    const agent =
      current ??
      (await resolveRouter(
        this.ctx,
        binding.id as SessionId,
        this.config.startupTimeoutMs,
        this.cancellation.signal,
      ))
    this.cancellation.signal.throwIfAborted()
    if (agent.id !== binding.id) throw new Error('Resolved a different Router session')
    if (agent.session.header.cwd && agent.session.header.cwd !== binding.workspace)
      throw new Error('Router workspace differs from its saved binding')
    // Ensure a freshly-created conversation is durable before saving its Router binding.
    await this.ctx.sessionPersistence.flush()
    this.cancellation.signal.throwIfAborted()
    const runtime = await Runtime.start(
      {
        ...this.config,
        routerSessionId: binding.id,
        workspace: binding.workspace,
        stateDir: this.stateDir(binding.id),
        mcpPort: binding.id === this.config.routerSessionId ? this.config.mcpPort : 0,
      },
      this.inbox,
      this.report,
      true,
    )
    try {
      this.cancellation.signal.throwIfAborted()
      if (this.ctx.agents.get(agent.id) !== agent)
        throw new Error('Router session closed while enabling; reopen it and retry')
      this.runtimes.set(binding.id, runtime)
      this.decorate(agent)
      if (binding.id !== this.config.routerSessionId && !this.bindings.has(binding.id)) {
        savePrivate(this.registryPath, {
          version: 1,
          routers: [...this.bindings.values(), binding],
        })
        this.bindings.set(binding.id, binding)
      }
      this.failures.delete(binding.id)
      runtime.startDispatch()
      return runtime
    } catch (error) {
      this.decorations.get(agent)?.()
      this.decorations.delete(agent)
      this.runtimes.delete(binding.id)
      await runtime.stop()
      throw error
    }
  }

  async enable(agent: Agent): Promise<{ runtime: Runtime; alreadyEnabled: boolean }> {
    this.cancellation.signal.throwIfAborted()
    if (agent.session.header.origin === 'subagent') throw new Error('请在主会话中启用 Router')
    if (this.ctx.agents.get(agent.id) !== agent)
      throw new Error('当前会话已关闭，请重新打开后执行命令')
    const workspace = agent.session.header.cwd
    const binding =
      this.bindings.get(agent.id) ??
      (agent.id === this.config.routerSessionId
        ? { id: agent.id, workspace: this.config.workspace! }
        : undefined)
    if (!binding && (!workspace || !isAbsolute(workspace)))
      throw new Error('当前会话没有工作目录，请在项目工作区中打开会话后重试')
    const alreadyEnabled = this.runtimes.has(agent.id) || this.pending.has(agent.id)
    const runtime = await this.activate(binding ?? { id: agent.id, workspace: workspace! }, agent)
    return { runtime, alreadyEnabled }
  }

  status(
    id: string,
  ): { stateDir: string; workspace: string; workers?: number; error?: string } | undefined {
    const runtime = this.runtimes.get(id)
    const binding = this.bindings.get(id)
    if (runtime)
      return {
        stateDir: runtime.config.stateDir,
        workspace: runtime.config.workspace,
        workers: runtime.view().length,
      }
    if (binding)
      return {
        stateDir: this.stateDir(id),
        workspace: binding.workspace,
        error: this.failures.get(id) ?? 'Router 尚未就绪',
      }
    return undefined
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    this.cancellation.abort(new Error('Superagent plugin is unloading'))
    for (const dispose of this.decorations.values()) dispose()
    this.decorations.clear()
    return (this.stopping = (async () => {
      await this.initialization?.catch(() => {})
      await Promise.allSettled(this.pending.values())
      try {
        const results = await Promise.allSettled(
          [...this.runtimes.values()].map((runtime) => runtime.stop()),
        )
        this.runtimes.clear()
        for (const result of results) if (result.status === 'rejected') this.report(result.reason)
      } finally {
        await this.release?.()
      }
    })())
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error'
}
