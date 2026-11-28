import { accessSync, constants, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join } from 'node:path'
import { patchInstalledCommandUi } from './dsh-command-ui-patch.ts'

const binary =
  process.argv[2] ??
  (process.env.PATH ?? '')
    .split(delimiter)
    .map((path) => join(path, 'dsh'))
    .find((path) => {
      try {
        accessSync(path, constants.X_OK)
        return true
      } catch {
        return false
      }
    })
if (!binary) throw new Error('DSH CLI was not found in PATH; pass its absolute path as an argument')
const require = createRequire(realpathSync(binary))
const result = patchInstalledCommandUi(
  dirname(require.resolve('@deepseek-ai/dsh-client-ui-chat/package.json')),
)
console.log(
  result.changed
    ? 'Applied the /superagent new-session UI fix. Reload the DSH browser page.'
    : 'The /superagent new-session UI fix is already installed.',
)
console.log(`Bundle: ${result.path}\nBackup: ${result.backup}`)
