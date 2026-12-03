export interface TaskDocumentRef {
  key: 'spec' | 'changes' | 'result'
  path: string
}

export interface TaskContent {
  title: string
  goal: string
  documents_ref: TaskDocumentRef[]
}

export interface Task extends TaskContent {
  id: string
  routerId: string
  parentId: string | null
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

export interface NewTask {
  title: string
  goal?: string
  documents_ref?: TaskDocumentRef[]
  children?: NewTask[]
}

export interface CreateTaskInput {
  id: string
  title: string
  goal?: string
  documents_ref?: TaskDocumentRef[]
}

export type TaskContentPatch = Partial<TaskContent>
export type TaskPatch = TaskContentPatch & { parentId?: string | null }

export class TaskTreeError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_INPUT'
      | 'TASK_NOT_FOUND'
      | 'TREE_EXISTS'
      | 'CROSS_TREE_MOVE'
      | 'CYCLE'
      | 'ROOT_MOVE',
    message: string,
  ) {
    super(message)
    this.name = 'TaskTreeError'
  }
}
