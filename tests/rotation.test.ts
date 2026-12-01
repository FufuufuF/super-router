import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from '../packages/superagent/src/core/engine.ts'
import { Store } from '../packages/superagent/src/core/store.ts'
import { Dispatcher } from '../packages/superagent/src/core/dispatcher.ts'
import { defaultRotationPolicy } from '../packages/superagent/src/core/rotation.ts'
import {
  DeliveryError,
  type Credential,
  type Message,
  type Worker,
} from '../packages/superagent/src/core/types.ts'
import { FakeCodex, workerInput, assignmentInput } from './helpers.ts'

const options = { pollMs: 50, retryMs: 50, maxAttempts: 3, concurrency: 4 }
const pressure = { usedTokens: 80_000, contextWindow: 100_000 }
const summary =
  'PRIVATE_HANDOFF: login investigation, direct human constraint: preserve API compatibility; next run regression tests.'

class RotatingCodex extends FakeCodex {
  generations: number[] = []
  ensureHook?: (worker: Worker) => Promise<void>
  override async ensure(worker: Worker, credential: Credential) {
    this.generations.push(worker.generation)
    await this.ensureHook?.(worker)
    return {
      ...(await super.ensure(worker, credential)),
      threadId: `thread:${worker.id}:${worker.generation}`,
      model: 'saved-model',
    }
  }
  override async inspect(worker: Worker) {
    return worker.generation === 1 ? super.inspect(worker) : { status: 'idle' as const }
  }
}

async function fixture(t: TestContext, path = ':memory:') {
  const store = new Store(path),
    engine = new Engine(store, { id: 'router', workspace: '/tmp' })
  const codex = new RotatingCodex(),
    notifications: Message[] = []
  const dispatcher = new Dispatcher(
    engine,
    codex,
    {
      send: async (_router, message) => {
        notifications.push(message)
      },
    },
    options,
  )
  t.after(async () => {
    await dispatcher.stop()
    store.close()
  })
  const worker = engine.create(workerInput())
  await dispatcher.settle()
  const assignment = engine.assign(assignmentInput(worker.id))
  await dispatcher.settle()
  const credential = store.require('credential', `${worker.id}:1`)
  codex.sendHook = async (current, message) => {
    if (message.internal === 'handoff') {
      const id = engine.worker(current.id).rotationId!
      engine.rotations.handoff(credential, {
        key: store.require('rotation', id).handoffKey!,
        rotationId: id,
        content: summary,
      })
    }
    const receipt = { turnId: `turn:${message.id}` }
    codex.receipts.set(message.id, receipt)
    return receipt
  }
  async function tick() {
    for (const effect of store.list('effect').filter((e) => e.status === 'pending'))
      store.put('effect', { ...effect, availableAt: 0 })
    await dispatcher.settle()
  }
  const high = () => engine.native({ workerId: worker.id, generation: 1, context: pressure })
  return {
    store,
    engine,
    codex,
    dispatcher,
    notifications,
    worker,
    assignment,
    credential,
    tick,
    high,
  }
}

test('usage events rotate the same Worker and Assignment without Router handoff text, preserving queued order', async (t) => {
  const f = await fixture(t)
  f.high()
  f.high()
  assert.equal(f.store.list('rotation').length, 1)
  const first = f.engine.send({ key: 'next1', workerId: f.worker.id, content: 'first followup' })
  const second = f.engine.send({ key: 'next2', workerId: f.worker.id, content: 'second followup' })
  await f.tick()
  await f.tick()
  await f.tick()
  const current = f.engine.worker(f.worker.id)
  assert.equal(current.generation, 2)
  assert.equal(current.assignmentId, f.assignment.id)
  assert.equal(current.routerId, f.worker.routerId)
  assert.equal(current.config.model, 'saved-model')
  assert.equal(f.store.require('assignment', f.assignment.id).status, 'working')
  assert.equal(f.store.list('session').length, 2)
  assert.equal(f.store.require('message', first.id).generation, 2)
  assert.deepEqual(
    f.codex.sent.slice(1).map((m) => m.internal ?? m.content),
    ['handoff', 'continuation', 'first followup', 'second followup'],
  )
  assert.equal(f.store.require('message', second.id).status, 'delivered')
  assert.equal(f.notifications.length, 0)
  assert.equal(JSON.stringify(f.engine.view(f.worker.id)).includes('PRIVATE_HANDOFF'), false)
  assert.notEqual(f.store.require('credential', `${f.worker.id}:2`).token, f.credential.token)
  const stale = f.engine.feedback(f.credential, {
    key: 'late',
    kind: 'result',
    assignmentId: f.assignment.id,
    content: 'late result',
  })
  assert.equal(stale.status, 'stale')
  f.engine.native({ workerId: f.worker.id, generation: 1, status: 'error', context: pressure })
  assert.equal(f.engine.worker(f.worker.id).generation, 2)
  assert.equal(f.engine.worker(f.worker.id).context, undefined)
})

test('running/approval boundaries and manual pause defer rotation, including handoffs already in flight', async (t) => {
  const f = await fixture(t)
  f.codex.states.set(f.worker.id, { status: 'running' })
  f.engine.native({ workerId: f.worker.id, generation: 1, status: 'running', context: pressure })
  await f.tick()
  assert.equal(f.codex.sent.length, 1)
  f.engine.pause(f.worker.id, true)
  f.codex.states.set(f.worker.id, { status: 'idle' })
  f.engine.native({ workerId: f.worker.id, generation: 1, status: 'idle' })
  await f.tick()
  assert.equal(f.codex.sent.length, 1)
  f.engine.pause(f.worker.id, false)
  const hook = f.codex.sendHook!
  f.codex.sendHook = async (worker, message) => {
    if (message.internal === 'handoff') f.engine.pause(worker.id, true)
    return hook(worker, message)
  }
  await f.tick()
  await f.tick()
  assert.equal(f.engine.worker(f.worker.id).generation, 1)
  assert.ok(f.store.list('rotation')[0]!.handoff)
  f.engine.pause(f.worker.id, false)
  await f.tick()
  await f.tick()
  assert.equal(f.engine.worker(f.worker.id).generation, 2)
})

test('pre-delivery usage catches growth after enqueue, and uncertain earlier work blocks rotation', async (t) => {
  const f = await fixture(t)
  const message = f.engine.send({ key: 'queued', workerId: f.worker.id, content: 'queued work' })
  f.codex.states.set(f.worker.id, { status: 'idle', context: pressure })
  await f.tick()
  assert.equal(f.store.require('message', message.id).status, 'queued')
  assert.equal(
    f.codex.sent.some((m) => m.id === message.id),
    false,
  )
  const sentBeforeUncertainty = f.codex.sent.length
  f.store.put('message', { ...message, status: 'uncertain' })
  f.store.put('effect', { ...f.store.require('effect', `send:${message.id}`), status: 'uncertain' })
  await f.tick()
  assert.equal(f.codex.sent.length, sentBeforeUncertainty)
  f.engine.pause(f.worker.id, true)
  f.engine.resolveDelivery(message.id, 'delivered', 'verified-turn')
  f.engine.pause(f.worker.id, false)
  await f.tick()
  await f.tick()
  assert.equal(f.engine.worker(f.worker.id).generation, 2)
})

test('handoff RPC acceptance without receipt is reconciled on restart before switching, never resent blindly', async (t) => {
  const f = await fixture(t)
  const hook = f.codex.sendHook!
  f.codex.sendHook = async (worker, message) => {
    const receipt = await hook(worker, message)
    if (message.internal === 'handoff') throw new DeliveryError('uncertain', 'lost receipt')
    return receipt
  }
  f.high()
  await f.tick()
  await f.tick()
  const rotation = f.store.list('rotation')[0]!
  assert.equal(f.store.require('message', rotation.handoffMessageId!).status, 'uncertain')
  assert.equal(f.engine.worker(f.worker.id).generation, 1)
  assert.equal(f.notifications.length, 1)
  assert.equal(JSON.stringify(f.notifications).includes(summary), false)
  await f.dispatcher.recover()
  await f.tick()
  await f.tick()
  assert.equal(f.engine.worker(f.worker.id).generation, 2)
  assert.equal(f.codex.sent.filter((m) => m.internal === 'handoff').length, 1)
})

test('missing handoff fails visibly without completing the assignment; valid later submission plus retry recovers', async (t) => {
  const f = await fixture(t)
  f.codex.sendHook = async (_worker, m) => ({ turnId: `turn:${m.id}` })
  f.high()
  await f.tick()
  await f.tick()
  const rotation = f.store.list('rotation')[0]!
  assert.equal(f.store.require('effect', `rotate:${rotation.id}`).status, 'failed')
  assert.equal(f.notifications.length, 1)
  assert.equal(f.engine.worker(f.worker.id).generation, 1)
  assert.throws(
    () =>
      f.engine.feedback(f.credential, {
        key: 'wrong',
        kind: 'result',
        assignmentId: f.assignment.id,
        content: summary,
      }),
    /worker_handoff/,
  )
  f.engine.rotations.handoff(f.credential, {
    key: rotation.handoffKey!,
    rotationId: rotation.id,
    content: summary,
  })
  f.engine.retryEffect(`rotate:${rotation.id}`)
  await f.tick()
  await f.tick()
  assert.equal(f.engine.worker(f.worker.id).generation, 2)
})

test('cancel during successor preparation prevents binding switch and continuation', async (t) => {
  const f = await fixture(t)
  f.high()
  await f.tick()
  f.codex.ensureHook = async (worker) => {
    if (worker.generation === 2) f.engine.cancel(worker.id, 'cancel-rotation')
  }
  await f.tick()
  await f.tick()
  assert.equal(f.engine.worker(f.worker.id).generation, 1)
  assert.equal(f.store.list('rotation')[0]!.phase, 'cancelled')
  assert.equal(f.store.require('assignment', f.assignment.id).status, 'cancelled')
  assert.equal(
    f.codex.sent.some((m) => m.internal === 'continuation'),
    false,
  )
  assert.throws(
    () =>
      f.engine.feedback(f.store.require('credential', `${f.worker.id}:2`), {
        key: 'early',
        kind: 'progress',
        content: 'future',
      }),
    /not active/,
  )
})

test('restart after successor creation retains staged generation and resumes without another handoff', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rotation-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'state.sqlite')
  const f = await fixture(t, path)
  f.high()
  await f.tick()
  const rotation = f.store.list('rotation')[0]!
  const staged = f.engine.rotations.successor(rotation.id)
  await f.codex.ensure(staged.worker, staged.credential)
  f.store.put('effect', {
    ...f.store.require('effect', `rotate:${rotation.id}`),
    status: 'running',
  })
  await f.dispatcher.stop()
  // A second store/Engine stands in for a new process, using only persisted records.
  const store = new Store(path),
    engine = new Engine(store, { id: 'router', workspace: '/tmp' })
  const next = new Dispatcher(engine, f.codex, { send: async () => {} }, options)
  t.after(async () => {
    await next.stop()
    store.close()
  })
  await next.recover()
  await next.settle()
  assert.equal(engine.worker(f.worker.id).generation, 2)
  assert.equal(store.require('credential', `${f.worker.id}:2`).token, staged.credential.token)
  assert.equal(f.codex.sent.filter((m) => m.internal === 'handoff').length, 1)
  assert.equal(f.codex.sent.filter((m) => m.internal === 'continuation').length, 1)
})

test('rotation policy can be disabled and malformed/old usage cannot trigger a rotation', (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const engine = new Engine(store, { id: 'router', workspace: '/tmp' }, Date.now, {
    ...defaultRotationPolicy,
    enabled: false,
  })
  const worker = engine.create(workerInput())
  store.put('worker', { ...worker, sessionId: 'session', status: 'idle' })
  engine.native({ workerId: worker.id, generation: 1, context: pressure })
  assert.equal(store.list('rotation').length, 0)
  engine.native({
    workerId: worker.id,
    generation: 1,
    context: { usedTokens: NaN, contextWindow: 0 },
  })
  assert.deepEqual(engine.worker(worker.id).context, pressure)
})

test('human discussion after a handoff forces a fresh summary before committing the successor', async (t) => {
  const f = await fixture(t)
  f.high()
  await f.tick()
  const first = f.store.list('rotation')[0]!
  const latest = f.codex.latestTurnId.bind(f.codex)
  let changed = true
  f.codex.latestTurnId = async (worker) => (changed ? 'new-human-turn' : latest(worker))
  await f.tick()
  assert.equal(f.engine.worker(f.worker.id).generation, 1)
  assert.equal(f.store.require('rotation', first.id).phase, 'requested')
  changed = false
  await f.tick()
  await f.tick()
  assert.equal(f.engine.worker(f.worker.id).generation, 2)
  assert.equal(f.codex.sent.filter((m) => m.internal === 'handoff').length, 2)
  assert.notEqual(f.store.require('rotation', first.id).handoffKey, first.handoffKey)
})

test('successor continuation waits for retirement of the old executor', async (t) => {
  const f = await fixture(t)
  let stopOld = false
  f.codex.retire = async () => {
    if (!stopOld) throw new DeliveryError('busy', 'old terminal busy')
  }
  f.high()
  await f.tick()
  await f.tick()
  assert.equal(f.engine.worker(f.worker.id).generation, 2)
  assert.equal(
    f.codex.sent.some((m) => m.internal === 'continuation'),
    false,
  )
  stopOld = true
  await f.tick()
  assert.equal(f.codex.sent.filter((m) => m.internal === 'continuation').length, 1)
})

test('version one state upgrades without rewriting existing workers or queued work', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rotation-migration-'))
  const path = join(dir, 'state.sqlite')
  const old = new Store(path)
  const engine = new Engine(old, { id: 'router', workspace: '/tmp' })
  const worker = engine.create(workerInput())
  const message = engine.send({ key: 'queued', workerId: worker.id, content: 'preserve me' })
  old.setMeta('schemaVersion', 1)
  old.close()
  const store = new Store(path)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(store.meta('schemaVersion'), 2)
  assert.deepEqual(store.require('worker', worker.id), worker)
  assert.deepEqual(store.require('message', message.id), message)
})
