import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { patchCommandUiSource, patchInstalledCommandUi } from '../scripts/dsh-command-ui-patch.ts'

const source = `({target: "chat", isActive: (snapshot) => snapshot.order.some((key) => snapshot.nodes.get(key)?.kind !== "command")})`

test('superagent command-only sessions leave the welcome page for pending, success and error receipts', () => {
  const patched = patchCommandUiSource(source)
  const { isActive } = runInNewContext(patched) as { isActive: (snapshot: unknown) => boolean }
  const snapshot = (...nodes: unknown[]) => ({
    order: nodes.map((_, index) => index),
    nodes: new Map(nodes.map((node, index) => [index, node])),
  })
  assert.equal(isActive(snapshot()), false)
  assert.equal(isActive(snapshot({ kind: 'command', data: { name: 'model' } })), false)
  for (const outcome of [null, { kind: 'success' }, { kind: 'error' }]) {
    assert.equal(
      isActive(snapshot({ kind: 'command', data: { name: 'superagent', outcome } })),
      true,
    )
  }
  assert.equal(isActive(snapshot({ kind: 'user' })), true)
  assert.equal(isActive(snapshot(undefined)), false)
  assert.equal(patchCommandUiSource(patched), patched)
  assert.throws(() => patchCommandUiSource('different upstream bundle'), /no files changed/)
})

test('installed UI patch preserves the original bundle and refuses unsupported versions', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ui-compat-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'lib'))
  const manifest = { name: '@deepseek-ai/dsh-client-ui-chat', version: '0.2.1-alpha.2' }
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(root, 'lib/client.js'), source)
  const result = patchInstalledCommandUi(root)
  assert.equal(result.changed, true)
  assert.equal(readFileSync(result.backup, 'utf8'), source)
  assert.equal(patchInstalledCommandUi(root).changed, false)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ ...manifest, version: '0.2.2' }))
  const before = readFileSync(result.path, 'utf8')
  assert.throws(() => patchInstalledCommandUi(root), /supports only/)
  assert.equal(readFileSync(result.path, 'utf8'), before)
})
