import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import type { RouterManager } from './routers.ts'

const usage =
  '在要设为 Router 的会话中输入 /superagent enable；用 /superagent status 查看当前绑定。'

/** Runs in DSH's human-command channel, without asking the model to bind itself. */
export function routerCommand(manager: RouterManager): CommandDefinition {
  return {
    name: 'superagent',
    description: '将当前会话设为 Codex Worker 的 Router，或查看绑定状态',
    input: { hint: '[enable|status|help]' },
    handler: async ({ agent, rawInput, signal }) => {
      signal.throwIfAborted()
      const action = rawInput.trim().toLowerCase() || 'status'
      if (action === 'help') return { kind: 'success', text: usage }
      if (action !== 'enable' && action !== 'status') return { kind: 'error', text: usage }
      try {
        let title = '当前会话是 Router。'
        if (action === 'enable') {
          const { alreadyEnabled } = await manager.enable(agent)
          title = alreadyEnabled
            ? '当前会话已经是 Router，已复用原绑定。'
            : '已将当前会话设为 Router。'
        }
        const status = manager.status(agent.id)
        if (!status) return { kind: 'success', text: `当前会话尚未启用 Router。\n${usage}` }
        if (status.error)
          return {
            kind: 'error',
            text: `当前会话的 Router 恢复失败：${status.error}\n排除原因后执行 /superagent enable 重试。\n状态目录：${status.stateDir}`,
          }
        return {
          kind: 'success',
          text: [
            title,
            `会话：${agent.id}`,
            `工作目录：${status.workspace}`,
            `状态目录：${status.stateDir}`,
            `Worker 数量：${status.workers}`,
            '协作指令和 7 个 superagent_* 工具已就绪，从下一次模型调用起生效；重启 DSH 后自动恢复。',
          ].join('\n'),
        }
      } catch (error) {
        return {
          kind: 'error',
          text: `Router 启用失败：${error instanceof Error ? error.message : 'Unknown error'}`,
        }
      }
    },
  }
}
