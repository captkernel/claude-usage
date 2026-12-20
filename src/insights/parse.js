// Turns one Claude Code transcript (.jsonl) into a compact SessionModel — the raw
// material for learnings. Pure over the file's text; never throws on bad lines.
'use strict'
const fs = require('node:fs')
const readline = require('node:readline')
const path = require('node:path')
const { projectName } = require('../local')

const BIG_RESULT_CHARS = 25000 // ~6k tokens dumped into context in one tool call
const IDLE_GAP_MS = 60 * 60e3 // prompt cache here is the 1-hour kind
const LONG_CTX = 200000 // tokens of context per turn
const CH_PER_TOKEN = 4

/** Workspace project root (<any>\Claude\X) for a cwd, so rules land in X's CLAUDE.md. */
function projectRoot(cwd) {
  if (!cwd) return null
  const parts = String(cwd).split(/[\\/]+/)
  const i = parts.findIndex((p) => /^claude$/i.test(p))
  if (i >= 0 && i < parts.length - 1) return parts.slice(0, i + 2).join('\\')
  return cwd
}

function resultChars(content) {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let n = 0
  for (const c of content) if (c && c.type === 'text' && typeof c.text === 'string') n += c.text.length
  return n
}

/** Short human label for a tool call, for evidence lists. */
function describe(name, input) {
  input = input || {}
  if (input.file_path) return `${name} ${path.basename(input.file_path)}`
  if (input.command) {
    const cmd = String(input.command)
      .replace(/\s+/g, ' ')
      .replace(/(?:[A-Z]:[\\/]|\/c\/)Users[\\/][^\\/]+[\\/]AppData[\\/]Local[\\/]Temp[\\/][^\s'"]*/gi, '<temp>')
    return `${name}: ${cmd.slice(0, 70)}`
  }
  if (input.pattern) return `${name} "${String(input.pattern).slice(0, 60)}"`
  if (input.url) return `${name} ${String(input.url).slice(0, 80)}`
  if (input.description) return `${name}: ${String(input.description).slice(0, 80)}`
  return name
}

function newModel(file) {
  return {
    file,
    id: path.basename(file, '.jsonl'),
    isSubagent: /[\\/]subagents[\\/]/.test(file),
    project: null,
    root: null,
    title: null,
    start: null,
    end: null,
    turns: 0,
    totals: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
    models: {}, // model -> {turns, tokens, output}
    days: {}, // YYYY-MM-DD (local) -> tokens
    tools: {}, // tool name -> calls
    dupReads: [], // [{path, extra, chars}]
    bigResults: [], // [{label, chars}]
    retries: [], // [{label, fails, chars}]
    idleResumes: [], // [{gapMin, cacheWrite}]
    ctx: { peak: 0, turnsOver: 0, tokensOver: 0 },
    mechanical: { turns: 0, small: 0 }, // tool-only turns with small output (for model-choice)
    agents: [] // [{type, model}] Agent calls made by this session (model param if any)
  }
}

function dayKey(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

async function parseSession(file) {
  const m = newModel(file)
  const pending = new Map() // tool_use_id -> {name, input, label, key}
  const reads = new Map() // read key -> times read since last change
  const lastFail = { key: null, n: 0, chars: 0, label: '' }
  const seenMsg = new Set()
  let lastTs = null

  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line) continue
    let d
    try {
      d = JSON.parse(line)
    } catch {
      continue
    }
    if (d.type === 'ai-title' && d.aiTitle) {
      m.title = d.aiTitle
      continue
    }
    const msg = d.message
    if (!msg) continue
    if (d.cwd && !m.project) {
      m.project = projectName(d.cwd)
      m.root = projectRoot(d.cwd)
    }
    const ts = Date.parse(d.timestamp)

    if (d.type === 'assistant' && msg.usage && msg.model !== '<synthetic>') {
      const u = msg.usage
      const content = Array.isArray(msg.content) ? msg.content : []
      // tool_use blocks (collect even on repeated streaming lines)
      for (const c of content) {
        if (!c || c.type !== 'tool_use' || pending.has(c.id)) continue
        const input = c.input || {}
        const label = describe(c.name, input)
        const key = c.name === 'Read' ? `${input.file_path}|${input.offset || 0}|${input.limit || 0}` : null
        pending.set(c.id, { name: c.name, input, label, key })
        m.tools[c.name] = (m.tools[c.name] || 0) + 1
        if (c.name === 'Agent' || c.name === 'Task') m.agents.push({ type: input.subagent_type || 'general-purpose', model: input.model || null })
        if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(c.name) && input.file_path) {
          for (const k of [...reads.keys()]) if (k.startsWith(input.file_path + '|')) reads.delete(k)
        }
      }
      // usage: one per API message (streamed lines repeat it)
      const mk = `${msg.id}|${d.requestId || ''}`
      if (seenMsg.has(mk)) continue
      seenMsg.add(mk)
      const t = (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)
      m.turns++
      m.totals.input += u.input_tokens || 0
      m.totals.output += u.output_tokens || 0
      m.totals.cacheWrite += u.cache_creation_input_tokens || 0
      m.totals.cacheRead += u.cache_read_input_tokens || 0
      const mm = (m.models[msg.model] = m.models[msg.model] || { turns: 0, tokens: 0, output: 0 })
      mm.turns++
      mm.tokens += t
      mm.output += u.output_tokens || 0
      if (Number.isFinite(ts)) {
        m.days[dayKey(ts)] = (m.days[dayKey(ts)] || 0) + t
        if (m.start == null) m.start = ts
        m.end = ts
        if (lastTs != null && ts - lastTs > IDLE_GAP_MS && (u.cache_creation_input_tokens || 0) > 20000)
          m.idleResumes.push({ gapMin: Math.round((ts - lastTs) / 60e3), cacheWrite: u.cache_creation_input_tokens })
        lastTs = ts
      }
      const ctx = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)
      if (ctx > m.ctx.peak) m.ctx.peak = ctx
      if (ctx > LONG_CTX) {
        m.ctx.turnsOver++
        m.ctx.tokensOver += ctx - LONG_CTX
      }
      if (content.some((c) => c && c.type === 'tool_use')) {
        m.mechanical.turns++
        if ((u.output_tokens || 0) < 400) m.mechanical.small++
      }
      continue
    }

    if (d.type === 'user' && Array.isArray(msg.content)) {
      if (Number.isFinite(ts)) lastTs = lastTs == null ? ts : Math.max(lastTs, ts)
      for (const c of msg.content) {
        if (!c || c.type !== 'tool_result') continue
        const call = pending.get(c.tool_use_id)
        if (!call) continue
        const chars = resultChars(c.content)
        if (chars >= BIG_RESULT_CHARS && !m.isSubagent) m.bigResults.push({ label: call.label, chars })
        // redundant reads of an unchanged file region
        if (call.key && !c.is_error) {
          const n = (reads.get(call.key) || 0) + 1
          reads.set(call.key, n)
          if (n > 1) {
            const p = call.input.file_path
            const e = m.dupReads.find((x) => x.path === p)
            if (e) {
              e.extra++
              e.chars += chars
            } else m.dupReads.push({ path: p, extra: 1, chars })
          }
        }
        // retry loops: the same call failing again and again
        const fkey = `${call.name}|${JSON.stringify(call.input).slice(0, 300)}`
        if (c.is_error) {
          if (lastFail.key === call.name || lastFail.key === fkey) {
            lastFail.n++
            lastFail.chars += chars
          } else Object.assign(lastFail, { key: call.name, n: 1, chars, label: call.label })
          if (lastFail.n === 3) m.retries.push({ label: lastFail.label, fails: 3, chars: lastFail.chars })
          else if (lastFail.n > 3) {
            const r = m.retries[m.retries.length - 1]
            r.fails = lastFail.n
            r.chars = lastFail.chars
          }
        } else if (lastFail.key === call.name) lastFail.key = null
      }
    }
  }
  return m
}

/** Subagent metadata: <session>/subagents/agent-x.meta.json */
function readAgentMeta(file) {
  try {
    return JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8'))
  } catch {
    return null
  }
}

module.exports = { parseSession, readAgentMeta, projectRoot, dayKey, CH_PER_TOKEN, BIG_RESULT_CHARS, LONG_CTX }
