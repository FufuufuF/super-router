import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup, workerInput, assignmentInput } from './helpers.ts'

test('acceptance persists work and distinct effects atomically, with scoped idempotency', (t) => {
  const { store, engine } = setup()
  t.after(() => store.close())
  const worker = engine.create(workerInput())
  assert.deepEqual(engine.create(workerInput()), worker)
  assert.throws(() => engine.create({ ...workerInput(), name: 'changed' }), /different arguments/)
  const assignment = engine.assign(assignmentInput(worker.id))
  assert.deepEqual(engine.assign(assignmentInput(worker.id)), assignment)
  assert.throws(() => engine.assign(assignmentInput(worker.id, 'another')), /active assignment/)
  const one = engine.send({ key: '1', workerId: worker.id, content: 'First' })
  const two = engine.send({ key: '2', workerId: worker.id, content: 'Second' })
  assert.equal(one.assignmentId, assignment.id)
  assert.notEqual(one.id, two.id)
  assert.equal(store.list('effect').filter((e) => e.kind === 'send').length, 3)
  assert.throws(() =>
    store.atomic(() => {
      store.put('worker', { ...worker, name: 'rollback' })
      throw new Error('crash')
    }),
  )
  assert.equal(engine.worker(worker.id).name, worker.name)
})

test('turn completion does not complete an assignment; feedback and notification are deduplicated', (t) => {
  const { store, engine } = setup()
  t.after(() => store.close())
  const worker = engine.create(workerInput()),
    assignment = engine.assign(assignmentInput(worker.id))
  const credential = store.require('credential', `${worker.id}:1`)
  engine.native({ workerId: worker.id, generation: 1, status: 'idle' })
  assert.equal(store.require('assignment', assignment.id).status, 'accepted')
  const progress = engine.feedback(credential, {
    key: 'progress',
    assignmentId: assignment.id,
    kind: 'progress',
    content: 'Working',
  })
  assert.equal(store.list('effect').filter((e) => e.kind === 'notify').length, 0)
  assert.equal(progress.status, 'recorded')
  const args = {
    key: 'result',
    assignmentId: assignment.id,
    kind: 'result' as const,
    content: 'Fixed and tested',
  }
  const feedback = engine.feedback(credential, args)
  assert.deepEqual(engine.feedback(credential, args), feedback)
  assert.equal(store.require('assignment', assignment.id).status, 'completed')
  assert.equal(store.list('effect').filter((e) => e.kind === 'notify').length, 1)
  const discussion = engine.feedback(credential, {
    key: 'follow-on',
    kind: 'question',
    content: 'Discuss the next step',
  })
  assert.equal(discussion.status, 'recorded')
  assert.equal(engine.authenticate(credential.token)?.workerId, worker.id)
  assert.equal(engine.authenticate('fake'), undefined)
  assert.ok(!JSON.stringify(engine.view(worker.id)).includes(credential.token))
})

test('feedback cannot impersonate another assignment; stale sessions are retained without changing current work', (t) => {
  const { store, engine } = setup()
  t.after(() => store.close())
  const a = engine.create(workerInput('a')),
    b = engine.create(workerInput('b'))
  const assigned = engine.assign(assignmentInput(b.id))
  const credential = store.require('credential', `${a.id}:1`)
  assert.throws(
    () =>
      engine.feedback(credential, {
        key: 'wrong',
        assignmentId: assigned.id,
        kind: 'result',
        content: 'Mine',
      }),
    /another worker/,
  )
  assert.equal(store.list('message').filter((m) => m.direction === 'from_worker').length, 0)
  store.put('worker', { ...a, generation: 2 })
  const feedback = engine.feedback(credential, {
    key: 'late',
    kind: 'blocked',
    content: 'Old session',
  })
  assert.equal(feedback.status, 'stale')
  assert.equal(engine.worker(a.id).reason, undefined)
  assert.equal(store.list('effect').filter((e) => e.kind === 'notify').length, 0)
  engine.native({ workerId: a.id, generation: 1, status: 'error', reason: 'late error' })
  assert.equal(engine.worker(a.id).status, 'initializing')
})

test('result without an assignment and invalid feedback roll back all side effects', (t) => {
  const { store, engine } = setup()
  t.after(() => store.close())
  const worker = engine.create(workerInput()),
    credential = store.require('credential', `${worker.id}:1`)
  assert.throws(
    () => engine.feedback(credential, { key: 'bad', kind: 'result', content: 'Done' }),
    /requires an assignment/,
  )
  const assignment = engine.assign(assignmentInput(worker.id))
  assert.throws(
    () => engine.feedback(credential, { key: 'missing', kind: 'progress', content: 'No context' }),
    /name the current assignment/,
  )
  engine.cancel(worker.id, 'cancel')
  assert.throws(
    () =>
      engine.feedback(credential, {
        key: 'late',
        assignmentId: assignment.id,
        kind: 'result',
        content: 'Done',
      }),
    /no longer active/,
  )
  assert.equal(store.list('message').filter((m) => m.direction === 'from_worker').length, 0)
})

test('business blockers survive native turn completion and repeated approval events notify once', (t) => {
  const { store, engine } = setup()
  t.after(() => store.close())
  const worker = engine.create(workerInput()),
    assignment = engine.assign(assignmentInput(worker.id))
  engine.feedback(store.require('credential', `${worker.id}:1`), {
    key: 'blocked',
    kind: 'blocked',
    assignmentId: assignment.id,
    content: 'Need an API decision',
  })
  engine.native({ workerId: worker.id, generation: 1, status: 'idle' })
  assert.equal(engine.worker(worker.id).blockedReason, 'Need an API decision')
  engine.native({
    workerId: worker.id,
    generation: 1,
    status: 'approval',
    reason: 'Needs native approval',
  })
  engine.native({
    workerId: worker.id,
    generation: 1,
    status: 'approval',
    reason: 'Needs native approval',
  })
  assert.equal(store.list('effect').filter((e) => e.kind === 'notify').length, 2)
})
