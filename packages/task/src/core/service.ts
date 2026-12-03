import { defaultDocumentRefs, resolveDocumentPath } from './documents.ts'
import { randomUUID } from 'node:crypto'
import type { TaskRepository } from './repository.ts'
import { Tree, requireText, validatePatch } from './tree.ts'
import { TaskTreeError, type NewTask, type Task, type TaskContentPatch } from './types.ts'

/** Agent-facing operations return Markdown. No runtime, dispatch or tool registration dependencies. */
export class TreeService {
  constructor(
    private readonly repository: TaskRepository,
    private readonly generateId: () => string = randomUUID,
  ) {}

  getTree(input: { routerId: string }): string {
    requireText(input.routerId, 'routerId')
    return this.repository.atomic((repository) => {
      const root = repository.getRoot(input.routerId)
      if (!root) return 'No task tree is bound to this Router.'
      return `Task tree:\n\n${renderTree(collect(new Tree(repository), root.id))}`
    })
  }

  getTask(input: { taskId: string; workspace: string }): string {
    const task = new Tree(this.repository).getTask(input.taskId)
    const describe = (refs: Task['documents_ref']) =>
      refs.map((ref) => ({
        ...ref,
        absolutePath: resolveDocumentPath(input.workspace, ref.path),
      }))
    return fenced(
      JSON.stringify(
        {
          ...task,
          documents: describe(task.documents_ref),
          suggestedDocuments: describe(defaultDocumentRefs(task.id)),
        },
        null,
        2,
      ),
      'json',
    )
  }

  getAncestors(input: { taskId: string }): string {
    const tasks = new Tree(this.repository).getAncestors(input.taskId)
    return tasks.length ? renderTree(tasks) : 'This task has no ancestors.'
  }

  getChildren(input: { taskId: string }): string {
    const tasks = new Tree(this.repository).getChild(input.taskId)
    return tasks.length ? renderTree(tasks) : 'This task has no children.'
  }

  createTree(input: { routerId: string; root: NewTask }): string {
    return this.repository.atomic((repository) => {
      const tree = new Tree(repository)
      validateNewTask(input.root)
      const root = tree.createRoot(input.routerId, { ...input.root, id: this.generateId() })
      const created = [root, ...this.add(tree, root.id, input.root.children ?? [])]
      return `Created task tree:\n\n${renderTree(created)}`
    })
  }

  addTasks(input: { parentId: string; tasks: NewTask[] }): string {
    return this.repository.atomic((repository) => {
      const tree = new Tree(repository)
      const parent = tree.getTask(input.parentId)
      if (!Array.isArray(input.tasks) || input.tasks.length === 0)
        throw new TaskTreeError('INVALID_INPUT', 'tasks must be a non-empty array')
      const created = this.add(tree, parent.id, input.tasks)
      return `Added ${created.length} task(s) under [${parent.id}]:\n\n${renderTree([parent, ...created])}`
    })
  }

  updateTask(input: { taskId: string; patch: TaskContentPatch }): string {
    return this.repository.atomic((repository) => {
      validatePatch(input.patch, false)
      const tree = new Tree(repository)
      tree.updateTask(input.taskId, input.patch)
      return `Updated task:\n\n${renderTree(collect(tree, input.taskId))}`
    })
  }

  moveTask(input: { taskId: string; newParentId: string }): string {
    return this.repository.atomic((repository) => {
      requireText(input.newParentId, 'newParentId')
      const tree = new Tree(repository)
      const before = tree.getTask(input.taskId)
      tree.updateTask(input.taskId, { parentId: input.newParentId })
      const parent = tree.getTask(input.newParentId)
      return `Moved [${input.taskId}] from [${before.parentId}] to [${parent.id}]:\n\n${renderTree([parent, ...collect(tree, input.taskId)])}`
    })
  }

  removeTask(input: { taskId: string }): string {
    return this.repository.atomic((repository) => {
      const removed = new Tree(repository).deleteTask(input.taskId)
      const root = removed[0]!
      const summary =
        root.parentId === null
          ? 'The Router has no active task tree. Deleted records are retained.'
          : `Other tasks under [${root.parentId}] are unchanged. Deleted records are retained.`
      return `Removed ${removed.length} task(s):\n\n${renderTree(removed)}\n\n${summary}`
    })
  }

  private add(tree: Tree, parentId: string, inputs: NewTask[]): Task[] {
    const created: Task[] = []
    // Preorder traversal makes the receipt map each input node to its generated ID.
    const pending = inputs.map((input) => ({ input, parentId })).reverse()
    while (pending.length) {
      const next = pending.pop()!
      validateNewTask(next.input)
      const task = tree.createChild(next.parentId, { ...next.input, id: this.generateId() })
      created.push(task)
      pending.push(
        ...(next.input.children ?? []).map((input) => ({ input, parentId: task.id })).reverse(),
      )
    }
    return created
  }
}

function validateNewTask(input: NewTask): void {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new TaskTreeError('INVALID_INPUT', 'A new task must be an object')
  for (const key of Object.keys(input)) {
    if (!['title', 'goal', 'children', 'documents_ref'].includes(key))
      throw new TaskTreeError('INVALID_INPUT', `Unsupported new task field: ${key}`)
  }
  if (input.children !== undefined && !Array.isArray(input.children))
    throw new TaskTreeError('INVALID_INPUT', 'children must be an array')
}

function collect(tree: Tree, rootId: string): Task[] {
  const result: Task[] = []
  const pending = [tree.getTask(rootId)]
  while (pending.length) {
    const task = pending.pop()!
    result.push(task)
    pending.push(...tree.getChild(task.id).reverse())
  }
  return result
}

/** Fenced text keeps titles/goals literal, including Markdown and embedded code fences. */
function renderTree(tasks: Task[]): string {
  const children = new Map<string | null, Task[]>()
  const ids = new Set(tasks.map((task) => task.id))
  for (const task of tasks) {
    const parentId = ids.has(task.parentId ?? '') ? task.parentId : null
    const siblings = children.get(parentId) ?? []
    siblings.push(task)
    children.set(parentId, siblings)
  }
  const lines: string[] = []
  const pending = (children.get(null) ?? [])
    .map((task) => ({ task, prefix: '', branch: '', rest: '' }))
    .reverse()
  while (pending.length) {
    const { task, prefix, branch, rest } = pending.pop()!
    lines.push(`${prefix}${branch}${task.title.replace(/\s+/g, ' ')} [${task.id}]`)
    if (task.goal) {
      for (const line of task.goal.split(/\r?\n/)) lines.push(`${prefix}${rest}  ${line}`)
    }
    const descendants = children.get(task.id) ?? []
    pending.push(
      ...descendants
        .map((child, index) => {
          const last = index === descendants.length - 1
          return {
            task: child,
            prefix: prefix + rest,
            branch: last ? '└── ' : '├── ',
            rest: last ? '    ' : '│   ',
          }
        })
        .reverse(),
    )
  }
  const body = lines.join('\n')
  return fenced(body, 'text')
}

function fenced(body: string, language: string): string {
  const longestFence = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longestFence + 1))
  return `${fence}${language}\n${body}\n${fence}`
}
