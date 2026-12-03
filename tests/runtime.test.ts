import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Runtime } from '../packages/superagent/src/runtime.ts'

test('a state directory has one runtime owner and restores the same MCP endpoint after restart', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-runtime-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const input = { stateDir, workspace: '/tmp', routerSessionId: 'router' },
    inbox = { send: async () => {} }
  const first = await Runtime.start(input, inbox)
  const before = JSON.parse(readFileSync(join(stateDir, 'control.json'), 'utf8')) as {
    endpoint: string
    token: string
  }
  assert.equal(statSync(stateDir).mode & 0o777, 0o700)
  assert.equal(statSync(join(stateDir, 'state.sqlite')).mode & 0o777, 0o600)
  assert.equal(statSync(join(stateDir, 'control.json')).mode & 0o777, 0o600)
  await assert.rejects(Runtime.start(input, inbox), /Lock file is already being held/)
  await first.stop()
  const second = await Runtime.start(input, inbox)
  t.after(() => second.stop())
  const after = JSON.parse(readFileSync(join(stateDir, 'control.json'), 'utf8')) as {
    endpoint: string
    token: string
  }
  assert.equal(after.endpoint, before.endpoint)
  assert.notEqual(after.token, before.token)
  const status = await fetch(`${after.endpoint}/control`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${after.token}` },
    body: JSON.stringify({ action: 'status' }),
  })
  assert.deepEqual(await status.json(), { workers: [] })
  await second.stop()
  await assert.rejects(
    Runtime.start({ ...input, routerSessionId: 'another' }, inbox),
    /another Router/,
  )
})

test('extensions initialize under the state lease and failures release resources for a clean retry', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-extension-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const input = {
    stateDir,
    workspace: '/tmp',
    routerSessionId: 'session',
    routerId: 'stable-router',
  }
  const inbox = { send: async () => {} }
  await assert.rejects(
    Runtime.start(
      input,
      inbox,
      () => {},
      true,
      () => {
        throw new Error('extension failed')
      },
    ),
    /extension failed/,
  )
  let closed = false,
    captured: unknown
  const runtime = await Runtime.start(
    input,
    inbox,
    () => {},
    true,
    (context) => {
      captured = context
      return {
        tools: [],
        close: () => {
          closed = true
        },
      }
    },
  )
  assert.deepEqual(captured, { routerId: 'stable-router', workspace: '/tmp', stateDir })
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  const running = runtime.runOperation(async () => {
    entered.resolve()
    await release.promise
    assert.equal(closed, false)
  })
  await entered.promise
  const stopping = runtime.stop()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(closed, false)
  release.resolve()
  await running
  await stopping
  assert.equal(closed, true)
  await assert.rejects(
    runtime.runOperation(() => 'late'),
    /stopping/,
  )
  const restored = await Runtime.start({ ...input, routerSessionId: 'replacement-session' }, inbox)
  assert.equal(restored.engine.router.id, 'stable-router')
  await restored.stop()
})
