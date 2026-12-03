import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../packages/database/src/index.ts'
import {
  TaskStore,
  Tree,
  TreeService,
  defaultDocumentRefs,
  resolveDocumentPath,
} from '../packages/task/src/index.ts'

const spec = [{ key: 'spec' as const, path: '.tasks/example/spec.md' }]

test('document references default, replace, clear and survive content changes, moves and soft deletion', (t) => {
  const store = new TaskStore(':memory:')
  t.after(() => store.close())
  const tree = new Tree(store)
  tree.createRoot('router', { id: 'root', title: 'Root' })
  assert.deepEqual(tree.getTask('root').documents_ref, [])
  tree.createChild('root', { id: 'child', title: 'Child', documents_ref: spec })
  tree.createChild('root', { id: 'destination', title: 'Destination' })
  tree.updateTask('child', { title: 'Renamed', parentId: 'destination' })
  assert.deepEqual(tree.getTask('child').documents_ref, spec)
  tree.updateTask('child', { documents_ref: [{ key: 'result', path: '/tmp/result.md' }] })
  assert.deepEqual(tree.getTask('child').documents_ref, [{ key: 'result', path: '/tmp/result.md' }])
  tree.updateTask('child', { documents_ref: [] })
  assert.deepEqual(tree.getTask('child').documents_ref, [])
  tree.updateTask('child', { documents_ref: spec })
  assert.deepEqual(tree.deleteTask('child')[0]!.documents_ref, spec)
})

test('invalid references reject the whole transaction instead of partially replacing content or adding nodes', (t) => {
  const store = new TaskStore(':memory:')
  t.after(() => store.close())
  const tree = new Tree(store),
    service = new TreeService(store)
  tree.createRoot('router', { id: 'root', title: 'Root', documents_ref: spec })
  const invalid = [
    null,
    {},
    'path.md',
    [{ key: 'prd', path: 'a.md' }],
    [...spec, ...spec],
    [{ ...spec[0], extra: true }],
    [null],
    ['a.md'],
    ...[
      '',
      ' ',
      '~/.tasks/a.md',
      'https://host/a.md',
      'file:///tmp/a.md',
      '//host/a.md',
      '$HOME/spec.md',
      '${HOME}/spec.md',
      '$(pwd)/spec.md',
      '`pwd`/spec.md',
      'a.pdf',
      '/tmp/a.md\n',
      '\0a.md',
      ' a.md',
    ].map((path) => [{ key: 'spec', path }]),
  ]
  for (const documents_ref of invalid) {
    assert.throws(
      () => tree.updateTask('root', { title: 'Wrong', documents_ref: documents_ref as never }),
      { code: 'INVALID_INPUT' },
    )
    assert.equal(tree.getTask('root').title, 'Root')
    assert.deepEqual(tree.getTask('root').documents_ref, spec)
    assert.throws(
      () =>
        service.addTasks({
          parentId: 'root',
          tasks: [
            { title: 'Earlier valid' },
            { title: 'Invalid', documents_ref: documents_ref as never },
          ],
        }),
      { code: 'INVALID_INPUT' },
    )
    assert.equal(tree.getChild('root').length, 0)
  }
})

test('old Task databases gain empty references without losing IDs, contents or tombstones', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'task-migrate-')),
    path = join(dir, 'tasks.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(path)
  const sql = readFileSync(
    new URL('../packages/task/migrations/0000_initial.sql', import.meta.url),
    'utf8',
  )
  const journal = JSON.parse(
    readFileSync(
      new URL('../packages/task/migrations/meta/_journal.json', import.meta.url),
      'utf8',
    ),
  )
  db.exec(sql)
  db.exec(
    'CREATE TABLE __task_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
  )
  db.prepare('INSERT INTO __task_migrations (hash, created_at) VALUES (?, ?)').run(
    createHash('sha256').update(sql).digest('hex'),
    journal.entries[0].when,
  )
  db.exec(
    "INSERT INTO task_nodes (id, router_id, title, goal, created_at, updated_at, deleted_at) VALUES ('old', 'router', 'Old title', 'Goal', 'before', 'before', NULL), ('deleted', 'past', 'History', '', 'before', 'before', 'yesterday')",
  )
  db.close()
  const store = new TaskStore(path)
  assert.deepEqual(store.getTask('old')!.documents_ref, [])
  assert.equal(store.getTask('old')!.goal, 'Goal')
  new Tree(store).updateTask('old', { documents_ref: spec })
  store.close()
  const reopened = new TaskStore(path),
    raw = openDatabase(path)
  t.after(() => {
    reopened.close()
    raw.close()
  })
  assert.deepEqual(reopened.getTask('old')!.documents_ref, spec)
  assert.equal(
    raw.prepare("SELECT deleted_at FROM task_nodes WHERE id='deleted'").pluck().get(),
    'yesterday',
  )
})

test('document paths use Router workspace and safe stable default directories without touching files', (t) => {
  const store = new TaskStore(':memory:')
  t.after(() => store.close())
  const tree = new Tree(store),
    service = new TreeService(store)
  tree.createRoot('router', { id: '../unsafe', title: 'Root', documents_ref: spec })
  const detail = service.getTask({ taskId: '../unsafe', workspace: '/router/workspace' })
  assert.match(detail, /\/router\/workspace\/\.tasks\/example\/spec.md/)
  assert.equal(resolveDocumentPath('/router', '../shared/spec.md'), '/shared/spec.md')
  assert.equal(resolveDocumentPath('/router', '/other/spec.md'), '/other/spec.md')
  assert.throws(() => resolveDocumentPath('relative', 'spec.md'), { code: 'INVALID_INPUT' })
  const hash = createHash('sha256').update('../unsafe').digest('hex')
  assert.equal(defaultDocumentRefs('../unsafe')[0]!.path, `.tasks/${hash}/spec.md`)
  const uuid = '00000000-0000-4000-8000-000000000000'
  assert.equal(defaultDocumentRefs(uuid)[0]!.path, `.tasks/${uuid}/spec.md`)
  assert.doesNotMatch(service.getTree({ routerId: 'router' }), /spec.md/)
})
