import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readCodexCredential } from '../packages/superagent/src/dsh/codex-credentials.ts'

test('Codex credential reuse is pinned to the active provider and HTTPS destination', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-credential-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'config.toml'),
    url = 'https://company.example/v1'
  const source = `model_provider = "genius"\n[model_providers.genius]\nbase_url = "${url}"\nwire_api = "responses"\nexperimental_bearer_token = "fixture-secret"\n`
  await writeFile(file, source)
  assert.equal(await readCodexCredential(file, 'genius', `${url}/`), 'fixture-secret')
  await assert.rejects(readCodexCredential(file, 'other', url), /provider changed/)
  await assert.rejects(readCodexCredential(file, 'genius', 'https://another.example/v1'), /differs/)
  await writeFile(file, source.replace('https:', 'http:'))
  await assert.rejects(
    readCodexCredential(file, 'genius', url.replace('https:', 'http:')),
    /differs/,
  )
  await writeFile(file, source.replace('wire_api = "responses"', 'wire_api = "chat"'))
  await assert.rejects(readCodexCredential(file, 'genius', url), /Responses endpoint/)
  await writeFile(
    file,
    source.replace('experimental_bearer_token = "fixture-secret"', 'env_key = "FIXTURE_TOKEN"'),
  )
  assert.equal(
    await readCodexCredential(file, 'genius', url, { FIXTURE_TOKEN: 'environment-secret' }),
    'environment-secret',
  )
  await assert.rejects(readCodexCredential(file, 'genius', url, {}), /missing/)
  await writeFile(file, 'experimental_bearer_token = "secret-in-malformed-toml')
  await assert.rejects(
    readCodexCredential(file, 'genius', url),
    (error) =>
      error instanceof Error &&
      !String(error).includes('secret-in-malformed-toml') &&
      error.cause === undefined,
  )
})
