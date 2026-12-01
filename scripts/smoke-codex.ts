/** Real app-server smoke without model inference. Only processes created in this temporary fixture are stopped. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Store } from '../packages/superagent/src/core/store.ts'
import { Engine } from '../packages/superagent/src/core/engine.ts'
import { LocalServer } from '../packages/superagent/src/mcp/server.ts'
import { NativeCodexAdapter } from '../packages/superagent/src/codex/adapter.ts'
import { RpcClient } from '../packages/superagent/src/codex/rpc.ts'
import { readManifest } from '../packages/superagent/src/codex/files.ts'

const dir = mkdtempSync(join(tmpdir(), 'dsh-codex-smoke-'))
const store = new Store(join(dir, 'state.sqlite'))
const engine = new Engine(store, { id: 'smoke-router', workspace: dir })
const worker = engine.create({
  key: 'smoke',
  name: 'Protocol smoke',
  purpose: 'Validate native binding',
  config: { cwd: dir, sandbox: 'read-only' },
})
const credential = store.require('credential', `${worker.id}:1`)
const server = new LocalServer(engine, {
  port: 0,
  pause: async () => {},
  kick: () => {},
  view: (id) => engine.view(id),
  report: console.error,
})
let adapter: NativeCodexAdapter | undefined, second: RpcClient | undefined, mcp: Client | undefined
let pid: number | undefined
try {
  const endpoint = await server.start()
  const options = {
    stateDir: dir,
    binary: process.env.DSH_CODEX_BINARY ?? 'codex',
    expectedVersion: '0.172.0',
    mcpUrl: `${endpoint}/mcp`,
    rpcTimeoutMs: 15_000,
    startupTimeoutMs: 15_000,
  }
  adapter = new NativeCodexAdapter(options, (event) => engine.native(event))
  const session = await adapter.ensure(worker, credential)
  const manifest = readManifest(join(dir, 'workers', worker.id, 'manifest.json'))!
  pid = manifest.pid
  assert.equal((await adapter.inspect(worker)).status, 'idle')
  second = await RpcClient.connect(manifest.endpoint, manifest.token, 15_000)
  const inventory = z
    .object({ data: z.array(z.object({ name: z.string(), runtimeStatus: z.string().nullable() })) })
    .parse(await second.call('mcpServerStatus/list', { threadId: session.threadId }))
  const enabled = inventory.data
    .filter((server) => server.runtimeStatus !== 'disabled')
    .map((server) => server.name)
  console.log('Enabled MCP inventory:', enabled)
  assert.deepEqual(enabled, ['dsh_worker'])
  const history = await second.call('thread/read', {
    threadId: session.threadId,
    includeTurns: true,
  })
  assert.ok(JSON.stringify(history).includes(session.threadId))
  await second.call('thread/resume', { threadId: session.threadId, excludeTurns: true })
  await adapter.close()
  adapter = new NativeCodexAdapter(options, (event) => engine.native(event))
  const resumed = await adapter.ensure(worker, credential)
  assert.equal(resumed.threadId, session.threadId)
  assert.equal(readManifest(join(dir, 'workers', worker.id, 'manifest.json'))!.pid, pid)
  if (process.env.DSH_SMOKE_LIVE === '1') {
    const message = engine.send({
      key: 'native-smoke',
      workerId: worker.id,
      content:
        'This is a communication integration test. Submit one successful dsh_worker worker_feedback call with these exact JSON arguments: {"key":"native-smoke-feedback","kind":"question","content":"NATIVE_MCP_OK"}. If validation fails, correct the arguments and retry with the same key. This is a discussion, so omit assignmentId. Do not read or write files, run commands, or call any other tool. Reply SMOKE_OK only after a persisted feedback receipt.',
    })
    const receipt = await adapter.send(worker, message)
    const deadline = Date.now() + 90_000
    while (
      Date.now() < deadline &&
      !store
        .list('message')
        .some((m) => m.content === 'NATIVE_MCP_OK' && m.direction === 'from_worker')
    ) {
      await delay(500)
      if ((await adapter.inspect(worker)).status === 'idle') break
    }
    assert.ok(
      store
        .list('message')
        .some((m) => m.content === 'NATIVE_MCP_OK' && m.direction === 'from_worker'),
      'Native model did not report through MCP within 90 seconds',
    )
    while (Date.now() < deadline && (await adapter.inspect(worker)).status !== 'idle')
      await delay(250)
    assert.deepEqual(await adapter.reconcile(worker, message), receipt)
    console.log('Native model → Worker MCP → durable notification: passed')
  }
  second.close()
  second = undefined
  await adapter.close()
  process.kill(pid!, 'SIGTERM')
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      process.kill(pid!, 0)
      await delay(50)
    } catch {
      break
    }
  }
  adapter = new NativeCodexAdapter(options, (event) => engine.native(event))
  const restarted = await adapter.ensure(worker, credential)
  assert.equal(restarted.threadId, session.threadId)
  assert.notEqual(readManifest(join(dir, 'workers', worker.id, 'manifest.json'))!.pid, pid)
  pid = readManifest(join(dir, 'workers', worker.id, 'manifest.json'))!.pid
  mcp = new Client({ name: 'smoke-feedback', version: '1' })
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${endpoint}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${credential.token}` } },
    }),
  )
  const response = await mcp.callTool({
    name: 'worker_feedback',
    arguments: {
      key: 'smoke-feedback',
      kind: 'question',
      content: 'Native thread and feedback connection verified.',
    },
  })
  assert.ok(!response.isError)
  assert.equal(
    store.list('effect').filter((effect) => effect.kind === 'notify').length,
    process.env.DSH_SMOKE_LIVE === '1' ? 2 : 1,
  )
  console.log(
    JSON.stringify(
      {
        codexVersion: '0.172.0',
        threadId: session.threadId,
        secondClient: 'same thread',
        reconnect: 'same process and thread',
        processRestart: 'same durable thread',
        mcp: 'feedback persisted and notification queued',
        modelInference:
          process.env.DSH_SMOKE_LIVE === '1' ? 'native MCP roundtrip passed' : 'not exercised',
      },
      null,
      2,
    ),
  )
} finally {
  await mcp?.close()
  second?.close()
  await adapter?.close()
  pid ??= readManifest(join(dir, 'workers', worker.id, 'manifest.json'))?.pid
  if (pid) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
    }
  }
  await server.close()
  store.close()
  rmSync(dir, { recursive: true, force: true })
}
