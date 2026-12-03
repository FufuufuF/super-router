import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, chmodSync, constants, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { savePrivate } from '../codex/files.ts'

const Registration = z
  .object({
    routerId: z.string().min(1),
    sessionId: z.string().min(1),
    workspace: z.string().refine(isAbsolute),
    stateDir: z.string().refine(isAbsolute),
  })
  .strict()
export type RouterRegistration = z.infer<typeof Registration>
const Registry = z.object({ version: z.literal(2), routers: z.array(Registration) }).strict()
const Legacy = z
  .object({
    version: z.literal(1),
    routers: z.array(
      z
        .object({
          id: z.string().min(1),
          workspace: z.string().refine(isAbsolute),
        })
        .strict(),
    ),
  })
  .strict()

export function managedStateDir(stateDir: string, id: string): string {
  return join(stateDir, 'routers', createHash('sha256').update(id).digest('hex'))
}

export function loadRegistry(
  path: string,
  config: {
    stateDir: string
    workspace?: string
    routerSessionId?: string
  },
): RouterRegistration[] {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  const legacy =
    raw !== undefined &&
    typeof raw === 'object' &&
    raw !== null &&
    'version' in raw &&
    raw.version === 1
  const bindings =
    raw === undefined
      ? []
      : legacy
        ? Legacy.parse(raw).routers.map(({ id, workspace }) => ({
            routerId: id,
            sessionId: id,
            workspace,
            stateDir: managedStateDir(config.stateDir, id),
          }))
        : Registry.parse(raw).routers
  let imported = false
  if (config.routerSessionId && config.workspace) {
    const existing = bindings.find((b) => b.routerId === config.routerSessionId)
    if (existing) {
      if (
        resolve(existing.stateDir) !== resolve(config.stateDir) ||
        existing.workspace !== config.workspace
      )
        throw new Error(
          'Configured Router conflicts with its saved state directory or workspace; omit legacy configuration',
        )
    } else {
      bindings.push({
        routerId: config.routerSessionId,
        sessionId: config.routerSessionId,
        workspace: config.workspace,
        stateDir: config.stateDir,
      })
      imported = true
    }
  }
  validateRegistrations(bindings)
  if (legacy) {
    const backup = `${path}.v1.${randomUUID()}.bak`
    copyFileSync(path, backup, constants.COPYFILE_EXCL)
    chmodSync(backup, 0o600)
  }
  if (legacy || imported) saveRegistry(path, bindings)
  return bindings
}

export function saveRegistry(path: string, bindings: RouterRegistration[]): void {
  validateRegistrations(bindings)
  const value = { version: 2 as const, routers: bindings }
  try {
    savePrivate(path, value)
  } catch (error) {
    // rename may have committed before directory fsync failed. Follow durable contents.
    try {
      const saved = Registry.parse(JSON.parse(readFileSync(path, 'utf8')))
      if (JSON.stringify(saved) === JSON.stringify(value)) return
    } catch {
      /* Preserve the original publish error. */
    }
    throw error
  }
}

function validateRegistrations(bindings: RouterRegistration[]): void {
  const ids = new Set<string>(),
    sessions = new Set<string>(),
    directories = new Set<string>()
  for (const binding of bindings) {
    Registration.parse(binding)
    if (ids.has(binding.routerId))
      throw new Error(`Duplicate Router in registry: ${binding.routerId}`)
    if (sessions.has(binding.sessionId))
      throw new Error(`Session already bound: ${binding.sessionId}`)
    const directory = resolve(binding.stateDir)
    if (directories.has(directory))
      throw new Error(`State directory belongs to multiple Routers: ${directory}`)
    ids.add(binding.routerId)
    sessions.add(binding.sessionId)
    directories.add(directory)
  }
}
