import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import lockfile from 'proper-lockfile'
import { z } from 'zod'
import type { ExtensionFactory } from '../extensions.ts'
import { Operations } from '../operations.ts'
import { Runtime, RuntimeConfig } from '../runtime.ts'
import { DshInbox } from './inbox.ts'
import { resolveRouter } from './router.ts'
import { loadRegistry, managedStateDir, saveRegistry, type RouterRegistration } from './registry.ts'
import { installTools } from './tools.ts'

export const PluginConfig = RuntimeConfig.omit({ routerId: true })
  .extend({
    workspace: RuntimeConfig.shape.workspace.optional(),
    routerSessionId: RuntimeConfig.shape.routerSessionId.optional(),
  })
  .refine(
    (config) => Boolean(config.workspace) === Boolean(config.routerSessionId),
    'workspace and routerSessionId must be configured together, or both omitted',
  )
export type PluginConfig = z.infer<typeof PluginConfig>

/** Stable Router identities own runtimes; sessions only own the current tool binding. */
export class RouterManager {
  private readonly registryDir: string
  private readonly registryPath: string
  private readonly bindings = new Map<string, RouterRegistration>()
  private readonly runtimes = new Map<string, Runtime>()
  private readonly pending = new Map<string, Promise<Runtime>>()
  private readonly decorations = new Map<Agent, () => void>()
  private readonly failures = new Map<string, string>()
  private readonly gates = new Map<string, Operations>()
  private readonly commands = new Operations()
  private readonly cancellation = new AbortController()
  private readonly inbox: DshInbox
  private release?: () => Promise<void>
  private initialization?: Promise<void>
  private stopping?: Promise<void>

  constructor(
    private readonly ctx: Context,
    readonly config: PluginConfig,
    private readonly report: (error: unknown) => void,
    private readonly extensionFactory?: ExtensionFactory,
  ) {
    this.registryDir = join(config.stateDir, 'routers')
    this.registryPath = join(this.registryDir, 'registry.json')
    this.inbox = new DshInbox(
      ctx,
      (id) => {
        const binding = this.bindings.get(id)
        if (!binding) throw new Error(`Unknown Router: ${id}`)
        return binding.sessionId
      },
      (id, action) => this.gate(id).run(action),
    )
    ctx.on('agent/created', ({ agent }) => {
      this.decorate(agent)
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.undecorate(agent)
    })
  }

  initialize(): Promise<void> {
    return (this.initialization ??= this.restore())
  }
  private gate(id: string): Operations {
    let gate = this.gates.get(id)
    if (!gate) this.gates.set(id, (gate = new Operations()))
    return gate
  }
  private bindingForSession(sessionId: string): RouterRegistration | undefined {
    return [...this.bindings.values()].find((b) => b.sessionId === sessionId)
  }
  private async restore(): Promise<void> {
    for (const dir of [this.config.stateDir, this.registryDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      chmodSync(dir, 0o700)
    }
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
    const saved = loadRegistry(this.registryPath, this.config)
    for (const binding of saved) this.bindings.set(binding.routerId, binding)
    await Promise.all(
      saved.map(async (binding) => {
        try {
          await this.activate(binding)
        } catch (error) {
          this.report(new Error(`Could not restore Router ${binding.routerId}: ${reason(error)}`))
        }
      }),
    )
  }
  private undecorate(agent: Agent): void {
    this.decorations.get(agent)?.()
    this.decorations.delete(agent)
  }
  private decorate(agent: Agent): void {
    if (this.cancellation.signal.aborted || this.decorations.has(agent)) return
    const binding = this.bindingForSession(agent.id)
    const runtime = binding && this.runtimes.get(binding.routerId)
    if (!binding || !runtime) return
    this.decorations.set(
      agent,
      installTools(agent, runtime, (action) =>
        this.gate(binding.routerId).run(() => {
          this.cancellation.signal.throwIfAborted()
          if (
            this.bindings.get(binding.routerId)?.sessionId !== agent.id ||
            this.ctx.agents.get(agent.id) !== agent ||
            !this.decorations.has(agent)
          )
            throw new Error('This session no longer owns the Router tools')
          return action()
        }),
      ),
    )
  }
  private activate(binding: RouterRegistration, current?: Agent): Promise<Runtime> {
    this.cancellation.signal.throwIfAborted()
    const live = this.runtimes.get(binding.routerId)
    if (live) {
      if (current) this.decorate(current)
      this.failures.delete(binding.routerId)
      return Promise.resolve(live)
    }
    const existing = this.pending.get(binding.routerId)
    if (existing) return existing
    const operation = this.start(binding, current)
      .catch((error) => {
        this.failures.set(binding.routerId, reason(error))
        throw error
      })
      .finally(() => this.pending.delete(binding.routerId))
    this.pending.set(binding.routerId, operation)
    return operation
  }
  private async start(binding: RouterRegistration, current?: Agent): Promise<Runtime> {
    const agent =
      current ??
      (await resolveRouter(
        this.ctx,
        binding.sessionId as SessionId,
        this.config.startupTimeoutMs,
        this.cancellation.signal,
      ))
    this.cancellation.signal.throwIfAborted()
    if (agent.id !== binding.sessionId) throw new Error('Resolved a different Router session')
    if (agent.session.header.cwd && agent.session.header.cwd !== binding.workspace)
      throw new Error('Router workspace differs from its saved binding')
    await this.ctx.sessionPersistence.flush()
    this.cancellation.signal.throwIfAborted()
    const runtime = await Runtime.start(
      {
        ...this.config,
        routerId: binding.routerId,
        routerSessionId: binding.sessionId,
        workspace: binding.workspace,
        stateDir: binding.stateDir,
        mcpPort: binding.stateDir === this.config.stateDir ? this.config.mcpPort : 0,
      },
      this.inbox,
      this.report,
      true,
      this.extensionFactory,
    )
    try {
      this.cancellation.signal.throwIfAborted()
      if (this.ctx.agents.get(agent.id) !== agent)
        throw new Error('Router session closed while enabling; reopen it and retry')
      if (!this.bindings.has(binding.routerId)) {
        saveRegistry(this.registryPath, [...this.bindings.values(), binding])
        this.bindings.set(binding.routerId, binding)
      }
      this.runtimes.set(binding.routerId, runtime)
      this.decorate(agent)
      this.failures.delete(binding.routerId)
      runtime.startDispatch()
      return runtime
    } catch (error) {
      this.undecorate(agent)
      this.runtimes.delete(binding.routerId)
      await runtime.stop()
      throw error
    }
  }
  private validateAgent(agent: Agent): string {
    this.cancellation.signal.throwIfAborted()
    if (agent.session.header.origin === 'subagent') throw new Error('请在主会话中启用 Router')
    if (this.ctx.agents.get(agent.id) !== agent)
      throw new Error('当前会话已关闭，请重新打开后执行命令')
    const workspace = agent.session.header.cwd
    const saved = this.bindingForSession(agent.id)
    const cwd = workspace ?? saved?.workspace
    if (!cwd || !isAbsolute(cwd))
      throw new Error('当前会话没有工作目录，请在项目工作区中打开会话后重试')
    return cwd
  }
  enable(agent: Agent): Promise<{ runtime: Runtime; alreadyEnabled: boolean }> {
    return this.commands.run(async () => {
      const workspace = this.validateAgent(agent)
      const binding = this.bindingForSession(agent.id)
      const alreadyEnabled = Boolean(binding && this.runtimes.has(binding.routerId))
      const routerId = binding?.routerId ?? `router_${randomUUID()}`
      const runtime = await this.activate(
        binding ?? {
          routerId,
          sessionId: agent.id,
          workspace,
          stateDir: managedStateDir(this.config.stateDir, routerId),
        },
        agent,
      )
      return { runtime, alreadyEnabled }
    })
  }
  bind(agent: Agent, routerId: string): Promise<void> {
    return this.commands.run(async () => {
      const workspace = this.validateAgent(agent)
      const binding = this.bindings.get(routerId)
      if (!binding) throw new Error(`Unknown Router: ${routerId}`)
      const occupied = this.bindingForSession(agent.id)
      if (occupied && occupied.routerId !== routerId) throw new Error('当前会话已绑定其他 Router')
      if (workspace !== binding.workspace) throw new Error('会话工作目录与 Router 工作目录不同')
      if (binding.sessionId === agent.id) {
        await this.activate(binding, agent)
        return
      }
      await this.gate(routerId).run(async () => {
        let old = this.ctx.agents.get(binding.sessionId as SessionId)
        if (isBusy(old)) throw new Error('旧 Router 会话仍有活动回合或待处理消息，请结束后再切换')
        await this.ctx.sessionPersistence.flush()
        this.validateAgent(agent)
        old = this.ctx.agents.get(binding.sessionId as SessionId)
        if (isBusy(old)) throw new Error('旧 Router 会话开始了新回合，请结束后再切换')
        const next = { ...binding, sessionId: agent.id }
        saveRegistry(
          this.registryPath,
          [...this.bindings.values()].map((b) => (b.routerId === routerId ? next : b)),
        )
        this.bindings.set(routerId, next)
        if (old) this.undecorate(old)
        const runtime = this.runtimes.get(routerId)
        if (runtime) {
          runtime.config.routerSessionId = agent.id
          try {
            this.decorate(agent)
            this.failures.delete(routerId)
          } catch (error) {
            this.failures.set(routerId, reason(error))
            throw error
          }
        }
      })
      await this.activate(this.bindings.get(routerId)!, agent)
    })
  }
  status(id: string) {
    const binding = this.bindingForSession(id)
    return binding && this.routerStatus(binding)
  }
  private routerStatus(binding: RouterRegistration) {
    const runtime = this.runtimes.get(binding.routerId)
    return {
      ...binding,
      workers: runtime?.view().length,
      error: this.failures.get(binding.routerId) ?? (runtime ? undefined : 'Router 尚未就绪'),
    }
  }
  list() {
    return [...this.bindings.values()].map((b) => this.routerStatus(b))
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    this.cancellation.abort(new Error('Superagent plugin is unloading'))
    for (const agent of this.decorations.keys()) this.undecorate(agent)
    return (this.stopping = (async () => {
      await this.initialization?.catch(() => {})
      await this.commands.drain()
      await Promise.allSettled(this.pending.values())
      try {
        const results = await Promise.allSettled(
          [...this.runtimes.values()].map((runtime) => runtime.stop()),
        )
        this.runtimes.clear()
        for (const result of results) if (result.status === 'rejected') this.report(result.reason)
        await Promise.all([...this.gates.values()].map((gate) => gate.drain()))
      } finally {
        await this.release?.()
      }
    })())
  }
}
function reason(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error'
}

function isBusy(agent?: Agent): boolean {
  return Boolean(
    agent &&
    (agent.status === 'running' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length),
  )
}
