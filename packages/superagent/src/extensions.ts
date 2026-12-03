import type { z } from 'zod'

export interface ExtensionContext {
  routerId: string
  workspace: string
  stateDir: string
}
export interface ExtensionCaller {
  workerId?: string
  assignmentId?: string
}
export interface ExtensionTool {
  name: string
  description: string
  schema: z.ZodObject
  readOnly: boolean
  run: (input: unknown, caller: ExtensionCaller) => string | Promise<string>
}
/** Factories own cleanup on failure before returning; Runtime owns returned resources. */
export interface RuntimeExtension {
  tools: ExtensionTool[]
  routerInstructions?: string
  workerInstructions?: string
  close: () => void | Promise<void>
}
export type ExtensionFactory = (
  context: ExtensionContext,
) => RuntimeExtension | Promise<RuntimeExtension>

export function toolError(error: unknown): { code: string; message: string } {
  return {
    code:
      error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : error instanceof Error && error.name === 'ZodError'
          ? 'INVALID_INPUT'
          : 'OPERATION_FAILED',
    message: error instanceof Error ? error.message : 'Operation failed',
  }
}
