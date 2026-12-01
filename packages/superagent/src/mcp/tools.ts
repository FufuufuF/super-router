import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Engine, FeedbackInput } from '../core/engine.ts'
import { HandoffInput } from '../core/rotation.ts'
import type { Credential } from '../core/types.ts'

export interface SuperagentToolContext {
  engine: Engine
  credential: Credential
  kick: () => void
}

/** Registers Worker tools with credentials already authenticated by the HTTP entry point. */
export function registerSuperagentTools(
  mcp: McpServer,
  { engine, credential, kick }: SuperagentToolContext,
): void {
  mcp.registerTool(
    'worker_feedback',
    {
      description:
        'Persist progress, a question, a blocker or an assignment result. Questions, blockers and results notify the Router asynchronously. Reuse key on retry; success means stored, not read.',
      inputSchema: FeedbackInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const message = engine.feedback(credential, args)
        kick()
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                feedbackId: message.id,
                status: message.status,
                notification:
                  args.kind === 'progress' || message.status === 'stale' ? 'none' : 'queued',
              }),
            },
          ],
        }
      } catch (error) {
        return {
          isError: true,
          content: [
            { type: 'text', text: error instanceof Error ? error.message : 'Feedback rejected' },
          ],
        }
      }
    },
  )
  mcp.registerTool(
    'worker_handoff',
    {
      description:
        'Submit a private runtime-requested session handoff. Does not finish the assignment or notify the Router. Only use with the rotationId provided by the runtime; reuse key on retry.',
      inputSchema: HandoffInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const receipt = engine.rotations.handoff(credential, args)
        kick()
        return { content: [{ type: 'text', text: JSON.stringify(receipt) }] }
      } catch (error) {
        return {
          isError: true,
          content: [
            { type: 'text', text: error instanceof Error ? error.message : 'Handoff rejected' },
          ],
        }
      }
    },
  )
}
