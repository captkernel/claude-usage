// "Ask Claude" — optional, user-clicked only. Sends ONE finding (title, summary,
// evidence) to Sonnet with no tools/MCP/settings/session file and asks for a short
// explanation plus a CLAUDE.md rule and/or a habit. The prompt goes in via stdin so
// no user data passes through shell quoting. Returns the real token cost.
'use strict'
const { spawn } = require('node:child_process')
const os = require('node:os')

const SYSTEM = 'You are a Claude Code efficiency coach. The user shows you one finding from their own Claude usage data. Reply with only a JSON object with three string keys: why (two to four plain sentences on what is happening and why it uses up their plan limits), rule (one imperative instruction Claude itself could follow, written for a CLAUDE.md file, or an empty string if only the human can fix it), habit (one concrete thing the user can do, or an empty string). Be specific to the evidence. No markdown.'

const ARGS = ['-p', '--model', 'sonnet', '--tools', '', '--system-prompt', SYSTEM, '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--disable-slash-commands', '--exclude-dynamic-system-prompt-sections', '--output-format', 'json']

function quote(a) {
  if (a === '') return '""'
  return /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a
}

function promptFor(f) {
  return [
    `Finding: ${f.title}`,
    `What we measured: ${f.summary}`,
    f.tokens ? `Estimated tokens involved (last 14 days): ${f.tokens}` : '',
    f.recurring ? `Seen in ${f.recurring.n} of the last ${f.recurring.of} sessions.` : '',
    'Evidence:',
    ...(f.evidence || []).slice(0, 8).map((e) => `- ${e}`),
    `Our current suggestion: ${(f.suggestion && f.suggestion.text) || ''}`
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 4000)
}

/** Pure: pull the JSON answer out of `claude -p --output-format json` output. */
function parseResult(out) {
  const d = JSON.parse(out.slice(out.indexOf('{')))
  const u = d.usage || {}
  const tokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0)
  const text = String(d.result || '')
  const m = text.match(/\{[\s\S]*\}/)
  let ans = { why: text.trim(), rule: '', habit: '' }
  if (m) {
    try {
      const j = JSON.parse(m[0])
      ans = { why: String(j.why || ''), rule: String(j.rule || ''), habit: String(j.habit || '') }
    } catch {
      /* keep raw text */
    }
  }
  return { ...ans, tokens, costUsd: d.total_cost_usd || null }
}

function explain(finding, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(['claude', ...ARGS.map(quote)].join(' '), { cwd: os.tmpdir(), shell: true, windowsHide: true })
    let out = ''
    let err = ''
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      try {
        resolve(parseResult(out))
      } catch {
        reject(new Error(code ? `claude exited ${code}: ${(err || out).slice(0, 200)}` : 'Could not read Claude’s answer'))
      }
    })
    child.stdin.end(promptFor(finding))
  })
}

module.exports = { explain, parseResult, promptFor }
