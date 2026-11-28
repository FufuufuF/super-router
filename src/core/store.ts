import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import type { Records } from './types.ts'

/** Single-runtime SQLite store. Callers commit state and effects in the same synchronous transaction. */
export class Store {
  private readonly db: DatabaseSync
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') chmodSync(path, 0o600)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS records (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(kind,id));
      CREATE TABLE IF NOT EXISTS requests (scope TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,key));
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);`)
    const version = this.meta<number>('schemaVersion')
    if (version !== undefined && version !== 1 && version !== 2) {
      this.close()
      throw new Error(`Unsupported database schema: ${version}`)
    }
    // Records are additive JSON, so v1 needs no data rewrite. Older dispatchers must
    // refuse this database rather than interpret rotate/retire as interruption.
    this.setMeta('schemaVersion', 2)
  }
  get<K extends keyof Records>(kind: K, id: string): Records[K] | undefined {
    const row = this.db.prepare('SELECT value FROM records WHERE kind=? AND id=?').get(kind, id)
    return row ? (JSON.parse(String(row.value)) as Records[K]) : undefined
  }
  require<K extends keyof Records>(kind: K, id: string): Records[K] {
    const value = this.get(kind, id)
    if (!value) throw new Error(`Unknown ${kind}: ${id}`)
    return value
  }
  list<K extends keyof Records>(kind: K): Records[K][] {
    return this.db
      .prepare('SELECT value FROM records WHERE kind=? ORDER BY seq')
      .all(kind)
      .map((row) => JSON.parse(String(row.value)) as Records[K])
  }
  put<K extends keyof Records>(kind: K, value: Records[K]): void {
    this.db
      .prepare(
        'INSERT INTO records(kind,id,value) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET value=excluded.value',
      )
      .run(kind, value.id, JSON.stringify(value))
  }
  atomic<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = run()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  /** Idempotency keys are scoped to the caller and operation; changed payloads are rejected. */
  request<T>(scope: string, key: string, input: unknown, run: () => T): T {
    if (!key.trim()) throw new Error('An idempotency key is required')
    const hash = createHash('sha256').update(canonical(input)).digest('hex')
    return this.atomic(() => {
      const row = this.db
        .prepare('SELECT hash,value FROM requests WHERE scope=? AND key=?')
        .get(scope, key)
      if (row) {
        if (row.hash !== hash)
          throw new Error('Idempotency key was already used with different arguments')
        return JSON.parse(String(row.value)) as T
      }
      const result = run()
      const encoded = JSON.stringify(result)
      this.db.prepare('INSERT INTO requests VALUES(?,?,?,?)').run(scope, key, hash, encoded)
      return JSON.parse(encoded) as T
    })
  }
  meta<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM metadata WHERE key=?').get(key)
    return row ? (JSON.parse(String(row.value)) as T) : undefined
  }
  setMeta(key: string, value: unknown): void {
    this.db
      .prepare(
        'INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(key, JSON.stringify(value))
  }
  close(): void {
    this.db.close()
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
