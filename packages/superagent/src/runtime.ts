import { mkdirSync, chmodSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import lockfile from 'proper-lockfile'
import { z } from 'zod'
import { Store } from './core/store.ts'
import { Engine } from './core/engine.ts'
import { Dispatcher } from './core/dispatcher.ts'
import type { RouterInbox } from './core/types.ts'
import { NativeCodexAdapter } from './codex/adapter.ts'
import { savePrivate } from './codex/files.ts'
import { LocalServer } from './mcp/server.ts'

export const RuntimeConfig = z
  .object({
    stateDir: z.string().refine(isAbsolute, 'stateDir must be absolute'),
    workspace: z.string().refine(isAbsolute, 'workspace must be absolute'),
    routerSessionId: z.string().min(1),
    codexBinary: z.string().default('codex'),
    codexVersion: z.string().default('0.172.0'),
    autoRotate: z.boolean().default(true),
    rotationThreshold: z.number().min(0.1).max(0.95).default(0.75),
    rotationReserveTokens: z.number().int().min(0).default(16_000),
    mcpPort: z.number().int().min(0).max(65535).default(0),
    pollMs: z.number().int().min(50).default(1000),
    retryMs: z.number().int().min(50).default(2000),
    maxAttempts: z.number().int().min(1).default(5),
    concurrency: z.number().int().min(1).max(32).default(4),
    rpcTimeoutMs: z.number().int().min(100).default(30_000),
    startupTimeoutMs: z.number().int().min(100).default(15_000),
  })
  .strict()
export type RuntimeConfig = z.infer<typeof RuntimeConfig>

/** Owns the store lease, HTTP feedback endpoint and dispatcher. Native processes survive disposal. */
export class Runtime {
  private store?: Store
  engine!: Engine
  dispatcher!: Dispatcher
  private server?: LocalServer
  private release?: () => Promise<void>
  private stopped = false
  private dispatching = false
  private constructor(
    readonly config: RuntimeConfig,
    private readonly report: (error: unknown) => void,
  ) {}
  static async start(
    input: z.input<typeof RuntimeConfig>,
    inbox: RouterInbox,
    report: (error: unknown) => void = () => {},
    deferDispatch = false,
  ): Promise<Runtime> {
    const runtime = new Runtime(RuntimeConfig.parse(input), report)
    try {
      await runtime.initialize(inbox)
      if (!deferDispatch) runtime.startDispatch()
      return runtime
    } catch (error) {
      await runtime.stop()
      throw error
    }
  }
  private async initialize(inbox: RouterInbox): Promise<void> {
    const config = this.config
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 })
    chmodSync(config.stateDir, 0o700)
    this.release = await lockfile.lock(config.stateDir, {
      realpath: false,
      stale: 30_000,
      update: 10_000,
      onCompromised: (error) => {
        this.report(error)
        void this.stop().catch(this.report)
      },
    })
    this.store = new Store(join(config.stateDir, 'state.sqlite'))
    this.engine = new Engine(
      this.store,
      {
        id: config.routerSessionId,
        workspace: config.workspace,
      },
      Date.now,
      {
        enabled: config.autoRotate,
        threshold: config.rotationThreshold,
        reserveTokens: config.rotationReserveTokens,
      },
    )
    const port = this.store.meta<number>('mcpPort') ?? config.mcpPort
    if (config.mcpPort && config.mcpPort !== port)
      throw new Error('Changing the saved MCP port would invalidate running workers')
    this.server = new LocalServer(this.engine, {
      port,
      kick: () => this.dispatcher?.kick(),
      pause: (id) => this.dispatcher.drainWorker(id),
      view: (id) => this.view(id),
      report: this.report,
    })
    const endpoint = await this.server.start()
    this.store.setMeta('mcpPort', Number(new URL(endpoint).port))
    savePrivate(join(config.stateDir, 'control.json'), {
      endpoint,
      token: this.server.controlToken,
    })
    const codex = new NativeCodexAdapter(
      {
        ...config,
        binary: config.codexBinary,
        expectedVersion: config.codexVersion,
        mcpUrl: `${endpoint}/mcp`,
      },
      (event) => {
        if (!this.stopped) {
          this.engine.native(event)
          this.dispatcher?.kick()
        }
      },
    )
    this.dispatcher = new Dispatcher(this.engine, codex, inbox, config, this.report)
  }
  /** Restore/send work only after the Router's tools and durable binding are ready. */
  startDispatch(): void {
    if (this.stopped || this.dispatching) return
    this.dispatching = true
    this.dispatcher.start()
  }
  view(workerId?: string) {
    return this.engine.view(workerId).map((worker) => ({
      ...worker,
      openCommand: worker.session
        ? `${quote(process.execPath)} ${quote(fileURLToPath(new URL('./cli.js', import.meta.url)))} open --state-dir ${quote(this.config.stateDir)} --worker ${quote(worker.id)}`
        : undefined,
    }))
  }
  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    try {
      await this.dispatcher?.stop()
    } finally {
      try {
        await this.server?.close()
      } finally {
        this.store?.close()
        await this.release?.()
      }
    }
  }
}
export function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
