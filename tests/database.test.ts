import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../packages/database/src/index.ts'
import { Store } from '../packages/superagent/src/core/store.ts'

test('database connections retain private files and durable SQLite settings without owning business tables', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-database-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'private', 'state.sqlite')
  const db = openDatabase(path)
  t.after(() => db.close())
  assert.equal(statSync(join(dir, 'private')).mode & 0o777, 0o700)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal')
  assert.equal(db.pragma('synchronous', { simple: true }), 2)
  assert.equal(db.pragma('busy_timeout', { simple: true }), 5000)
  assert.deepEqual(db.prepare('SELECT name FROM sqlite_master').all(), [])
})

test('Store reopens pre-workspace data and idempotency receipts and rejects newer schemas', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-legacy-db-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'state.sqlite')
  createLegacyDatabase(path).close()
  const store = new Store(path)
  try {
    assert.equal(store.meta('schemaVersion'), 2)
    assert.equal(store.meta('mcpPort'), 43210)
    assert.deepEqual(store.require('router', 'router'), { id: 'router', workspace: '/tmp' })
    assert.deepEqual(
      store.request('scope', 'key', {}, () => assert.fail('must reuse saved receipt')),
      { saved: true },
    )
    assert.throws(
      () => store.request('scope', 'key', { changed: true }, () => null),
      /different arguments/,
    )
    store.setMeta('schemaVersion', 999)
  } finally {
    store.close()
  }
  assert.throws(() => new Store(path), /Unsupported database schema: 999/)
  const db = openDatabase(path)
  try {
    assert.equal(
      db.prepare("SELECT value FROM metadata WHERE key='schemaVersion'").pluck().get(),
      '999',
    )
  } finally {
    db.close()
  }
})

test('driver transactions roll back nested writes and receipts with the enclosing business operation', (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  store.atomic(() => {
    store.setMeta('outer', 'committed')
    assert.throws(() =>
      store.atomic(() => {
        store.setMeta('inner', 'discarded')
        throw new Error('nested failure')
      }),
    )
    assert.equal(store.meta('inner'), undefined)
  })
  assert.equal(store.meta('outer'), 'committed')
  assert.throws(() =>
    store.atomic(() => {
      store.request('scope', 'retry', {}, () => {
        store.setMeta('business', 'discarded')
        return { accepted: true }
      })
      throw new Error('outer failure')
    }),
  )
  assert.equal(store.meta('business'), undefined)
  let calls = 0
  const retry = () => store.request('scope', 'retry', {}, () => ++calls)
  assert.equal(retry(), 1)
  assert.equal(retry(), 1)
  assert.equal(calls, 1)
  assert.throws(
    () =>
      store.atomic(() => {
        store.setMeta('async', 'discarded')
        return Promise.resolve()
      }),
    /cannot return a promise/,
  )
  assert.equal(store.meta('async'), undefined)
})

test('business transactions acquire the writer lock before the first write and release it on rollback', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-db-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'state.sqlite')
  const store = new Store(path)
  const contender = openDatabase(path)
  t.after(() => {
    contender.close()
    store.close()
  })
  contender.pragma('busy_timeout = 1')
  const write = () => contender.prepare('INSERT INTO metadata VALUES (?,?)').run('other', 'true')
  assert.throws(
    () =>
      store.atomic(() => {
        assert.throws(write, { code: 'SQLITE_BUSY' })
        throw new Error('rollback')
      }),
    /rollback/,
  )
  write()
  assert.equal(store.meta('other'), true)
})

for (const version of [1, 2]) {
  test(`Drizzle adopts legacy v${version} once without changing stored records or request receipts`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'superagent-adopt-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'state.sqlite')
    const legacy = createLegacyDatabase(path, version)
    const before = {
      records: legacy.prepare('SELECT * FROM records ORDER BY seq').all(),
      requests: legacy.prepare('SELECT * FROM requests').all(),
    }
    legacy.close()
    for (let i = 0; i < 2; i++) {
      const store = new Store(path)
      assert.equal(store.meta('schemaVersion'), 2)
      store.close()
    }
    const raw = new DatabaseSync(path)
    t.after(() => raw.close())
    assert.deepEqual(raw.prepare('SELECT * FROM records ORDER BY seq').all(), before.records)
    assert.deepEqual(raw.prepare('SELECT * FROM requests').all(), before.requests)
    assert.equal(raw.prepare('SELECT count(*) AS n FROM __superagent_migrations').get()!.n, 1)
  })
}

test('migration failure preserves legacy data and an empty journal is retried safely', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-migration-failure-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'state.sqlite')
  const legacy = createLegacyDatabase(path, 1)
  legacy.exec(`CREATE TRIGGER fail_migration BEFORE INSERT ON metadata
    BEGIN SELECT RAISE(ABORT, 'forced migration failure'); END;`)
  legacy.close()
  assert.throws(() => new Store(path))
  const raw = new DatabaseSync(path)
  try {
    assert.equal(raw.prepare('SELECT count(*) AS n FROM __superagent_migrations').get()!.n, 0)
    assert.equal(
      raw.prepare("SELECT value FROM metadata WHERE key='schemaVersion'").get()!.value,
      '1',
    )
    assert.equal(raw.prepare('SELECT count(*) AS n FROM records').get()!.n, 1)
    assert.equal(
      raw.prepare("SELECT name FROM sqlite_master WHERE name='records_kind_id_unique'").get(),
      undefined,
    )
    raw.exec('DROP TRIGGER fail_migration')
  } finally {
    raw.close()
  }
  const store = new Store(path)
  t.after(() => store.close())
  assert.equal(store.meta('schemaVersion'), 2)
  assert.deepEqual(store.require('router', 'router'), { id: 'router', workspace: '/tmp' })
})

test('unknown versions and partial legacy tables are rejected before recording migrations', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-unknown-schema-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const scenario of ['newer', 'partial', 'missing-constraint']) {
    const path = join(dir, `${scenario}.sqlite`)
    const legacy = createLegacyDatabase(path, scenario === 'newer' ? 999 : 2)
    if (scenario === 'partial') legacy.exec('DROP TABLE requests')
    if (scenario === 'missing-constraint')
      legacy.exec(`DROP TABLE records;
      CREATE TABLE records(seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL);`)
    const before = legacy.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all()
    legacy.close()
    assert.throws(() => new Store(path), /Unsupported|Incomplete|missing its identity constraint/)
    const raw = new DatabaseSync(path)
    try {
      assert.deepEqual(
        raw.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),
        before,
      )
    } finally {
      raw.close()
    }
  }
})

test('typed JSON queries preserve ordering, upserts and normalized idempotency results', (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  store.put('router', { id: 'first', workspace: '/a' })
  store.put('router', { id: 'second', workspace: '/b' })
  store.put('router', { id: 'first', workspace: '/changed' })
  assert.deepEqual(store.list('router'), [
    { id: 'first', workspace: '/changed' },
    { id: 'second', workspace: '/b' },
  ])
  const first = store.request('json', 'key', {}, () => ({ omitted: undefined, date: new Date(0) }))
  const retried = store.request('json', 'key', {}, () => assert.fail('must reuse receipt'))
  assert.deepEqual(first, { date: '1970-01-01T00:00:00.000Z' })
  assert.deepEqual(retried, first)
  assert.equal(
    store.request('json', 'null', {}, () => null),
    null,
  )
  assert.equal(
    store.request('json', 'null', {}, () => assert.fail('must reuse null')),
    null,
  )
  store.setMeta('nullable', null)
  assert.equal(store.meta('nullable'), null)
  assert.equal(store.meta('missing'), undefined)
})

function createLegacyDatabase(path: string, version = 2): DatabaseSync {
  // Build the fixture using the old schema directly, independently of the new database package.
  const legacy = new DatabaseSync(path)
  legacy.exec(`
    CREATE TABLE records (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(kind,id));
    CREATE TABLE requests (scope TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,key));
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO metadata VALUES ('schemaVersion', '2'), ('mcpPort', '43210');
    INSERT INTO records(kind,id,value) VALUES ('router','router','{"id":"router","workspace":"/tmp"}');
    INSERT INTO requests VALUES ('scope', 'key', '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a', '{"saved":true}');
  `)
  legacy
    .prepare("UPDATE metadata SET value=? WHERE key='schemaVersion'")
    .run(JSON.stringify(version))
  return legacy
}
