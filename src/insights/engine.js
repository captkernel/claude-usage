// Learnings engine: collect transcripts → parse (cached per file version) → detectors.
// Runs inside a worker thread (see worker.js) so a first big scan never freezes the UI.
// 100% local: zero tokens.
'use strict'
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { parseSession, readAgentMeta } = require('./parse')
const { DETECTORS, sessionTokens } = require('./detectors')

const CACHE_VERSION = 2

async function listTranscripts(root, since) {
  const out = []
  async function walk(dir, depth) {
    let ents
    try {
      ents = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of ents) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (depth < 3 && e.name !== 'tool-results' && e.name !== 'memory') await walk(p, depth + 1)
      } else if (e.name.endsWith('.jsonl')) {
        try {
          const st = await fsp.stat(p)
          if (st.mtimeMs >= since) out.push({ p, size: st.size, mtime: st.mtimeMs })
        } catch {
          /* vanished */
        }
      }
    }
  }
  await walk(root, 0)
  return out
}

function loadCache(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (c.v === CACHE_VERSION) return c
  } catch {
    /* fresh */
  }
  return { v: CACHE_VERSION, files: {} }
}

function workspaceOf(sessions) {
  const votes = {}
  for (const s of sessions) {
    if (!s.root) continue
    const ws = /\\claude$/i.test(s.root) ? s.root : path.dirname(s.root)
    votes[ws] = (votes[ws] || 0) + 1
  }
  return Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0] || require('node:os').homedir()
}

/**
 * @param o.projectsDir ~/.claude/projects
 * @param o.cachePath   userData/insights-cache.json
 * @param o.usage       current normalized limits (with pace) or []
 * @param o.samples     widget history samples [{t, v}]
 * @param o.windowDays  default 14
 * @param o.onProgress  (done, total) => void
 */
async function analyze(o) {
  const now = o.now || Date.now()
  const windowDays = o.windowDays || 14
  const since = now - windowDays * 86400e3
  const files = await listTranscripts(o.projectsDir, since)
  const cache = loadCache(o.cachePath)
  const keep = {}
  let done = 0
  for (const f of files) {
    const key = f.p
    const c = cache.files[key]
    if (c && c.size === f.size && c.mtime === f.mtime) keep[key] = c
    else {
      try {
        const model = await parseSession(f.p)
        keep[key] = { size: f.size, mtime: f.mtime, model, meta: model.isSubagent ? readAgentMeta(f.p) : null }
      } catch {
        /* unreadable — skip this time */
      }
    }
    done++
    if (o.onProgress && (done % 5 === 0 || done === files.length)) o.onProgress(done, files.length)
  }
  try {
    fs.writeFileSync(o.cachePath + '.tmp', JSON.stringify({ v: CACHE_VERSION, files: keep }))
    fs.renameSync(o.cachePath + '.tmp', o.cachePath)
  } catch {
    /* cache is an optimisation only */
  }

  const entries = Object.values(keep).filter((e) => e.model && e.model.turns > 0)
  const sessions = entries.filter((e) => !e.model.isSubagent).map((e) => e.model).sort((a, b) => (a.end || 0) - (b.end || 0))
  const subagents = entries.filter((e) => e.model.isSubagent).map((e) => ({ model: e.model, meta: e.meta }))
  const totalTokens = sessions.reduce((a, s) => a + sessionTokens(s), 0) + subagents.reduce((a, x) => a + sessionTokens(x.model), 0)
  const ctx = { sessions, subagents, totalTokens, workspace: workspaceOf(sessions), usage: o.usage || [], samples: o.samples || [], now, windowDays }

  const findings = []
  const pending = []
  for (const d of DETECTORS) {
    try {
      const r = d.detect(ctx) || {}
      for (const f of r.findings || []) findings.push({ ...f, detector: d.id, category: d.category, share: f.tokens && totalTokens ? (100 * f.tokens) / totalTokens : null })
      if (r.pending) pending.push(r.pending)
    } catch (e) {
      pending.push(`${d.name} — couldn't run (${e.message})`)
    }
  }
  // Things you can act on first (a rule Claude can follow > a habit for you > a plain
  // insight), then by size within each group.
  const kindRank = { rule: 0, habit: 1, info: 2 }
  findings.sort((a, b) => kindRank[a.suggestion.kind] - kindRank[b.suggestion.kind] || (b.tokens || 0) - (a.tokens || 0))
  return {
    ranAt: now,
    findings,
    pending,
    stats: { sessions: sessions.length, subagents: subagents.length, totalTokens, windowDays, files: files.length, workspace: ctx.workspace }
  }
}

module.exports = { analyze, listTranscripts }
