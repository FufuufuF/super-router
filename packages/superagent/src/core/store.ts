import { openDatabase } from '@dsh-superagent/database'
import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import * as schema from '../storage/schema.ts'
import { records, requests, metadata } from '../storage/schema.ts'
import { migrateStore } from '../storage/migrate.ts'
import type { Records } from './types.ts'

/** Single-runtime SQLite store. Callers commit state and effects in the same synchronous transaction. */
export class Store {
  private readonly connection: ReturnType<typeof openDatabase>
  private readonly db: BetterSQLite3Database<typeof schema>
  constructor(path: string) {
    this.connection = openDatabase(path)
    this.db = drizzle(this.connection, { schema })
    try {
      migrateStore(this.connection, this.db)
      // v1 and v2 share the same tables; the JSON records added by rotation are additive.
      this.setMeta('schemaVersion', 2)
    } catch (error) {
      this.connection.close()
      throw error
    }
  }
  get<K extends keyof Records>(kind: K, id: string): Records[K] | undefined {
    const row = this.db
      .select({ value: records.value })
      .from(records)
      .where(and(eq(records.kind, kind), eq(records.id, id)))
      .get()
    return row ? (JSON.parse(row.value) as Records[K]) : undefined
  }
  require<K extends keyof Records>(kind: K, id: string): Records[K] {
    const value = this.get(kind, id)
    if (!value) throw new Error(`Unknown ${kind}: ${id}`)
    return value
  }
  list<K extends keyof Records>(kind: K): Records[K][] {
    return this.db
      .select({ value: records.value })
      .from(records)
      .where(eq(records.kind, kind))
      .orderBy(records.seq)
      .all()
      .map((row) => JSON.parse(row.value) as Records[K])
  }
  put<K extends keyof Records>(kind: K, value: Records[K]): void {
    const encoded = JSON.stringify(value)
    this.db
      .insert(records)
      .values({ kind, id: value.id, value: encoded })
      .onConflictDoUpdate({ target: [records.kind, records.id], set: { value: encoded } })
      .run()
  }
  atomic<T>(run: () => T): T {
    return this.db.transaction(run, { behavior: 'immediate' })
  }
  /** Idempotency keys are scoped to the caller and operation; changed payloads are rejected. */
  request<T>(scope: string, key: string, input: unknown, run: () => T): T {
    if (!key.trim()) throw new Error('An idempotency key is required')
    const hash = createHash('sha256').update(canonical(input)).digest('hex')
    return this.atomic(() => {
      const row = this.db
        .select({ hash: requests.hash, value: requests.value })
        .from(requests)
        .where(and(eq(requests.scope, scope), eq(requests.key, key)))
        .get()
      if (row) {
        if (row.hash !== hash)
          throw new Error('Idempotency key was already used with different arguments')
        return JSON.parse(row.value) as T
      }
      const result = run()
      // Return the stored JSON representation on both the initial call and retries.
      const receipt = this.db
        .insert(requests)
        .values({ scope, key, hash, value: JSON.stringify(result) })
        .returning({ value: requests.value })
        .get()!
      return JSON.parse(receipt.value) as T
    })
  }
  meta<T>(key: string): T | undefined {
    const row = this.db
      .select({ value: metadata.value })
      .from(metadata)
      .where(eq(metadata.key, key))
      .get()
    return row ? (JSON.parse(row.value) as T) : undefined
  }
  setMeta(key: string, value: unknown): void {
    const encoded = JSON.stringify(value)
    this.db
      .insert(metadata)
      .values({ key, value: encoded })
      .onConflictDoUpdate({ target: metadata.key, set: { value: encoded } })
      .run()
  }
  close(): void {
    this.connection.close()
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`
  return JSON.stringify(value) ?? 'null'
}
