import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  loadRegistry,
  managedStateDir,
  saveRegistry,
} from '../packages/superagent/src/dsh/registry.ts'

function fixture(t: import('node:test').TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), 'router-registry-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  mkdirSync(join(stateDir, 'routers'))
  return { stateDir, path: join(stateDir, 'routers/registry.json') }
}

test('v1 migration preserves legacy identity and state paths, backs up the original, and is repeatable', (t) => {
  const { stateDir, path } = fixture(t)
  const original = JSON.stringify({
    version: 1,
    routers: [{ id: 'old-session', workspace: '/project' }],
  })
  writeFileSync(path, original)
  const registrations = loadRegistry(path, { stateDir })
  assert.deepEqual(registrations, [
    {
      routerId: 'old-session',
      sessionId: 'old-session',
      workspace: '/project',
      stateDir: managedStateDir(stateDir, 'old-session'),
    },
  ])
  const backup = readdirSync(join(stateDir, 'routers')).find((name) => name.endsWith('.bak'))!
  assert.equal(readFileSync(join(stateDir, 'routers', backup), 'utf8'), original)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).version, 2)
  assert.deepEqual(loadRegistry(path, { stateDir }), registrations)
})

test('legacy config imports once and never overrides an explicitly changed session', (t) => {
  const { stateDir, path } = fixture(t)
  const config = { stateDir, workspace: '/project', routerSessionId: 'legacy' }
  const initial = loadRegistry(path, config)
  assert.equal(initial[0]!.stateDir, stateDir)
  const switched = [{ ...initial[0]!, sessionId: 'new-session' }]
  saveRegistry(path, switched)
  assert.deepEqual(loadRegistry(path, config), switched)
})

test('duplicate IDs, sessions, directories and ambiguous legacy config leave the registry untouched', (t) => {
  const { stateDir, path } = fixture(t)
  const one = {
    routerId: 'a',
    sessionId: 'one',
    workspace: '/project',
    stateDir: join(stateDir, 'a'),
  }
  for (const second of [
    { ...one, sessionId: 'two', stateDir: join(stateDir, 'b') },
    { ...one, routerId: 'b', stateDir: join(stateDir, 'b') },
    { ...one, routerId: 'b', sessionId: 'two' },
  ]) {
    const original = JSON.stringify({ version: 2, routers: [one, second] })
    writeFileSync(path, original)
    assert.throws(
      () => loadRegistry(path, { stateDir }),
      /Duplicate|already bound|multiple Routers/,
    )
    assert.equal(readFileSync(path, 'utf8'), original)
  }
  const original = JSON.stringify({
    version: 1,
    routers: [{ id: 'legacy', workspace: '/project' }],
  })
  writeFileSync(path, original)
  assert.throws(
    () => loadRegistry(path, { stateDir, routerSessionId: 'legacy', workspace: '/project' }),
    /conflicts/,
  )
  assert.equal(readFileSync(path, 'utf8'), original)
  assert.equal(readdirSync(join(stateDir, 'routers')).length, 1)
})
