import type { Task, TaskPatch } from './types.ts'

/** Reads exclude deleted nodes. All callbacks must be synchronous. */
export interface TaskRepository {
  /** Lock before validation; nested calls join the transaction using savepoints. */
  atomic<T>(run: (repository: TaskRepository) => T): T
  getTask(id: string): Task | undefined
  getRoot(routerId: string): Task | undefined
  /** Stable creation order, including after a move. */
  getChild(parentId: string): Task[]
  insertTask(task: Task): void
  updateTask(id: string, patch: TaskPatch, updatedAt: string): Task
  /** Retain identity and content for future history associations. */
  markDeleted(id: string, deletedAt: string): void
}
