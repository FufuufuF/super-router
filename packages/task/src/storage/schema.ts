import type { TaskDocumentRef } from '../core/types.ts'
import { sql } from 'drizzle-orm'
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const tasks = sqliteTable(
  'task_nodes',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    id: text('id').notNull().unique(),
    routerId: text('router_id').notNull(),
    parentId: text('parent_id'),
    title: text('title').notNull(),
    goal: text('goal').notNull(),
    documents_ref: text('documents_ref', { mode: 'json' })
      .$type<TaskDocumentRef[]>()
      .notNull()
      .default(sql`'[]'`),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [
    uniqueIndex('task_one_active_root_per_router')
      .on(table.routerId)
      .where(sql`${table.parentId} IS NULL AND ${table.deletedAt} IS NULL`),
    index('task_active_children')
      .on(table.parentId, table.seq)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)
