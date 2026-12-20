// Self-heal an expired Claude Code login WITHOUT touching its credentials file.
//
// Claude Code's OAuth access token lives ~8 h and is only renewed when Claude Code
// runs. After a night away the widget would go dark. We ask Claude Code itself to
// renew it, cheapest first:
//   1. `claude auth status`            — 0 tokens, ~0.4 s (may or may not refresh)
//   2. minimal `claude -p` on Haiku    — measured 655 tokens / $0.00013 on 2026-11-16:
//      custom 1-line system prompt, no tools, no MCP, no settings/plugins/hooks,
//      no session file, run from an empty temp dir (no CLAUDE.md).
// Success = credentials expiresAt moved into the future. Rate-limited hard.
'use strict'
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { readCredentials, CRED_PATH } = require('./usage')

const MIN_GAP_MS = 30 * 60e3 // never more than once per 30 min
const MAX_PER_DAY = 6

const MINIMAL_ARGS = [
  '-p', 'Reply with the single word: ok',
  '--model', 'haiku',
  '--tools', '',
  '--system-prompt', 'You reply with one word.',
  '--strict-mcp-config',
  '--setting-sources', '',
  '--no-session-persistence',
  '--disable-slash-commands',
  '--exclude-dynamic-system-prompt-sections',
  '--output-format', 'json'
]

function run(args, timeoutMs, cwd) {
  return new Promise((resolve) => {
    let out = ''
    let child
    try {
      // shell so Windows resolves npm's claude.cmd; args are our own constants, quoted.
      child = spawn(['claude', ...args.map(quote)].join(' '), { cwd, shell: true, windowsHide: true })
    } catch (e) {
      return resolve({ ok: false, out: String(e) })
    }
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ok: false, out: String(e) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, out })
    })
  })
}
function quote(a) {
  if (a === '') return '""'
  return /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a
}

function expiresAt(credPath) {
  try {
    return readCredentials(credPath).expiresAt || 0
  } catch {
    return 0
  }
}

class Healer {
  constructor({ log = () => {}, credPath = CRED_PATH, runImpl = run } = {}) {
    this.log = log
    this.credPath = credPath
    this.run = runImpl
    this.last = 0
    this.today = []
    this.busy = null
  }

  /** Is the stored token expired (or within 2 min of it)? */
  needed(now = Date.now()) {
    const e = expiresAt(this.credPath)
    return !e || e - now < 2 * 60e3
  }

  canTry(now = Date.now()) {
    this.today = this.today.filter((t) => now - t < 24 * 3600e3)
    return now - this.last >= MIN_GAP_MS && this.today.length < MAX_PER_DAY
  }

  /** @returns {Promise<{healed:boolean, step?:string, reason?:string}>} */
  heal(now = Date.now()) {
    if (this.busy) return this.busy
    if (!this.canTry(now)) return Promise.resolve({ healed: false, reason: 'rate-limited' })
    this.last = now
    this.busy = (async () => {
      const before = expiresAt(this.credPath)
      await this.run(['auth', 'status'], 15000)
      if (expiresAt(this.credPath) > Math.max(before, Date.now() + 60e3)) {
        this.log('heal: renewed via auth status (0 tokens)')
        return { healed: true, step: 'auth-status' }
      }
      this.today.push(Date.now())
      const dir = path.join(os.tmpdir(), 'claude-usage-heal')
      try {
        fs.mkdirSync(dir, { recursive: true })
      } catch {
        /* */
      }
      const r = await this.run(MINIMAL_ARGS, 90000, dir)
      const healed = expiresAt(this.credPath) > Math.max(before, Date.now() + 60e3)
      this.log(`heal: minimal haiku call ${r.ok ? 'ran' : 'failed'}; healed=${healed}`)
      return healed ? { healed, step: 'haiku' } : { healed, reason: r.ok ? 'not-renewed' : 'claude-cli-failed' }
    })().finally(() => {
      this.busy = null
    })
    return this.busy
  }
}

module.exports = { Healer, MINIMAL_ARGS, run }
