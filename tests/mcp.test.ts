import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { setup, workerInput, assignmentInput } from './helpers.ts'
import { LocalServer } from '../src/mcp/server.ts'

test('real HTTP MCP roundtrip authenticates the Worker, persists feedback and rejects forged identity', async (t) => {
  const { store, engine } = setup()
  const worker = engine.create(workerInput()),
    assignment = engine.assign(assignmentInput(worker.id))
  const credential = store.require('credential', `${worker.id}:1`)
  const errors: unknown[] = []
  const server = new LocalServer(engine, {
    port: 0,
    pause: async () => {},
    kick: () => {},
    view: (id) => engine.view(id),
    report: (error) => errors.push(error),
  })
  const endpoint = await server.start()
  const client = new Client({ name: 'test-worker', version: '1' })
  t.after(async () => {
    await client.close()
    await server.close()
    store.close()
  })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${endpoint}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${credential.token}` } },
    }),
  )
  const tools = await client.listTools()
  assert.deepEqual(
    tools.tools.map((tool) => tool.name),
    ['worker_feedback'],
  )
  const args = { key: 'report', kind: 'result', content: 'Tests pass', assignmentId: assignment.id }
  const first = await client.callTool({ name: 'worker_feedback', arguments: args })
  const again = await client.callTool({ name: 'worker_feedback', arguments: args })
  assert.equal(first.isError, undefined)
  assert.deepEqual(first.content, again.content)
  assert.equal(store.require('assignment', assignment.id).status, 'completed')
  assert.equal(store.list('effect').filter((e) => e.kind === 'notify').length, 1)
  const forged = await client.callTool({
    name: 'worker_feedback',
    arguments: { ...args, workerId: 'another' },
  })
  assert.equal(forged.isError, true)
  const unauthorized = await fetch(`${endpoint}/mcp`, { method: 'POST', body: '{}' })
  assert.equal(unauthorized.status, 401)
  const origin = await fetch(`${endpoint}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${credential.token}`, Origin: 'https://example.com' },
    body: '{}',
  })
  assert.equal(origin.status, 403)
  const control = await fetch(`${endpoint}/control`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${credential.token}` },
    body: JSON.stringify({ action: 'status' }),
  })
  assert.equal(control.status, 401)
  assert.deepEqual(errors, [])
})

test('terminal control waits until in-flight delivery drains and leaves delivery paused', async (t) => {
  const { store, engine } = setup(),
    worker = engine.create(workerInput())
  let release!: () => void
  const drained = new Promise<void>((resolve) => {
    release = resolve
  })
  let waiting!: () => void
  const entered = new Promise<void>((resolve) => {
    waiting = resolve
  })
  const server = new LocalServer(engine, {
    port: 0,
    pause: async () => {
      waiting()
      await drained
    },
    kick: () => {},
    view: (id) => engine.view(id),
    report: () => {},
  })
  const endpoint = await server.start()
  t.after(async () => {
    await server.close()
    store.close()
  })
  let returned = false
  const response = fetch(`${endpoint}/control`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${server.controlToken}` },
    body: JSON.stringify({ action: 'pause', workerId: worker.id }),
  }).then((response) => {
    returned = true
    return response
  })
  await entered
  assert.equal(engine.worker(worker.id).paused, true)
  assert.equal(returned, false)
  release()
  assert.equal((await response).status, 200)
})
