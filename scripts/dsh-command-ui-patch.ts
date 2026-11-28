import { copyFileSync, constants, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const original =
  'isActive: (snapshot) => snapshot.order.some((key) => snapshot.nodes.get(key)?.kind !== "command")'
const replacement =
  'isActive: (snapshot) => snapshot.order.some((key) => { const node = snapshot.nodes.get(key); return node !== undefined && (node.kind !== "command" || node.data?.name === "superagent"); }) /* dsh-superagent: command-only session feedback */'

/** Version-pinned compatibility fix: keep other commands' blank-session behavior intact. */
export function patchCommandUiSource(source: string): string {
  if (source.includes(replacement) && !source.includes(original)) return source
  if (source.split(original).length !== 2)
    throw new Error('DSH UI bundle differs from the verified 0.2.1-alpha.2 build; no files changed')
  return source.replace(original, replacement)
}

/** Back up the installed bundle once, then atomically publish the narrowly scoped fix. */
export function patchInstalledCommandUi(packageDir: string): {
  changed: boolean
  path: string
  backup: string
} {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
    name: string
    version: string
  }
  if (manifest.name !== '@deepseek-ai/dsh-client-ui-chat' || manifest.version !== '0.2.1-alpha.2') {
    throw new Error(
      'This compatibility patch supports only @deepseek-ai/dsh-client-ui-chat 0.2.1-alpha.2',
    )
  }
  const path = join(packageDir, 'lib/client.js'),
    backup = `${path}.dsh-superagent-original`
  const source = readFileSync(path, 'utf8'),
    patched = patchCommandUiSource(source)
  if (patched === source) return { changed: false, path, backup }
  // Refuse to overwrite a prior backup if someone has since changed this installation.
  try {
    copyFileSync(path, backup, constants.COPYFILE_EXCL)
  } catch (error) {
    if (
      !(error instanceof Error && 'code' in error && error.code === 'EEXIST') ||
      readFileSync(backup, 'utf8') !== source
    )
      throw error
  }
  const temporary = `${path}.dsh-superagent-${process.pid}.tmp`
  writeFileSync(temporary, patched, { mode: statSync(path).mode, flag: 'wx' })
  renameSync(temporary, path)
  return { changed: true, path, backup }
}
