import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setup, FakeCodex, workerInput, assignmentInput } from './helpers.ts'
import { Dispatcher } from '../packages/superagent/src/core/dispatcher.ts'
import { DeliveryError, type Message } from '../packages/superagent/src/core/types.ts'
const options = { pollMs: 50, retryMs: 50, maxAttempts: 3, concurrency: 4 }

test('paused delivery retains messages, workers progress independently and ordinary messages keep order', async (t) => {
  const { store, engine } = setup(),
    codex = new FakeCodex()
  const dispatcher = new Dispatcher(engine, codex, { send: async () => {} }, options)
  t.after(async () => {
    await dispatcher.stop()
    store.close()
  })
  const a = engine.create(workerInput('a')),
    b = engine.create(workerInput('b'))
  engine.pause(a.id, true)
  const one = engine.send({ key: '1', workerId: a.id, content: 'one' }),
    two = engine.send({ key: '2', workerId: a.id, content: 'two' })
  const three = engine.send({ key: '3', workerId: b.id, content: 'three' })
  await dispatcher.settle()
  assert.deepEqual(
    codex.sent.map((m) => m.id),
    [three.id],
  )
  engine.pause(a.id, false)
  await dispatcher.settle()
  assert.deepEqual(
    codex.sent.map((m) => m.id),
    [three.id, one.id, two.id],
  )
})

test('crash after remote acceptance reconciles against native history without resending', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'state.sqlite')
  const first = setup(path),
    codex = new FakeCodex()
  const initial = new Dispatcher(first.engine, codex, { send: async () => {} }, options)
  const worker = first.engine.create(workerInput())
  await initial.settle()
  const message = first.engine.send({ key: 'send', workerId: worker.id, content: 'Work' })
  first.store.put('effect', {
    ...first.store.require('effect', `send:${message.id}`),
    status: 'running',
  })
  first.store.put('message', { ...message, status: 'sending' })
  await initial.stop()
  first.store.close()
  codex.receipts.set(message.id, { turnId: 'accepted-before-crash' })
  const restored = setup(path)
  const next = new Dispatcher(restored.engine, codex, { send: async () => {} }, options)
  t.after(async () => {
    await next.stop()
    restored.store.close()
  })
  await next.recover()
  await next.settle()
  assert.equal(restored.store.require('message', message.id).turnId, 'accepted-before-crash')
  assert.equal(restored.store.require('effect', `send:${message.id}`).status, 'done')
  assert.equal(codex.sent.length, 0)
})

test('unverifiable delivery blocks later messages; notification can still reach Router', async (t) => {
  const { store, engine } = setup(),
    codex = new FakeCodex(),
    notified: Message[] = []
  const dispatcher = new Dispatcher(
    engine,
    codex,
    {
      send: async (_router, message) => {
        notified.push(message)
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
  codex.sendHook = async () => {
    throw new DeliveryError('uncertain', 'connection lost')
  }
  const first = engine.send({ key: 'first', workerId: worker.id, content: 'one' })
  const second = engine.send({ key: 'second', workerId: worker.id, content: 'two' })
  await dispatcher.settle()
  assert.equal(store.require('message', first.id).status, 'uncertain')
  assert.equal(store.require('message', second.id).status, 'queued')
  const credential = store.require('credential', `${worker.id}:1`)
  engine.feedback(credential, { key: 'question', kind: 'question', content: 'Need input' })
  await dispatcher.settle()
  assert.equal(notified.length, 1)
  await dispatcher.recover()
  await dispatcher.settle()
  assert.equal(codex.sent.length, 1)
  engine.pause(worker.id, true)
  engine.resolveDelivery(first.id, 'not_sent')
  codex.sendHook = undefined
  engine.pause(worker.id, false)
  await dispatcher.settle()
  assert.deepEqual(
    codex.sent.map((m) => m.id),
    [first.id, first.id, second.id],
  )
})

test('cancel during an in-flight send cancels queued work and interrupts after receipt', async (t) => {
  const { store, engine } = setup(),
    codex = new FakeCodex()
  const dispatcher = new Dispatcher(engine, codex, { send: async () => {} }, options)
  t.after(async () => {
    await dispatcher.stop()
    store.close()
  })
  const worker = engine.create(workerInput())
  await dispatcher.settle()
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = Promise.withResolvers<void>()
  codex.sendHook = async () => {
    started.resolve()
    await pending
    return { turnId: 'in-flight' }
  }
  const assignment = engine.assign(assignmentInput(worker.id))
  const extra = engine.send({ key: 'extra', workerId: worker.id, content: 'Extra' })
  dispatcher.kick()
  await started.promise
  engine.cancel(worker.id, 'cancel')
  release()
  await dispatcher.settle()
  assert.equal(store.require('message', extra.id).status, 'cancelled')
  assert.equal(store.require('assignment', assignment.id).status, 'cancelled')
  assert.deepEqual(codex.interrupted, [worker.id])
  assert.equal(codex.sent.length, 1)
})

test('busy rejection arriving after cancellation never requeues the cancelled send', async (t) => {
  const { store, engine } = setup(),
    codex = new FakeCodex()
  const dispatcher = new Dispatcher(engine, codex, { send: async () => {} }, options)
  t.after(async () => {
    await dispatcher.stop()
    store.close()
  })
  const worker = engine.create(workerInput())
  await dispatcher.settle()
  let release!: () => void
  const started = Promise.withResolvers<void>()
  codex.sendHook = async () => {
    await new Promise<void>((resolve) => {
      release = resolve
      started.resolve()
    })
    throw new DeliveryError('busy', 'human turn')
  }
  const message = engine.send({ key: 'send', workerId: worker.id, content: 'Work' })
  dispatcher.kick()
  await started.promise
  engine.cancel(worker.id, 'cancel')
  release()
  await dispatcher.settle()
  assert.equal(store.require('message', message.id).status, 'cancelled')
  engine.pause(worker.id, false)
  await dispatcher.settle()
  assert.equal(codex.sent.length, 1)
})
