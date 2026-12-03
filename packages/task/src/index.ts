export { Tree } from './core/tree.ts'
export { TreeService } from './core/service.ts'
export { TaskTreeError } from './core/types.ts'
export type { TaskRepository } from './core/repository.ts'
export type {
  Task,
  TaskContent,
  TaskDocumentRef,
  TaskContentPatch,
  TaskPatch,
  NewTask,
  CreateTaskInput,
} from './core/types.ts'
export { TaskStore } from './storage/store.ts'

export { defaultDocumentRefs, resolveDocumentPath } from './core/documents.ts'
