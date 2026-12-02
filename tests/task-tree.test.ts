import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../packages/database/src/index.ts'
import { Store } from '../packages/superagent/src/core/store.ts'
import {
  Tree,
  TreeService,
  TaskStore,
  type TaskContentPatch,
  type TaskPatch,
} from '../packages/task/src/index.ts'

function fixture(t: TestContext) {
  const store = new TaskStore(':memory:')
  t.after(() => store.close())
  let id = 0
  return { store, tree: new Tree(store), service: new TreeService(store, () => `T${++id}`) }
}

function databasePath(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'task-tree-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'state.sqlite')
}

test('atomic operations create a Router-owned tree and return ancestors and direct children', (t) => {
  const { store, tree } = fixture(t)
  const root = tree.createRoot('router', { id: 'root', title: 'Users', goal: 'Manage users' })
  const child = tree.createChild('root', { id: 'child', title: 'List' })
  tree.createChild('child', { id: 'leaf', title: 'API' })
  tree.createChild('root', { id: 'sibling', title: 'Disable' })
  assert.equal(child.routerId, 'router')
  assert.equal(child.goal, '')
  assert.deepEqual(tree.getAncestors('leaf'), [root, child])
  assert.deepEqual(tree.getAncestors('root'), [])
  assert.deepEqual(
    tree.getChild('root').map((task) => task.id),
    ['child', 'sibling'],
  )
  assert.deepEqual(tree.getChild('leaf'), [])
  assert.throws(() => tree.createRoot('router', { id: 'duplicate', title: 'Other' }), {
    code: 'TREE_EXISTS',
  })
  assert.throws(() => tree.createChild('missing', { id: 'orphan', title: 'Orphan' }), {
    code: 'TASK_NOT_FOUND',
  })
  assert.throws(() => tree.getTask('missing'), { code: 'TASK_NOT_FOUND' })
  assert.throws(() => tree.getChild('missing'), { code: 'TASK_NOT_FOUND' })
  assert.throws(() => tree.getAncestors('missing'), { code: 'TASK_NOT_FOUND' })
  assert.equal(store.getTask('orphan'), undefined)
  tree.createRoot('other-router', { id: 'other-root', title: 'Separate tree' })
  assert.equal(store.getRoot('other-router')!.id, 'other-root')
})

test('moving a subtree preserves IDs, content and descendants while changing the ancestor chain', (t) => {
  const { tree, service } = fixture(t)
  service.createTree({
    routerId: 'router',
    root: {
      title: 'Users',
      children: [
        {
          title: 'List',
          goal: 'Original instructions',
          children: [{ title: 'API', goal: 'API instructions' }],
        },
        { title: 'Disable' },
      ],
    },
  })
  const before = tree.getTask('T2')
  const leaf = tree.getTask('T3')
  const receipt = service.moveTask({ taskId: 'T2', newParentId: 'T4' })
  assert.match(receipt, /from \[T1\] to \[T4\]/)
  assert.match(receipt, /API \[T3\]/)
  const moved = tree.getTask('T2')
  assert.deepEqual({ ...moved, updatedAt: before.updatedAt }, { ...before, parentId: 'T4' })
  assert.deepEqual(tree.getTask('T3'), leaf)
  assert.deepEqual(
    tree.getAncestors('T3').map((task) => task.id),
    ['T1', 'T4', 'T2'],
  )
  assert.deepEqual(
    tree.getChild('T1').map((task) => task.id),
    ['T4'],
  )
  service.updateTask({ taskId: 'T4', patch: { goal: 'Changed parent instructions' } })
  assert.equal(tree.getTask('T2').goal, 'Original instructions')
  assert.equal(tree.getTask('T3').goal, 'API instructions')
})

test('structure validation rejects cycles, cross-tree moves, root changes and missing parents atomically', (t) => {
  const { tree, service } = fixture(t)
  service.createTree({
    routerId: 'router',
    root: { title: 'Root', children: [{ title: 'Child', children: [{ title: 'Leaf' }] }] },
  })
  service.createTree({ routerId: 'other', root: { title: 'Other' } })
  for (const [taskId, parentId, code] of [
    ['T2', 'T2', 'CYCLE'],
    ['T2', 'T3', 'CYCLE'],
    ['T2', 'T4', 'CROSS_TREE_MOVE'],
    ['T1', 'T2', 'ROOT_MOVE'],
    ['T2', null, 'ROOT_MOVE'],
    ['T2', 'missing', 'TASK_NOT_FOUND'],
  ] as const) {
    const before = tree.getTask(taskId)
    assert.throws(() => tree.updateTask(taskId, { parentId, title: 'Must roll back' }), { code })
    assert.deepEqual(tree.getTask(taskId), before)
  }
  assert.throws(
    () => service.updateTask({ taskId: 'T2', patch: { parentId: 'T4' } as TaskContentPatch }),
    { code: 'INVALID_INPUT' },
  )
  assert.throws(() => service.moveTask({ taskId: 'T2', newParentId: null as unknown as string }), {
    code: 'INVALID_INPUT',
  })
  tree.updateTask('T2', { parentId: 'T1' })
  assert.equal(tree.getTask('T2').parentId, 'T1')
})

test('content updates validate fields and preserve identity, ownership and descendants', (t) => {
  const { tree, service } = fixture(t)
  service.createTree({
    routerId: 'router',
    root: { title: 'Root', children: [{ title: 'Child' }] },
  })
  const child = tree.getTask('T2')
  const receipt = service.updateTask({
    taskId: 'T1',
    patch: { title: 'Renamed', goal: 'New goal' },
  })
  assert.match(receipt, /Renamed \[T1\]/)
  assert.match(receipt, /New goal/)
  assert.deepEqual(tree.getTask('T2'), child)
  for (const patch of [
    { title: '  ' },
    { goal: null },
    { id: 'new-id' },
    { routerId: 'other' },
    { deletedAt: 'now' },
    { createdAt: 'now' },
    { parentId: 3 },
  ]) {
    assert.throws(() => tree.updateTask('T1', patch as TaskPatch), { code: 'INVALID_INPUT' })
  }
  assert.equal(tree.getTask('T1').title, 'Renamed')
  assert.equal(tree.getTask('T1').goal, 'New goal')
})

test('Markdown reads and receipts identify nested inputs, duplicate titles, goals and empty trees', (t) => {
  const { service } = fixture(t)
  assert.match(service.getTree({ routerId: 'router' }), /No task tree/)
  assert.equal(
    service.createTree({
      routerId: 'router',
      root: {
        title: 'Users',
        goal: 'Manage users',
        children: [{ title: 'Same' }, { title: 'Same' }],
      },
    }),
    'Created task tree:\n\n```text\nUsers [T1]\n  Manage users\n├── Same [T2]\n└── Same [T3]\n```',
  )
  const receipt = service.addTasks({
    parentId: 'T2',
    tasks: [{ title: 'API', children: [{ title: 'Tests' }] }],
  })
  assert.match(receipt, /Added 2 task\(s\) under \[T2\]/)
  assert.match(receipt, /API \[T4\]\n {4}└── Tests \[T5\]/)
  const markdown = service.getTree({ routerId: 'router' })
  for (const id of ['T1', 'T2', 'T3', 'T4', 'T5']) assert.ok(markdown.includes(`[${id}]`))
  assert.equal(service.getTree({ routerId: 'router' }), markdown)
  service.updateTask({ taskId: 'T1', patch: { goal: '```ts\nconst a = 1\n```' } })
  const withFence = service.getTree({ routerId: 'router' })
  assert.ok(withFence.includes('````text\n'))
  assert.ok(withFence.endsWith('\n````'))
})

test('nested create and add roll back earlier inserts when later nodes or IDs fail', (t) => {
  const { store, service, tree } = fixture(t)
  assert.throws(
    () =>
      service.createTree({
        routerId: 'router',
        root: {
          title: 'Root',
          children: [{ title: 'Valid' }, { title: 'Bad child', children: [{ title: '' }] }],
        },
      }),
    { code: 'INVALID_INPUT' },
  )
  assert.equal(store.getRoot('router'), undefined)
  assert.equal(store.getTask('T2'), undefined)
  const stable = new TreeService(store, () => 'same-id')
  assert.throws(
    () =>
      stable.createTree({
        routerId: 'router',
        root: { title: 'Root', children: [{ title: 'Collision' }] },
      }),
    /UNIQUE/,
  )
  assert.equal(store.getRoot('router'), undefined)
  tree.createRoot('router', { id: 'root', title: 'Root' })
  assert.throws(
    () => service.addTasks({ parentId: 'root', tasks: [{ title: 'Good' }, { title: '' }] }),
    { code: 'INVALID_INPUT' },
  )
  assert.deepEqual(tree.getChild('root'), [])
  assert.throws(() => service.addTasks({ parentId: 'root', tasks: [] }), { code: 'INVALID_INPUT' })
  assert.throws(
    () =>
      service.addTasks({
        parentId: 'root',
        tasks: [{ title: 'Bad children', children: null as never }],
      }),
    { code: 'INVALID_INPUT' },
  )
  assert.deepEqual(tree.getChild('root'), [])
})

test('remove deletes only the current subtree and releases the binding after removing the root', (t) => {
  const { store, tree, service } = fixture(t)
  service.createTree({
    routerId: 'router',
    root: {
      title: 'Root',
      children: [
        { title: 'Remove', children: [{ title: 'Keep' }, { title: 'Delete leaf' }] },
        { title: 'Destination' },
      ],
    },
  })
  service.moveTask({ taskId: 'T3', newParentId: 'T5' })
  const receipt = service.removeTask({ taskId: 'T2' })
  assert.match(receipt, /Remove \[T2\]/)
  assert.match(receipt, /Delete leaf \[T4\]/)
  assert.doesNotMatch(receipt, /\[T3\]/)
  assert.equal(tree.getTask('T3').parentId, 'T5')
  for (const id of ['T2', 'T4']) {
    assert.equal(store.getTask(id), undefined)
    assert.throws(() => tree.getTask(id), { code: 'TASK_NOT_FOUND' })
  }
  assert.throws(() => tree.createChild('T2', { id: 'orphan', title: 'Invalid' }), {
    code: 'TASK_NOT_FOUND',
  })
  assert.throws(() => service.removeTask({ taskId: 'T2' }), { code: 'TASK_NOT_FOUND' })
  assert.match(service.removeTask({ taskId: 'T1' }), /Router has no active task tree/)
  assert.equal(store.getRoot('router'), undefined)
  service.createTree({ routerId: 'router', root: { title: 'Replacement' } })
  assert.equal(store.getRoot('router')!.title, 'Replacement')
  assert.throws(
    () => tree.createChild(store.getRoot('router')!.id, { id: 'T1', title: 'Reused ID' }),
    /UNIQUE/,
  )
})

test('soft deletion retains data across reopen and Task migrations coexist with Superagent', (t) => {
  const path = databasePath(t)
  const superagent = new Store(path)
  superagent.setMeta('unrelated', { preserved: true })
  superagent.close()
  let store = new TaskStore(path)
  const tree = new Tree(store)
  tree.createRoot('router', { id: 'old', title: 'Old tree', goal: 'Historical content' })
  tree.createChild('old', { id: 'leaf', title: 'Child' })
  tree.deleteTask('old')
  tree.createRoot('router', { id: 'new', title: 'New tree' })
  store.close()
  store = new TaskStore(path)
  t.after(() => store.close())
  assert.equal(store.getRoot('router')!.id, 'new')
  assert.equal(store.getTask('old'), undefined)
  const db = openDatabase(path)
  t.after(() => db.close())
  const old = db.prepare('SELECT * FROM task_nodes WHERE id = ?').get('old') as {
    goal: string
    deleted_at: string
  }
  assert.equal(old.goal, 'Historical content')
  assert.ok(old.deleted_at)
  assert.equal(db.prepare('SELECT count(*) FROM task_nodes').pluck().get(), 3)
  assert.equal(db.prepare('SELECT count(*) FROM __task_migrations').pluck().get(), 1)
  assert.equal(db.prepare('SELECT count(*) FROM __superagent_migrations').pluck().get(), 1)
  const reopened = new Store(path)
  t.after(() => reopened.close())
  assert.deepEqual(reopened.meta('unrelated'), { preserved: true })
})

test('failure during deletion rolls back every tombstone and preserves the Router binding', (t) => {
  const path = databasePath(t)
  const store = new TaskStore(path)
  const db = openDatabase(path)
  t.after(() => {
    db.close()
    store.close()
  })
  const tree = new Tree(store)
  tree.createRoot('router', { id: 'root', title: 'Root' })
  tree.createChild('root', { id: 'child', title: 'Child' })
  db.exec(`CREATE TRIGGER fail_delete BEFORE UPDATE OF deleted_at ON task_nodes
    WHEN NEW.id = 'child'
    BEGIN SELECT RAISE(ABORT, 'forced deletion failure'); END;`)
  assert.throws(
    () => new TreeService(store).removeTask({ taskId: 'root' }),
    /forced deletion failure/,
  )
  assert.equal(store.getRoot('router')!.id, 'root')
  assert.equal(tree.getTask('child').deletedAt, null)
  assert.equal(
    db.prepare('SELECT count(*) FROM task_nodes WHERE deleted_at IS NOT NULL').pluck().get(),
    0,
  )
})

test('transactions lock before validation, support nested rollback and reject asynchronous callbacks', (t) => {
  const path = databasePath(t)
  const store = new TaskStore(path)
  const db = openDatabase(path)
  t.after(() => {
    db.close()
    store.close()
  })
  db.pragma('busy_timeout = 1')
  const tree = new Tree(store)
  const write = () =>
    db.exec(
      "INSERT INTO task_nodes (id, router_id, title, goal, created_at, updated_at) VALUES ('contender', 'other', 'Other', '', 'now', 'now')",
    )
  assert.throws(
    () =>
      store.atomic(() => {
        assert.throws(write, { code: 'SQLITE_BUSY' })
        tree.createRoot('router', { id: 'rolled-back', title: 'Root' })
        throw new Error('outer failure')
      }),
    /outer failure/,
  )
  assert.equal(store.getRoot('router'), undefined)
  write()
  store.atomic(() => {
    tree.createRoot('router', { id: 'root', title: 'Root' })
    assert.throws(
      () =>
        store.atomic(() => {
          tree.createChild('root', { id: 'child', title: 'Child' })
          throw new Error('nested failure')
        }),
      /nested failure/,
    )
  })
  assert.equal(store.getRoot('router')!.id, 'root')
  assert.equal(store.getTask('child'), undefined)
  assert.throws(
    () =>
      store.atomic(() => {
        tree.createChild('root', { id: 'async', title: 'Invalid transaction' })
        return Promise.resolve()
      }),
    /cannot return a promise/,
  )
  assert.equal(store.getTask('async'), undefined)
})
