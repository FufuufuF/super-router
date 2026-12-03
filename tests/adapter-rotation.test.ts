import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { NativeCodexAdapter } from '../packages/superagent/src/codex/adapter.ts'
import { manifestPath, readManifest, savePrivate } from '../packages/superagent/src/codex/files.ts'
import type { NativeEvent, Worker } from '../packages/superagent/src/core/types.ts'

test('native generations use separate manifests/connections and last usage events, never cumulative totals', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-adapter-rotation-'))
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No TCP address')
  const endpoint = `ws://127.0.0.1:${address.port}`
  const events: NativeEvent[] = [],
    starts: Record<string, unknown>[] = []
  const adapter = new NativeCodexAdapter(
    {
      stateDir: dir,
      binary: process.execPath,
      expectedVersion: process.version,
      mcpUrl: 'http://127.0.0.1:9999/mcp',
      rpcTimeoutMs: 1000,
      startupTimeoutMs: 1000,
      workerToolNames: ['task_get'],
      workerInstructions: 'Read the explicitly assigned skill file.',
    },
    (event) => events.push(event),
  )
  t.after(async () => {
    await adapter.close()
    for (const client of server.clients) client.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  })
  let count = 0
  server.on('connection', (socket) => {
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString())
      if (frame.id === undefined) return
      let result: unknown = {}
      if (frame.method === 'config/read') result = { config: {} }
      if (frame.method === 'thread/start') {
        starts.push(frame.params)
        result = {
          thread: { id: `thread-${++count}`, status: { type: 'idle' } },
          cwd: dir,
          model: 'fixed-model',
          approvalPolicy: 'on-request',
          sandbox: { type: 'workspaceWrite' },
        }
      }
      if (frame.method === 'thread/read') {
        // These are the exact 0.172.0 field names. A large cumulative total must not rotate a fresh Thread.
        socket.send(
          JSON.stringify({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: frame.params.threadId,
              turnId: 'turn',
              tokenUsage: {
                last: { totalTokens: 1234 },
                total: { totalTokens: 9_000_000 },
                modelContextWindow: 100_000,
              },
            },
          }),
        )
        result = { thread: { id: frame.params.threadId, status: { type: 'idle' } } }
      }
      socket.send(JSON.stringify({ id: frame.id, result }))
    })
  })
  const worker: Worker = {
    id: 'worker-test',
    routerId: 'router',
    name: 'test',
    purpose: 'test',
    config: {
      cwd: dir,
      instructions: '',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
    },
    generation: 1,
    paused: false,
    status: 'idle',
    activityAt: 0,
  }
  const configHash = createHash('sha256')
    .update(JSON.stringify({ config: worker.config, mcpUrl: 'http://127.0.0.1:9999/mcp' }))
    .digest('hex')
  for (const generation of [1, 2])
    savePrivate(manifestPath(dir, worker.id, generation), {
      workerId: worker.id,
      generation,
      configHash,
      endpoint,
      token: 'test-native-token',
      codexVersion: process.version,
      binary: process.execPath,
    })
  const one = await adapter.ensure(worker, {
    id: 'c1',
    workerId: worker.id,
    generation: 1,
    token: 'one',
  })
  const next = { ...worker, generation: 2 }
  const two = await adapter.ensure(next, {
    id: 'c2',
    workerId: worker.id,
    generation: 2,
    token: 'two',
  })
  assert.notEqual(one.threadId, two.threadId)
  assert.equal(
    (await adapter.ensure(worker, { id: 'c1', workerId: worker.id, generation: 1, token: 'one' }))
      .threadId,
    one.threadId,
  )
  assert.equal(readManifest(manifestPath(dir, worker.id, 1))!.threadId, one.threadId)
  assert.equal(readManifest(manifestPath(dir, worker.id, 2))!.threadId, two.threadId)
  assert.deepEqual((await adapter.inspect(worker)).context, {
    usedTokens: 1234,
    contextWindow: 100_000,
  })
  await adapter.inspect(next)
  assert.deepEqual(
    events.filter((e) => e.context).map((e) => e.generation),
    [1, 2],
  )
  const config = starts[0]!.config as { mcp_servers: { dsh_worker: { enabled_tools: string[] } } }
  assert.deepEqual(config.mcp_servers.dsh_worker.enabled_tools, [
    'worker_feedback',
    'worker_handoff',
    'task_get',
  ])
  assert.match(String(starts[0]!.developerInstructions), /Read the explicitly assigned skill file/)
})
