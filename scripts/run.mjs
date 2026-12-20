// Dev run: starts the app with the Electron installed in this repo's node_modules.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const exe = join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
if (!existsSync(exe)) {
  console.error('No electron.exe found. Run `npm install` in this folder first.')
  process.exit(1)
}
spawn(exe, [root, ...process.argv.slice(2)], { stdio: 'inherit', detached: true }).unref()
