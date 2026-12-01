/** Opt-in real-model test. All native processes and state belong to this temporary fixture. */
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Runtime } from '../packages/superagent/src/runtime.ts'
import { readManifest } from '../packages/superagent/src/codex/files.ts'

if (process.env.DSH_SMOKE_LIVE !== '1')
  throw new Error('This test calls the configured model. Run DSH_SMOKE_LIVE=1 pnpm smoke:rotation')
const dir = mkdtempSync(join(tmpdir(), 'dsh-rotation-smoke-'))
const errors: unknown[] = []
const notices: unknown[] = []
let runtime: Runtime | undefined
async function until(check: () => boolean, label: string) {
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    if (check()) return
    if (errors.length) throw new Error(`Runtime failed while ${label}`)
    await delay(200)
  }
  throw new Error(`Timed out: ${label}`)
}
try {
  runtime = await Runtime.start(
    {
      stateDir: dir,
      workspace: dir,
      routerSessionId: 'rotation-smoke',
      codexBinary: process.env.DSH_CODEX_BINARY ?? 'codex',
      pollMs: 100,
      retryMs: 100,
    },
    {
      send: async (_router, message) => {
        notices.push(message)
      },
    },
    (error) => errors.push(error),
  )
  const { engine, dispatcher } = runtime
  const worker = engine.create({
    key: 'worker',
    name: 'Rotation smoke',
    purpose: 'Verify private handoff',
    config: {
      cwd: dir,
      sandbox: 'read-only',
      instructions:
        'Communication test only. Do not read or modify files or run shell commands. Use only dsh_worker tools when requested.',
    },
  })
  dispatcher.kick()
  await until(() => Boolean(engine.worker(worker.id).sessionId), 'initializing Worker')
  const firstThread = engine.store.require('session', engine.worker(worker.id).sessionId!).threadId
  const message = engine.send({
    key: 'seed',
    workerId: worker.id,
    content:
      'Remember this exact marker for a later question: ROTATION_SMOKE_CONTEXT_7391. Reply READY and end the turn. Do not call tools.',
  })
  dispatcher.kick()
  await until(
    () =>
      engine.store.require('message', message.id).status === 'delivered' &&
      engine.worker(worker.id).status === 'idle',
    'seeding native context',
  )
  assert.ok(engine.worker(worker.id).context, 'Native token usage event was not observed')
  // A synthetic pressure signal avoids spending a full context window merely to trigger the real handoff.
  engine.native({
    workerId: worker.id,
    generation: 1,
    context: { usedTokens: 90_000, contextWindow: 100_000 },
  })
  dispatcher.kick()
  await until(() => {
    const rotation = engine.store.list('rotation')[0]
    return Boolean(
      rotation?.continuationMessageId &&
      engine.store.require('message', rotation.continuationMessageId).status === 'delivered' &&
      engine.worker(worker.id).status === 'idle',
    )
  }, 'rotating and consuming private handoff')
  const current = engine.worker(worker.id)
  assert.equal(current.generation, 2)
  assert.notEqual(engine.store.require('session', current.sessionId!).threadId, firstThread)
  assert.equal(notices.length, 0, 'Handoff should not notify Router')
  const handoff = engine.store.list('rotation')[0]!.handoff!
  assert.ok(handoff.includes('ROTATION_SMOKE_CONTEXT_7391'))
  assert.equal(JSON.stringify(engine.view(worker.id)).includes(handoff), false)
  const verify = engine.send({
    key: 'verify',
    workerId: worker.id,
    content:
      'Retrieve the exact marker from our previous Thread. Call dsh_worker.worker_feedback with key "verify-marker", kind "progress", and content equal to only that exact marker. Omit assignmentId. Then end the turn.',
  })
  dispatcher.kick()
  await until(
    () =>
      engine.store
        .list('message')
        .some((m) => m.direction === 'from_worker' && m.content === 'ROTATION_SMOKE_CONTEXT_7391'),
    'verifying retained context',
  )
  await until(
    () =>
      engine.store.require('message', verify.id).status === 'delivered' &&
      engine.worker(worker.id).status === 'idle',
    'finishing verification',
  )
  assert.equal(notices.length, 0)
  await runtime.stop()
  runtime = await Runtime.start(
    {
      stateDir: dir,
      workspace: dir,
      routerSessionId: 'rotation-smoke',
      codexBinary: process.env.DSH_CODEX_BINARY ?? 'codex',
      pollMs: 100,
    },
    { send: async () => {} },
  )
  await until(
    () => runtime!.engine.worker(worker.id).status === 'idle',
    'recovering generation two',
  )
  assert.equal(runtime.engine.worker(worker.id).generation, 2)
  console.log(
    'PASS: native token event → private MCP handoff → new Thread → old process retirement → context recall → restart; no Router handoff messages',
  )
} finally {
  await runtime?.stop()
  for (const file of readdirSync(dir, { recursive: true }).filter(
    (p) => typeof p === 'string' && p.endsWith('manifest.json'),
  )) {
    const manifest = readManifest(join(dir, String(file)))
    if (manifest?.pid)
      try {
        process.kill(manifest.pid, 'SIGTERM')
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
      }
  }
  rmSync(dir, { recursive: true, force: true })
}
