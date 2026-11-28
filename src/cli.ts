#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { Control, readManifest, manifestPath } from './codex/files.ts'

/** Uses private local credentials without printing them or putting them in process arguments. */
async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'state-dir': { type: 'string' },
      worker: { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  const action = positionals[0]
  if (values.help || !action) {
    console.log('dsh-superagent <status|open|pause|resume> --state-dir PATH [--worker WORKER_ID]')
    return
  }
  if (!['status', 'open', 'pause', 'resume'].includes(action) || !values['state-dir'])
    throw new Error('Specify an action and --state-dir')
  if (action !== 'status' && !values.worker) throw new Error('--worker is required')
  if (values.worker && !/^worker_[a-f0-9-]+$/.test(values.worker))
    throw new Error('Invalid Worker ID')
  const stateDir = resolve(values['state-dir'])
  const control = Control.parse(JSON.parse(readFileSync(join(stateDir, 'control.json'), 'utf8')))
  const response = await fetch(`${control.endpoint}/control`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${control.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: action === 'open' ? 'pause' : action, workerId: values.worker }),
    signal: AbortSignal.timeout(60_000),
  })
  const result: unknown = await response.json()
  if (!response.ok) throw new Error(`Control request failed: ${JSON.stringify(result)}`)
  if (action !== 'open') {
    console.log(JSON.stringify(result, null, 2))
    return
  }
  const status = z
    .object({
      workers: z.array(z.object({ id: z.string(), generation: z.number().int().positive() })),
    })
    .parse(result)
  const worker = status.workers.find((worker) => worker.id === values.worker)
  if (!worker) throw new Error('Worker not found')
  const manifest = readManifest(manifestPath(stateDir, worker.id, worker.generation))
  if (!manifest?.threadId) throw new Error('Worker session is not ready')
  console.error(
    'Automatic delivery is paused. Run dsh-superagent resume with the same arguments when you finish discussing.',
  )
  const child = spawn(
    manifest.binary,
    [
      'resume',
      '--remote',
      manifest.endpoint,
      '--remote-auth-token-env',
      'DSH_NATIVE_TOKEN',
      manifest.threadId,
    ],
    { env: { ...process.env, DSH_NATIVE_TOKEN: manifest.token }, stdio: 'inherit' },
  )
  process.exitCode = await new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => resolve(code ?? 1))
  })
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Command failed')
  process.exitCode = 1
})
