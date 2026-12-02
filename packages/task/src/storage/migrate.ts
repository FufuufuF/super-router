import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { fileURLToPath } from 'node:url'
import type * as schema from './schema.ts'

export function migrateTaskStore(db: BetterSQLite3Database<typeof schema>): void {
  migrate(db, {
    migrationsFolder: fileURLToPath(new URL('../../migrations', import.meta.url)),
    migrationsTable: '__task_migrations',
  })
}
