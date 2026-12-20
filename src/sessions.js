// Live Claude Code session activity, read from transcripts — zero tokens, no hooks
// required, and no extra latency inside Claude Code.
//
// We react to file-change events (fs.watch) and only read the LAST 64 KB of the
// changed transcript, walking back to the newest decisive record:
//   assistant with tool_use  -> 'tool'     (running a tool)
//   assistant end_turn       -> 'waiting'  (your turn)
//   assistant other / user   -> 'working'  (thinking / streaming)
// A subagent transcript (…/<session>/subagents/*.jsonl) marks its parent 'working'.
// An optional Notification hook can flag a session as 'needs-you' (permission prompt).
'use strict'
const fsp = require('node:fs/promises')
const { projectName } = require('./local')
const { contextOf, level: contextLevel } = require('./context')

const TAIL_BYTES = 64 * 1024
const WAITING_TTL = 30 * 60e3 // "your turn" stays visible this long
const WORKING_TTL = 15 * 60e3 // no file change this long while "working" = probably dead

/** Pure: decide state from a chunk of transcript lines (oldest→newest). */
function stateFromLines(lines) {
  let title = null
  let cwd = null
  let state = null
  let tool = null
  let ts = null
  let context = null // tokens in the conversation, from the newest reply's usage
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line) continue
    if (!title && line.includes('"ai-title"')) {
      try {
        title = JSON.parse(line).aiTitle || null
      } catch {
        /* partial */
      }
      continue
    }
    if (state) {
      if (title && cwd && context != null) break
      if ((!cwd || context == null) && (line.includes('"type":"user"') || line.includes('"type":"assistant"'))) {
        try {
          const d = JSON.parse(line)
          cwd = cwd || d.cwd || null
          if (context == null && d.type === 'assistant' && !d.isSidechain) context = contextOf(d)
        } catch {
          /* */
        }
      }
      continue
    }
    if (!line.includes('"type":"assistant"') && !line.includes('"type":"user"')) continue
    let d
    try {
      d = JSON.parse(line)
    } catch {
      continue
    }
    if (d.isSidechain) continue
    const m = d.message || {}
    const content = Array.isArray(m.content) ? m.content : []
    cwd = d.cwd || cwd
    ts = Date.parse(d.timestamp) || null
    if (d.type === 'assistant') {
      context = contextOf(d)
      const tu =content.filter((c) => c && c.type === 'tool_use').pop()
      if (tu) {
        state = 'tool'
        tool = tu.name || null
      } else if (m.stop_reason === 'end_turn') state = 'waiting'
      else state = 'working'
    } else {
      const text = typeof m.content === 'string' ? m.content : (content.find((c) => c && c.type === 'text') || {}).text || ''
      if (/^\[Request interrupted/.test(text)) state = 'waiting'
      else state = 'working'
    }
  }
  return { state, tool, title, cwd, ts, context }
}

class SessionTracker {
  constructor() {
    this.sessions = new Map() // id -> {id, title, project, state, tool, changedAt, needsYouAt}
    this.onChange = null
  }

  async update(file, mtimeMs = Date.now()) {
    const norm = file.replace(/\\/g, '/')
    const sub = /\/([0-9a-f-]{36})\/subagents\/[^/]+\.jsonl$/i.exec(norm)
    if (sub) {
      const s = this.sessions.get(sub[1])
      if (s) {
        s.changedAt = mtimeMs
        if (s.state === 'waiting' || s.state === 'tool' || s.state === 'needs-you') {
          s.state = 'tool'
          s.tool = s.tool || 'Agent'
        }
        this.emit()
      }
      return
    }
    const m = /\/([0-9a-f-]{36})\.jsonl$/i.exec(norm)
    if (!m) return
    const id = m[1]
    let text
    try {
      const fh = await fsp.open(file, 'r')
      try {
        const { size } = await fh.stat()
        const start = Math.max(0, size - TAIL_BYTES)
        const buf = Buffer.alloc(size - start)
        await fh.read(buf, 0, buf.length, start)
        text = buf.toString('utf8')
      } finally {
        await fh.close()
      }
    } catch {
      return
    }
    const lines = text.split('\n')
    if (text.length >= TAIL_BYTES) lines.shift() // first line is probably cut
    const r = stateFromLines(lines)
    if (!r.state) return
    const prev = this.sessions.get(id) || { id }
    const s = {
      ...prev,
      title: r.title || prev.title || null,
      project: r.cwd ? projectName(r.cwd) : prev.project || '?',
      state: r.state,
      tool: r.tool,
      context: r.context != null ? r.context : prev.context || null,
      changedAt: mtimeMs
    }
    // A hook said "needs you"; it stays until the transcript moves on.
    if (prev.needsYouAt && mtimeMs - prev.needsYouAt < 1500) s.state = 'needs-you'
    else delete s.needsYouAt
    this.sessions.set(id, s)
    this.emit()
  }

  /** From the optional Notification hook. */
  flag(sessionId, kind, message) {
    const s = this.sessions.get(sessionId)
    if (!s) return
    if (kind === 'permission_prompt' || kind === 'elicitation_dialog' || kind === 'agent_needs_input') {
      s.state = 'needs-you'
      s.needsYouAt = Date.now()
      s.message = message || null
    } else if (kind === 'idle_prompt') s.state = 'waiting'
    this.emit()
  }

  list(now = Date.now()) {
    const out = []
    for (const [id, s] of this.sessions) {
      const age = now - s.changedAt
      const ttl = s.state === 'waiting' || s.state === 'needs-you' ? WAITING_TTL : WORKING_TTL
      if (age > ttl) {
        this.sessions.delete(id)
        continue
      }
      out.push({ ...s, age, contextLevel: contextLevel(s.context) })
    }
    const rank = { 'needs-you': 0, tool: 1, working: 1, waiting: 2 }
    return out.sort((a, b) => rank[a.state] - rank[b.state] || b.changedAt - a.changedAt)
  }

  emit() {
    clearTimeout(this.t)
    this.t = setTimeout(() => this.onChange && this.onChange(this.list()), 150)
  }
}

module.exports = { SessionTracker, stateFromLines }
