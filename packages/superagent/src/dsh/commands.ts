import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import type { RouterManager } from './routers.ts'

const usage =
  '用 /superagent enable 启用；/superagent status 查看当前绑定；/superagent list 列出 Router；/superagent bind <routerId> 切换到已有 Router。'

/** Human-command entry point; never asks the model to choose its own binding. */
export function routerCommand(manager: RouterManager): CommandDefinition {
  return {
    name: 'superagent',
    description: '启用 Router、切换会话或查看绑定',
    input: { hint: '[enable|status|list|bind <routerId>|help]' },
    handler: async ({ agent, rawInput, signal }) => {
      signal.throwIfAborted()
      const [action = 'status', id, ...rest] = rawInput.trim().split(/\s+/).filter(Boolean)
      if (rest.length || (action !== 'bind' && id) || (action === 'bind' && !id))
        return { kind: 'error', text: usage }
      if (action === 'help') return { kind: 'success', text: usage }
      if (action === 'list')
        return {
          kind: 'success',
          text:
            manager
              .list()
              .map(
                (b) =>
                  `${b.routerId}\n会话：${b.sessionId}\n工作目录：${b.workspace}\n状态目录：${b.stateDir}${b.error ? `\n异常：${b.error}` : ''}`,
              )
              .join('\n\n') || '尚未启用 Router。',
        }
      if (!['enable', 'status', 'bind'].includes(action)) return { kind: 'error', text: usage }
      try {
        let title = '当前会话是 Router。'
        if (action === 'enable') {
          const { alreadyEnabled } = await manager.enable(agent)
          title = alreadyEnabled
            ? '当前会话已经是 Router，已复用原绑定。'
            : '已将当前会话设为 Router。'
        }
        if (action === 'bind') {
          await manager.bind(agent, id!)
          title = '已将 Router 绑定到当前会话。'
        }
        const status = manager.status(agent.id)
        if (!status) return { kind: 'success', text: `当前会话尚未启用 Router。\n${usage}` }
        if (status.error)
          return {
            kind: 'error',
            text: `当前会话的 Router 恢复失败：${status.error}\n排除原因后执行 /superagent enable 重试。\nRouter：${status.routerId}\n状态目录：${status.stateDir}`,
          }
        return {
          kind: 'success',
          text: [
            title,
            `Router：${status.routerId}`,
            `会话：${status.sessionId}`,
            `工作目录：${status.workspace}`,
            `状态目录：${status.stateDir}`,
            `Worker 数量：${status.workers}`,
            '协作指令和工具已就绪，从下一次模型调用起生效；重启 DSH 后自动恢复。',
          ].join('\n'),
        }
      } catch (error) {
        return {
          kind: 'error',
          text: `Router 操作失败：${error instanceof Error ? error.message : 'Unknown error'}`,
        }
      }
    },
  }
}
