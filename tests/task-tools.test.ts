import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createTaskExtension } from '../apps/dsh-plugin/src/task.ts'
import { LocalServer } from '../packages/superagent/src/mcp/server.ts'
import { setup, workerInput, assignmentInput } from './helpers.ts'

function receipt(result: Awaited<ReturnType<Client['callTool']>>) {
  assert.ok(!result.isError, JSON.stringify(result))
  return (result.content as { type: string; text: string }[]).map((c) => c.text).join('\n')
}
function detail(text: string) {
  return JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n')))
}

test('authenticated Worker Task tools share Router storage, preserve documents and never kick dispatch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'task-tools-'))
  const { engine, store } = setup(),
    worker = engine.create(workerInput())
  const extension = await createTaskExtension({
    routerId: engine.router.id,
    workspace: dir,
    stateDir: dir,
  })
  let kicks = 0
  const server = new LocalServer(engine, {
    port: 0,
    pause: async () => {},
    kick: () => {
      kicks++
    },
    view: (id) => engine.view(id),
    report: () => {},
    extension,
  })
  const endpoint = await server.start(),
    client = new Client({ name: 'task-test', version: '1' })
  t.after(async () => {
    await client.close()
    await server.close()
    await extension.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${endpoint}/mcp`), {
      requestInit: {
        headers: { Authorization: `Bearer ${store.require('credential', `${worker.id}:1`).token}` },
      },
    }),
  )
  const inventory = (await client.listTools()).tools
  assert.equal(inventory.filter((tool) => tool.name.startsWith('task_')).length, 9)
  assert.equal(
    inventory.find((tool) => tool.name === 'task_add')!.annotations!.idempotentHint,
    false,
  )
  assert.equal(inventory.find((tool) => tool.name === 'task_get')!.annotations!.readOnlyHint, true)
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args })
  const created = receipt(
    await call('task_create_tree', {
      root: {
        title: 'Page',
        children: [
          { title: 'API', documents_ref: [{ key: 'spec', path: 'spec.md' }] },
          { title: 'Group' },
        ],
      },
    }),
  )
  const ids = [...created.matchAll(/\[([\da-f-]{36})\]/g)].map((match) => match[1]!)
  assert.equal(ids.length, 3)
  const [root, api, group] = ids
  const beforeEffects = store.list('effect')
  const result = detail(receipt(await call('task_get', { taskId: api })))
  assert.equal(result.documents[0].absolutePath, join(dir, 'spec.md'))
  assert.equal(result.routerId, engine.router.id)
  assert.match(receipt(await call('task_get_ancestors', { taskId: api })), /Page/)
  assert.match(receipt(await call('task_get_children', { taskId: root })), /Group/)
  await call('task_move', { taskId: api, newParentId: group })
  const invalid = await call('task_update', {
    taskId: api,
    patch: {
      documents_ref: [
        { key: 'spec', path: 'spec.md' },
        { key: 'spec', path: 'duplicate.md' },
      ],
    },
  })
  assert.equal(invalid.isError, true)
  assert.match(JSON.stringify(invalid), /INVALID_INPUT/)
  assert.equal(
    (await call('task_create_tree', { routerId: 'forged', root: { title: 'Bad' } })).isError,
    true,
  )
  assert.equal(
    (await call('task_update', { taskId: api, patch: { parentId: root } })).isError,
    true,
  )
  writeFileSync(join(dir, 'spec.md'), '# Spec\nPreserve this source.\n')
  receipt(await call('task_remove', { taskId: group }))
  assert.equal(readFileSync(join(dir, 'spec.md'), 'utf8'), '# Spec\nPreserve this source.\n')
  assert.match(JSON.stringify(await call('task_get', { taskId: api })), /TASK_NOT_FOUND/)
  assert.equal(kicks, 0)
  assert.deepEqual(store.list('assignment'), [])
  assert.deepEqual(store.list('effect'), beforeEffects)

  // Task operations also work during an assignment; retries of feedback do not re-run work.
  const assignment = engine.assign(assignmentInput(worker.id))
  const feedback = {
    key: 'partial',
    kind: 'result',
    assignmentId: assignment.id,
    content: `Saved ${join(dir, 'spec.md')}; document registration failed; unrelated work may continue.`,
  }
  const first = await call('worker_feedback', feedback),
    retry = await call('worker_feedback', feedback)
  assert.deepEqual(first.content, retry.content)
  assert.equal(store.list('message').filter((m) => m.direction === 'from_worker').length, 1)
  assert.equal(store.list('assignment').length, 1)
  assert.equal(readFileSync(join(dir, 'spec.md'), 'utf8'), '# Spec\nPreserve this source.\n')
})
