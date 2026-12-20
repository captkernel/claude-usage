// Today's Claude Code activity on THIS laptop, from the session transcripts in
// ~/.claude/projects/**.jsonl. Those files are big (GBs/week), so this is
// incremental: per file we remember the byte offset already parsed and only read
// what was appended since. A full day's first scan happens once in the background.
'use strict'
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')

const PROJECTS = path.join(os.homedir(), '.claude', 'projects')

/**
 * "D:\Work\Claude\Demo\out" -> "Demo": if the path runs through a folder named "Claude"
 * (a workspace of projects), group sub-folders under that project; otherwise use the
 * last path segment.
 */
function projectName(cwd) {
  if (!cwd) return 'unknown'
  const parts = String(cwd).split(/[\\/]+/).filter(Boolean)
  const i = parts.findIndex((p) => /^claude$/i.test(p))
  if (i >= 0 && i < parts.length - 1) return parts[i + 1]
  return parts[parts.length - 1] || 'unknown'
}

function startOfLocalDay(d = new Date()) {
  const x = new Date(d)
  x.setHours(0, 0, 0, 0)
  return x.getTime()
}

/** Pure: one transcript line -> usage record or null. */
function parseLine(line) {
  if (!line || line.indexOf('"usage"') === -1) return null
  let d
  try {
    d = JSON.parse(line)
  } catch {
    return null
  }
  const m = d && d.message
  const u = m && m.usage
  if (!u || d.type !== 'assistant') return null
  const ts = Date.parse(d.timestamp)
  if (!Number.isFinite(ts)) return null
  if (m.model === '<synthetic>') return null
  return {
    key: `${m.id || ''}|${d.requestId || ''}`,
    ts,
    session: d.sessionId || null,
    project: projectName(d.cwd),
    model: m.model || 'unknown',
    input: u.input_tokens || 0,
    output: u.output_tokens || 0,
    cacheWrite: u.cache_creation_input_tokens || 0,
    cacheRead: u.cache_read_input_tokens || 0
  }
}

/** "claude-opus-5-5" -> "Opus 5.5" */
function prettyModel(id) {
  const m = /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(id || '')
  if (!m) return id || 'unknown'
  const fam = m[1].charAt(0).toUpperCase() + m[1].slice(1)
  return m[3] ? `${fam} ${m[2]}.${m[3]}` : `${fam} ${m[2]}`
}

class LocalActivity {
  constructor(root = PROJECTS) {
    this.root = root
    this.day = startOfLocalDay()
    this.offsets = new Map() // file -> { offset, rest }
    this.records = new Map() // dedupe key -> record (streamed lines repeat; last wins)
    this.busy = null
  }

  async listFiles(dir, since, out = []) {
    let ents
    try {
      ents = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return out
    }
    for (const e of ents) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) await this.listFiles(p, since, out)
      else if (e.name.endsWith('.jsonl')) {
        try {
          const st = await fsp.stat(p)
          if (st.mtimeMs >= since) out.push({ p, size: st.size })
        } catch {
          /* vanished */
        }
      }
    }
    return out
  }

  async readNew(file, size) {
    let st = this.offsets.get(file)
    if (!st || size < st.offset) st = { offset: 0, rest: '' } // new or truncated
    if (size === st.offset) return
    const fh = await fsp.open(file, 'r')
    try {
      const CHUNK = 4 * 1024 * 1024
      let pos = st.offset
      let rest = st.rest
      while (pos < size) {
        const len = Math.min(CHUNK, size - pos)
        const buf = Buffer.alloc(len)
        const { bytesRead } = await fh.read(buf, 0, len, pos)
        if (!bytesRead) break
        pos += bytesRead
        const text = rest + buf.toString('utf8', 0, bytesRead)
        const lines = text.split('\n')
        rest = lines.pop() // possibly incomplete last line
        for (const line of lines) {
          const r = parseLine(line)
          if (r && r.ts >= this.day) this.records.set(r.key, r)
        }
      }
      this.offsets.set(file, { offset: pos, rest })
    } finally {
      await fh.close()
    }
  }

  /** Event-driven path: one transcript changed — read only its new bytes. */
  async touch(file) {
    if (startOfLocalDay() !== this.day) return this.refresh()
    if (this.busy) await this.busy.catch(() => {})
    try {
      const st = await fsp.stat(file)
      if (st.mtimeMs >= this.day) await this.readNew(file, st.size)
    } catch {
      /* vanished / locked */
    }
    return this.summary()
  }

  /** Bring the index up to date. Concurrent callers share one scan. */
  refresh() {
    if (this.busy) return this.busy
    this.busy = (async () => {
      const today = startOfLocalDay()
      if (today !== this.day) {
        this.day = today
        this.offsets.clear()
        this.records.clear()
      }
      const files = await this.listFiles(this.root, this.day)
      for (const f of files) {
        try {
          await this.readNew(f.p, f.size)
        } catch {
          /* locked / mid-write: try next time */
        }
      }
      return this.summary()
    })().finally(() => {
      this.busy = null
    })
    return this.busy
  }

  summary(now = Date.now()) {
    const byModel = new Map()
    const byProject = new Map()
    const sessions = new Set()
    const mix = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }
    let messages = 0
    let output = 0
    let total = 0
    let last5h = 0
    const add = (map, name, t, out) => {
      const e = map.get(name) || { name, output: 0, total: 0, messages: 0 }
      e.output += out
      e.total += t
      e.messages++
      map.set(name, e)
    }
    for (const r of this.records.values()) {
      const t = r.input + r.output + r.cacheWrite + r.cacheRead
      messages++
      output += r.output
      total += t
      mix.input += r.input
      mix.output += r.output
      mix.cacheWrite += r.cacheWrite
      mix.cacheRead += r.cacheRead
      if (now - r.ts <= 5 * 3600e3) last5h += t
      if (r.session) sessions.add(r.session)
      add(byModel, prettyModel(r.model), t, r.output)
      add(byProject, r.project || 'unknown', t, r.output)
    }
    const withShare = (map) =>
      [...map.values()]
        .map((e) => ({ ...e, share: total ? (100 * e.total) / total : 0, replyShare: messages ? (100 * e.messages) / messages : 0 }))
        .sort((a, b) => b.total - a.total)
    return { messages, sessions: sessions.size, output, total, last5h, mix, models: withShare(byModel), projects: withShare(byProject) }
  }
}

module.exports = { LocalActivity, parseLine, prettyModel, startOfLocalDay, projectName }
