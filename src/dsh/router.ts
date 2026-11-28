import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** A declarative DSH agent may still own a write handle before it is published. */
export async function resolveRouter(
  ctx: Context,
  id: SessionId,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Agent> {
  signal.throwIfAborted()
  const ready = Promise.withResolvers<Agent>()
  const release = ctx.on('agent/created', ({ agent }) => {
    if (agent.id === id) ready.resolve(agent)
  })
  const abort = () => ready.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  let resolutionError: Error | undefined
  const timer = setTimeout(
    () =>
      ready.reject(
        new Error(`Router "${id}" did not become ready within ${timeoutMs} ms`, {
          cause: resolutionError,
        }),
      ),
    timeoutMs,
  )
  try {
    const live = ctx.agents.get(id)
    if (live) return live
    const resolve = ctx.sessionController.resolveAgent(id).then((result) => {
      if (!('error' in result)) return result.agent
      // Join config-driven startup instead of racing another resume against its writer.
      if (result.error.code !== 'session/writer-held' && result.error.code !== 'session/not-found')
        throw result.error
      resolutionError = result.error
      return ready.promise
    })
    return await Promise.race([resolve, ready.promise])
  } finally {
    clearTimeout(timer)
    release()
    signal.removeEventListener('abort', abort)
  }
}
