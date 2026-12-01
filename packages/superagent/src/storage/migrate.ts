import type { openDatabase } from '@dsh-superagent/database'
import { eq } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { fileURLToPath } from 'node:url'
import * as schema from './schema.ts'

type Connection = ReturnType<typeof openDatabase>
const migrationsTable = '__superagent_migrations'
const tables = ['records', 'requests', 'metadata'] as const

/** Adopt only known legacy databases, then let Drizzle execute and record migrations. */
export function migrateStore(
  connection: Connection,
  db: BetterSQLite3Database<typeof schema>,
): void {
  const existing = new Set(
    connection
      .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name),
  )
  // Drizzle creates its journal before starting the migration transaction. An empty
  // journal can remain after a failed first migration and must be safe to retry.
  const hasHistory =
    existing.has(migrationsTable) &&
    Boolean(connection.prepare('SELECT 1 FROM __superagent_migrations LIMIT 1').get())
  if (tables.some((table) => existing.has(table))) {
    if (!tables.every((table) => existing.has(table)))
      throw new Error('Incomplete Superagent database schema; refusing to initialize existing data')
    if (!hasHistory) validateLegacySchema(connection)
    const storedVersion = db
      .select({ value: schema.metadata.value })
      .from(schema.metadata)
      .where(eq(schema.metadata.key, 'schemaVersion'))
      .get()?.value
    const version: unknown = storedVersion === undefined ? undefined : JSON.parse(storedVersion)
    if (version !== 1 && version !== 2)
      throw new Error(`Unsupported database schema: ${String(version)}`)
  } else if (hasHistory) {
    throw new Error('Superagent migration history exists without its business tables')
  }
  migrate(db, {
    migrationsFolder: fileURLToPath(new URL('../../migrations', import.meta.url)),
    migrationsTable,
  })
}

/** SQLite introspection is confined to legacy adoption; business queries use the typed schema. */
function validateLegacySchema(connection: Connection): void {
  const expected = {
    records: [
      ['seq', 'INTEGER', 1],
      ['kind', 'TEXT', 0],
      ['id', 'TEXT', 0],
      ['value', 'TEXT', 0],
    ],
    requests: [
      ['scope', 'TEXT', 1],
      ['key', 'TEXT', 2],
      ['hash', 'TEXT', 0],
      ['value', 'TEXT', 0],
    ],
    metadata: [
      ['key', 'TEXT', 1],
      ['value', 'TEXT', 0],
    ],
  } as const
  for (const table of tables) {
    const columns = connection
      .prepare<[string], { name: string; type: string; pk: number; notnull: number }>(
        'SELECT name, type, pk, "notnull" FROM pragma_table_info(?)',
      )
      .all(table)
    if (
      columns.length !== expected[table].length ||
      expected[table].some(([name, type, pk], index) => {
        const column = columns[index]!
        // Legacy SQLite TEXT primary keys did not explicitly declare NOT NULL.
        return (
          column.name !== name ||
          column.type.toUpperCase() !== type ||
          column.pk !== pk ||
          (pk === 0 && column.notnull !== 1)
        )
      })
    )
      throw new Error(`Unsupported legacy table: ${table}`)
  }
  const indexes = connection
    .prepare<[], { name: string }>(
      'SELECT name FROM pragma_index_list(\'records\') WHERE "unique" = 1 AND partial = 0',
    )
    .all()
  const hasIdentityConstraint = indexes.some((index) => {
    const columns = connection
      .prepare<[string], { name: string }>('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
      .all(index.name)
    return columns.length === 2 && columns[0]!.name === 'kind' && columns[1]!.name === 'id'
  })
  if (!hasIdentityConstraint)
    throw new Error('Legacy records table is missing its identity constraint')
}
