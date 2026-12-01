import { integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'
import type { Records } from '../core/types.ts'

// Keep JSON encoded as TEXT: JSON null is valid data, while SQL NULL is not.
export const records = sqliteTable(
  'records',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    kind: text('kind').$type<keyof Records>().notNull(),
    id: text('id').notNull(),
    value: text('value').notNull(),
  },
  (table) => [unique('records_kind_id_unique').on(table.kind, table.id)],
)

export const requests = sqliteTable(
  'requests',
  {
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    hash: text('hash').notNull(),
    value: text('value').notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.key] })],
)

export const metadata = sqliteTable('metadata', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})
