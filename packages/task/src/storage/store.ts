import { openDatabase } from '@dsh-superagent/database'
import { and, eq, isNull } from 'drizzle-orm'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import type { TaskRepository } from '../core/repository.ts'
import { TaskTreeError, type Task, type TaskPatch } from '../core/types.ts'
import { migrateTaskStore } from './migrate.ts'
import * as schema from './schema.ts'
import { tasks } from './schema.ts'

export class TaskStore implements TaskRepository {
  private readonly connection: ReturnType<typeof openDatabase>
  private readonly db: BetterSQLite3Database<typeof schema>

  constructor(path: string) {
    this.connection = openDatabase(path)
    this.db = drizzle(this.connection, { schema })
    try {
      migrateTaskStore(this.db)
    } catch (error) {
      this.connection.close()
      throw error
    }
  }

  atomic<T>(run: (repository: TaskRepository) => T): T {
    return this.connection.transaction(() => run(this)).immediate()
  }

  getTask(id: string): Task | undefined {
    const row = this.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), isNull(tasks.deletedAt)))
      .get()
    return row && toTask(row)
  }

  getRoot(routerId: string): Task | undefined {
    const row = this.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.routerId, routerId), isNull(tasks.parentId), isNull(tasks.deletedAt)))
      .get()
    return row && toTask(row)
  }

  getChild(parentId: string): Task[] {
    return this.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.parentId, parentId), isNull(tasks.deletedAt)))
      .orderBy(tasks.seq)
      .all()
      .map(toTask)
  }

  insertTask(task: Task): void {
    this.db.insert(tasks).values(task).run()
  }

  updateTask(id: string, patch: TaskPatch, updatedAt: string): Task {
    const row = this.db
      .update(tasks)
      .set({ ...patch, updatedAt })
      .where(and(eq(tasks.id, id), isNull(tasks.deletedAt)))
      .returning()
      .get()
    if (!row) throw new TaskTreeError('TASK_NOT_FOUND', `Unknown task: ${id}`)
    return toTask(row)
  }

  markDeleted(id: string, deletedAt: string): void {
    const result = this.db
      .update(tasks)
      .set({ deletedAt, updatedAt: deletedAt })
      .where(and(eq(tasks.id, id), isNull(tasks.deletedAt)))
      .run()
    if (!result.changes) throw new TaskTreeError('TASK_NOT_FOUND', `Unknown task: ${id}`)
  }

  close(): void {
    this.connection.close()
  }
}

function toTask({ seq: _seq, ...task }: typeof tasks.$inferSelect): Task {
  return task
}
