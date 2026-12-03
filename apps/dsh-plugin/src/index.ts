import { createTaskExtension } from './task.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-commands'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import { basename } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { PluginConfig, RouterManager, routerCommand } from '@dsh-superagent/superagent/dsh'

export const name = 'dsh-superagent'
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'tools', 'systemPrompt']
export const Config = Schema.object({
  stateDir: Schema.string().required().description('Absolute private root for Router runtimes'),
  workspace: Schema.string().description(
    'Optional legacy Router workspace; requires routerSessionId',
  ),
  routerSessionId: Schema.string().description(
    'Optional legacy Router session ID; otherwise use /superagent enable',
  ),
  codexBinary: Schema.string().default('codex'),
  codexVersion: Schema.string().default('0.172.0'),
  autoRotate: Schema.boolean().default(true),
  rotationThreshold: Schema.number().min(0.1).max(0.95).default(0.75),
  rotationReserveTokens: Schema.number().min(0).default(16_000),
  mcpPort: Schema.number().min(0).max(65535).default(0),
  pollMs: Schema.number().min(50).default(1000),
  retryMs: Schema.number().min(50).default(2000),
  maxAttempts: Schema.number().min(1).default(5),
  concurrency: Schema.number().min(1).max(32).default(4),
  rpcTimeoutMs: Schema.number().min(100).default(30_000),
  startupTimeoutMs: Schema.number().min(100).default(15_000),
})
/** Restores enabled Routers and registers the current-session command when DSH supports it. */
export async function apply(ctx: Context, input: PluginConfig): Promise<void> {
  const config = PluginConfig.parse(input)
  const manager = new RouterManager(
    ctx,
    config,
    (error) =>
      ctx.logger.error(
        'Superagent runtime: %s',
        error instanceof Error ? error.message : 'unknown failure',
      ),
    createTaskExtension,
  )
  let closing = false
  ctx.effect(() => async () => {
    closing = true
    await manager.stop()
  })
  try {
    await manager.initialize()
  } catch (error) {
    await manager.stop()
    if (closing) return
    throw error
  }
  if (closing) return
  ctx.inject(['commands'], (commandsCtx) => {
    commandsCtx.commands.register(routerCommand(manager))
  })
  // Web profiles account for sessions explicitly; a config-created agent alone is invisible in the sidebar.
  const { workspace, routerSessionId } = config
  if (workspace && routerSessionId)
    ctx.inject(['workspaceRegistry'], async (uiCtx) => {
      const entry = await uiCtx.workspaceRegistry.create(workspace, basename(workspace))
      const binding = manager.list().find((item) => item.routerId === routerSessionId)
      if (!closing && binding) await entry.attachSession(binding.sessionId as SessionId)
    })
  ctx.logger.info('Superagent ready; use /superagent enable in the desired conversation')
}
