import { createHash } from 'node:crypto'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { TaskTreeError, type TaskDocumentRef } from './types.ts'

export const documentKeys = ['spec', 'changes', 'result'] as const

export function validateDocumentRefs(value: unknown): asserts value is TaskDocumentRef[] {
  if (!Array.isArray(value)) invalid('documents_ref must be an array')
  const keys = new Set<string>()
  for (const ref of value) {
    if (
      !ref ||
      typeof ref !== 'object' ||
      Array.isArray(ref) ||
      Object.keys(ref).some((key) => key !== 'key' && key !== 'path')
    )
      invalid('Each document reference must contain only key and path')
    if (!documentKeys.includes(ref.key)) invalid(`Unknown document category: ${ref.key}`)
    if (keys.has(ref.key)) invalid(`Duplicate document category: ${ref.key}`)
    keys.add(ref.key)
    validateDocumentPath(ref.path)
  }
}

export function validateDocumentPath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !path.trim()) invalid('Document path must be non-empty')
  if (
    path !== path.trim() ||
    /[\x00-\x1f\x7f]/.test(path) ||
    path.startsWith('~') ||
    /\$(?:[A-Za-z_{(])|`/.test(path) ||
    /^[a-z][a-z\d+.-]*:/i.test(path) ||
    path.startsWith('//')
  )
    invalid('Document path must be a local path without URLs, controls or shell expansion')
  if (!['.md', '.markdown'].includes(extname(path).toLowerCase()))
    invalid('Document references must point to local Markdown files')
}

export function resolveDocumentPath(workspace: string, path: string): string {
  if (!isAbsolute(workspace)) invalid('Router workspace must be absolute')
  validateDocumentPath(path)
  return resolve(workspace, path)
}

/** IDs from older clients never become path segments directly. No filesystem writes. */
export function defaultDocumentRefs(taskId: string): TaskDocumentRef[] {
  const directory = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(taskId)
    ? taskId
    : createHash('sha256').update(taskId).digest('hex')
  return documentKeys.map((key) => ({ key, path: join('.tasks', directory, `${key}.md`) }))
}

function invalid(message: string): never {
  throw new TaskTreeError('INVALID_INPUT', message)
}
