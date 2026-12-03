import { validateDocumentRefs } from './documents.ts'
import type { TaskRepository } from './repository.ts'
import { TaskTreeError, type CreateTaskInput, type Task, type TaskPatch } from './types.ts'

/** Node content and tree invariants. Each operation is also safe to call on its own. */
export class Tree {
  constructor(private readonly repository: TaskRepository) {}

  createRoot(routerId: string, input: CreateTaskInput): Task {
    return this.repository.atomic((repository) => {
      requireText(routerId, 'routerId')
      if (repository.getRoot(routerId))
        throw new TaskTreeError('TREE_EXISTS', `Router already has a task tree: ${routerId}`)
      return insert(repository, routerId, null, input)
    })
  }

  createChild(parentId: string, input: CreateTaskInput): Task {
    return this.repository.atomic((repository) => {
      const parent = requireTask(repository, parentId)
      return insert(repository, parent.routerId, parent.id, input)
    })
  }

  deleteTask(taskId: string): Task[] {
    return this.repository.atomic((repository) => {
      const removed: Task[] = []
      const pending = [requireTask(repository, taskId)]
      while (pending.length) {
        const task = pending.pop()!
        removed.push(task)
        pending.push(...repository.getChild(task.id).reverse())
      }
      const deletedAt = new Date().toISOString()
      for (const task of removed) repository.markDeleted(task.id, deletedAt)
      return removed.map((task) => ({ ...task, deletedAt, updatedAt: deletedAt }))
    })
  }

  updateTask(taskId: string, patch: TaskPatch): Task {
    return this.repository.atomic((repository) => {
      validatePatch(patch, true)
      const task = requireTask(repository, taskId)
      if (patch.parentId !== undefined && patch.parentId !== task.parentId) {
        if (task.parentId === null || patch.parentId === null)
          throw new TaskTreeError('ROOT_MOVE', 'Cannot reparent a root or create another root')
        const parent = requireTask(repository, patch.parentId)
        if (parent.routerId !== task.routerId)
          throw new TaskTreeError('CROSS_TREE_MOVE', 'The new parent must belong to the same tree')
        let ancestor: Task | undefined = parent
        while (ancestor) {
          if (ancestor.id === taskId)
            throw new TaskTreeError(
              'CYCLE',
              'The new parent cannot be the node itself or a descendant',
            )
          ancestor =
            ancestor.parentId === null ? undefined : requireTask(repository, ancestor.parentId)
        }
      }
      return repository.updateTask(taskId, patch, new Date().toISOString())
    })
  }

  getTask(taskId: string): Task {
    return requireTask(this.repository, taskId)
  }

  /** Root first, immediate parent last; excludes the node itself. */
  getAncestors(taskId: string): Task[] {
    return this.repository.atomic((repository) => {
      const ancestors: Task[] = []
      let task = requireTask(repository, taskId)
      while (task.parentId !== null) {
        task = requireTask(repository, task.parentId)
        ancestors.push(task)
      }
      return ancestors.reverse()
    })
  }

  getChild(taskId: string): Task[] {
    return this.repository.atomic((repository) => {
      requireTask(repository, taskId)
      return repository.getChild(taskId)
    })
  }
}

export function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim())
    throw new TaskTreeError('INVALID_INPUT', `${field} must be a non-empty string`)
}

export function validatePatch(patch: TaskPatch, allowParent: boolean): void {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch))
    throw new TaskTreeError('INVALID_INPUT', 'A task patch must be an object')
  for (const key of Object.keys(patch)) {
    if (
      key !== 'title' &&
      key !== 'goal' &&
      key !== 'documents_ref' &&
      !(allowParent && key === 'parentId')
    )
      throw new TaskTreeError('INVALID_INPUT', `Unsupported task field: ${key}`)
  }
  if (patch.documents_ref !== undefined) validateDocumentRefs(patch.documents_ref)
  if (patch.title !== undefined) requireText(patch.title, 'title')
  if (patch.goal !== undefined && typeof patch.goal !== 'string')
    throw new TaskTreeError('INVALID_INPUT', 'goal must be a string')
  if (patch.parentId !== undefined && patch.parentId !== null)
    requireText(patch.parentId, 'parentId')
}

function requireTask(repository: TaskRepository, id: string): Task {
  requireText(id, 'taskId')
  const task = repository.getTask(id)
  if (!task) throw new TaskTreeError('TASK_NOT_FOUND', `Unknown task: ${id}`)
  return task
}

function insert(
  repository: TaskRepository,
  routerId: string,
  parentId: string | null,
  input: CreateTaskInput,
): Task {
  requireText(input.id, 'id')
  requireText(input.title, 'title')
  validatePatch({ goal: input.goal, documents_ref: input.documents_ref }, false)
  const now = new Date().toISOString()
  const task: Task = {
    id: input.id,
    routerId,
    parentId,
    title: input.title,
    goal: input.goal ?? '',
    documents_ref: structuredClone(input.documents_ref ?? []),
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }
  repository.insertTask(task)
  return task
}
