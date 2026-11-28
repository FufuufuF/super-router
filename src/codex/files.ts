import {
  mkdirSync,
  openSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  readFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

/** Private manifests are fsynced before publishing their replacement. */
export function savePrivate(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temp, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(value))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temp, path)
  const directory = openSync(dirname(path), 'r')
  try {
    fsyncSync(directory)
  } finally {
    closeSync(directory)
  }
}
export const Manifest = z.object({
  workerId: z.string(),
  generation: z.number().int(),
  configHash: z.string(),
  endpoint: z.string().url(),
  token: z.string(),
  pid: z.number().int().optional(),
  threadId: z.string().optional(),
  creating: z.boolean().default(false),
  registered: z.boolean().default(false),
  codexVersion: z.string(),
  binary: z.string(),
  model: z.string().optional(),
})
export type Manifest = z.infer<typeof Manifest>
export function readManifest(path: string): Manifest | undefined {
  try {
    return Manifest.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}
export const Control = z.object({ endpoint: z.string().url(), token: z.string() })

/** Generation one keeps its legacy location; staged successors never overwrite it. */
export function manifestPath(stateDir: string, workerId: string, generation: number): string {
  return generation === 1
    ? join(stateDir, 'workers', workerId, 'manifest.json')
    : join(stateDir, 'workers', workerId, 'generations', String(generation), 'manifest.json')
}
