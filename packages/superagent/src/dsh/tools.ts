import { toolError } from '../extensions.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { z } from 'zod'
import { WorkerInput, AssignmentInput, SendInput } from '../core/engine.ts'
import type { Runtime } from '../runtime.ts'

export const routerInstructions = `You coordinate persistent Codex Workers with the superagent tools. Delegate substantive investigation, design and implementation; explain who owns each assignment and why. A Worker handles at most one active assignment. Create or reuse a worker, assign a clear goal and expected output, and return to the user after acceptance. Never poll or wait for the whole assignment: questions, blockers and results arrive through your durable inbox. Ordinary turn completion is not assignment completion. Use query only when the user asks for status or when a decision needs current facts. User discussion happens in the Worker's native terminal. The open command pauses automated delivery; resume it explicitly when the discussion is finished. Preserve explicit sandbox and approval settings; do not silently enable bypass. Do not claim a delivery, result, or restart was verified merely because the tool accepted it. Resolve uncertain deliveries only after inspecting native history.`

/** Installs tools only in the configured Router agent's scoped registries. */
export function installTools(
  agent: Agent,
  runtime: Runtime,
  guard: <T>(action: () => Promise<T>) => Promise<T> = (action) => action(),
): () => void {
  const dispose: (() => void)[] = []
  function register<S extends z.ZodType>(
    name: string,
    description: string,
    schema: S,
    run: (args: z.infer<S>) => unknown | Promise<unknown>,
    dispatch = true,
  ) {
    // Zod attaches non-JSON ~standard metadata; DSH requires a lossless JSON value.
    const parameters: Record<string, unknown> = JSON.parse(
      JSON.stringify(z.toJSONSchema(schema, { io: 'input' })),
    )
    dispose.push(
      agent.ctx.tools.register({
        name,
        description,
        parameters,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute: async (input, execution) => {
          execution.signal.throwIfAborted()
          try {
            const value = await guard(() =>
              runtime.runOperation(async () => {
                execution.signal.throwIfAborted()
                const result = await run(schema.parse(input))
                if (dispatch) runtime.dispatcher.kick()
                return result
              }),
            )
            return { ok: true, value }
          } catch (error) {
            return { ok: false, ...toolError(error), error: toolError(error).message }
          }
        },
      }),
    )
  }
  try {
    dispose.push(
      agent.ctx.systemPrompt.section({
        name: 'dsh-superagent-router',
        order: 900,
        interpolate: false,
        text: [
          routerInstructions,
          runtime.extension?.routerInstructions,
          runtime.recoveryInstructions(),
        ]
          .filter(Boolean)
          .join('\n\n'),
      }),
    )
    for (const tool of runtime.extension?.tools ?? [])
      register(tool.name, tool.description, tool.schema, (args) => tool.run(args, {}), false)
    register(
      'superagent_create_worker',
      'Create a persistent Worker. Returns acceptance immediately; key must stay the same on retry. cwd, model and permission settings are retained on restore.',
      WorkerInput,
      (args) => runtime.engine.create(args),
    )
    register(
      'superagent_assign',
      'Assign work with its rationale and expected result. Returns acceptance while the Worker runs in the background.',
      AssignmentInput,
      (args) => runtime.engine.assign(args),
    )
    register(
      'superagent_send',
      'Queue a message in Worker order. Ordinary messages wait for an idle turn and remain queued while paused.',
      SendInput,
      (args) => runtime.engine.send(args),
    )
    register(
      'superagent_query',
      'Inspect workers, current assignments and safe terminal commands. Specify workerId for messages, effects and recent events.',
      z.object({ workerId: z.string().optional() }).strict(),
      (args) => runtime.view(args.workerId),
    )
    register(
      'superagent_control',
      'Pause/resume automatic delivery, or cancel queued input and interrupt the native turn. Cancel leaves delivery paused. Use a stable key for cancel.',
      z
        .object({
          workerId: z.string(),
          action: z.enum(['pause', 'resume', 'cancel']),
          key: z.string().optional(),
        })
        .strict(),
      async (args) => {
        if (args.action === 'cancel') {
          if (!args.key) throw new Error('cancel requires an idempotency key')
          return runtime.engine.cancel(args.workerId, args.key)
        }
        const worker = runtime.engine.pause(args.workerId, args.action === 'pause')
        if (args.action === 'pause') await runtime.dispatcher.drainWorker(args.workerId)
        return worker
      },
    )
    register(
      'superagent_resolve_delivery',
      'After inspecting native history, resolve a failed/uncertain delivery. delivered requires the verified turnId. not_sent requires paused delivery and explicitly queues a retry.',
      z
        .object({
          messageId: z.string(),
          decision: z.enum(['delivered', 'not_sent']),
          turnId: z.string().optional(),
        })
        .strict(),
      (args) => runtime.engine.resolveDelivery(args.messageId, args.decision, args.turnId),
    )
    register(
      'superagent_retry_effect',
      'After fixing the reported cause, retry a failed launch, Router notification, interruption, session rotation or old-process retirement. Unknown native creation outcomes cannot be retried. Message sends use resolve_delivery.',
      z.object({ effectId: z.string() }).strict(),
      (args) => runtime.engine.retryEffect(args.effectId),
    )
  } catch (error) {
    for (const release of dispose.reverse()) release()
    throw error
  }
  return () => {
    for (const release of dispose.reverse()) release()
  }
}
