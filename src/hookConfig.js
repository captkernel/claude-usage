// Opt-in: add/remove ONE http hook in ~/.claude/settings.json so Claude Code tells
// the widget when a session is waiting on a permission prompt or a question.
// Only the Notification event (rare) — never PreToolUse/Stop — because http hooks
// are synchronous and we refuse to add latency to normal work. If the widget isn't
// running the POST fails fast and Claude Code treats it as a non-blocking error.
// Writes are atomic, keep a .bak, and refuse to touch an unreadable file.
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SETTINGS = path.join(os.homedir(), '.claude', 'settings.json')
const MATCHER = 'permission_prompt|idle_prompt|elicitation_dialog|agent_needs_input'

function read(file) {
  if (!fs.existsSync(file)) return {}
  const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '')
  return JSON.parse(raw) // throws on malformed → caller aborts, file untouched
}

function ours(group, url) {
  return group && Array.isArray(group.hooks) && group.hooks.some((h) => h && h.type === 'http' && h.url === url)
}

function isEnabled(url, file = SETTINGS) {
  try {
    const d = read(file)
    return !!(d.hooks && Array.isArray(d.hooks.Notification) && d.hooks.Notification.some((g) => ours(g, url)))
  } catch {
    return false
  }
}

/** Pure: return a new settings object with our hook added or removed. */
function apply(d, on, url) {
  const out = JSON.parse(JSON.stringify(d || {}))
  const hooks = (out.hooks = out.hooks || {})
  const list = (hooks.Notification || []).filter((g) => !ours(g, url))
  if (on) list.push({ matcher: MATCHER, hooks: [{ type: 'http', url, timeout: 2 }] })
  if (list.length) hooks.Notification = list
  else delete hooks.Notification
  if (!Object.keys(hooks).length) delete out.hooks
  return out
}

function set(on, url, file = SETTINGS) {
  const d = read(file)
  const next = apply(d, on, url)
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.claude-usage.bak')
  fs.writeFileSync(file + '.tmp', JSON.stringify(next, null, 2) + '\n')
  fs.renameSync(file + '.tmp', file)
}

module.exports = { isEnabled, set, apply, MATCHER }
