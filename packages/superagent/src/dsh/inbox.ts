import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { freezeMessage, MessageId, type ContextFormed } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Message, RouterBinding, RouterInbox } from '../core/types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-superagent': { kind: 'dsh-superagent' } & ContextFormed
  }
}
/** Durable inbox delivery keyed by feedback ID, including restored history and pending messages. */
export class DshInbox implements RouterInbox {
  private readonly consumed = new WeakMap<object, Set<string>>()
  constructor(
    private readonly ctx: Context,
    private readonly sessionFor: (routerId: string) => string = (id) => id,
    private readonly serialize: <T>(id: string, action: () => Promise<T>) => Promise<T> = (
      _id,
      action,
    ) => action(),
  ) {
    ctx.on('session/event', (session, event) => {
      if (event.type === 'user/message') this.consumed.get(session)?.add(event.data.id)
    })
  }
  async send(router: RouterBinding, message: Message): Promise<void> {
    return this.serialize(router.id, () => this.deliver(this.sessionFor(router.id), message))
  }
  private async deliver(sessionId: string, message: Message): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    const agent = result.agent
    const id = MessageId(`dsh-superagent:${message.id}`)
    const seen = await this.history(agent)
    if (this.ctx.agents.get(agent.id) !== agent)
      throw new Error('Router was disposed during delivery')
    const pending = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(
      (entry) => entry.id === id,
    )
    if (!seen.has(id) && !pending)
      agent.followup(
        freezeMessage({
          id,
          role: 'user',
          source: { kind: 'dsh-superagent', form: 'relay' },
          content: [
            {
              type: 'text',
              text: `Worker feedback\nWorker: ${message.workerId}\nAssignment: ${message.assignmentId ?? '(discussion)'}\nKind: ${message.kind}\nFeedback ID: ${message.id}\n\n${message.content}`,
            },
          ],
        }),
      )
    await this.ctx.sessionPersistence.flush()
  }
  private async history(agent: Agent): Promise<Set<string>> {
    let seen = this.consumed.get(agent.session)
    if (!seen) {
      seen = new Set()
      this.consumed.set(agent.session, seen)
    }
    await this.ctx.sessionPersistence.flush()
    await using handle = await this.ctx.sessionPersistence.open(agent.id, 'read')
    for (let offset = 0; ;) {
      const { events } = await handle.read(offset, 512)
      if (!events.length) break
      for (const event of events) if (event.type === 'user/message') seen.add(event.data.id)
      offset += events.length
    }
    return seen
  }
}
