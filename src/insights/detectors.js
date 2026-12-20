// Learning detectors. Each is independent: detect(ctx) -> { findings: [], pending?: string }.
// Add new kinds of learnings by appending to DETECTORS — the engine, UI and apply
// flow pick them up automatically. Detectors only ever SUGGEST; nothing applies itself.
//
// ctx = { sessions (main SessionModels, newest last), subagents ([{model, meta}]),
//         totalTokens, workspace (C:\Claude), usage (normalized limits w/ pace),
//         samples (widget history), now, windowDays }
'use strict'
const path = require('node:path')
const { CH_PER_TOKEN, LONG_CTX } = require('./parse')

const sum = (arr, f) => arr.reduce((a, x) => a + f(x), 0)
const tok = (chars) => Math.round(chars / CH_PER_TOKEN)
function fmt(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B'
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M'
  if (n >= 1e3) return Math.round(n / 1e3) + 'k'
  return String(Math.round(n))
}
const sessionTokens = (s) => s.totals.input + s.totals.output + s.totals.cacheWrite + s.totals.cacheRead
const label = (s) => `${s.title || '(untitled)'} — ${s.project || '?'}`
const md = (ws) => path.join(ws, 'CLAUDE.md')

/** How many of the most recent N sessions show this pattern. */
function recurring(sessions, hit, n = 10) {
  const recent = sessions.slice(-n)
  return { n: recent.filter(hit).length, of: recent.length }
}

function ruleActions(ctx, line, projectRoot) {
  const acts = [{ kind: 'claude-md-line', label: 'Add to workspace CLAUDE.md (all projects)', file: md(ctx.workspace), line }]
  if (projectRoot && projectRoot.toLowerCase() !== ctx.workspace.toLowerCase())
    acts.push({ kind: 'claude-md-line', label: `Add to ${path.basename(projectRoot)} CLAUDE.md only`, file: md(projectRoot), line })
  acts.push({ kind: 'copy', label: 'Copy text', text: line })
  return acts
}
function topProject(items) {
  const by = {}
  for (const it of items) if (it.root) by[it.root] = (by[it.root] || 0) + (it.w || 1)
  return Object.entries(by).sort((a, b) => b[1] - a[1])[0]?.[0] || null
}

// ───────────────────────── token waste ─────────────────────────
const dupRead = {
  id: 'dup-read', category: 'waste', name: 'Re-reading unchanged files',
  detect(ctx) {
    const hits = ctx.sessions.filter((s) => s.dupReads.length)
    const chars = sum(hits, (s) => sum(s.dupReads, (r) => r.chars))
    const extra = sum(hits, (s) => sum(s.dupReads, (r) => r.extra))
    if (tok(chars) < 30000 || extra < 5) return { findings: [] }
    const files = {}
    for (const s of hits) for (const r of s.dupReads) files[path.basename(r.path)] = (files[path.basename(r.path)] || 0) + r.extra
    const line = "Don't re-read a file you've already read in this session unless it has changed since — reuse what you have. For large files, read only the lines you need (offset/limit)."
    return {
      findings: [{
        id: 'dup-read',
        title: `Claude re-read the same unchanged files ${extra} times`,
        summary: `Across ${hits.length} sessions, files were read again even though they hadn't changed. Each re-read adds the whole file to the conversation again.`,
        tokens: tok(chars),
        recurring: recurring(ctx.sessions, (s) => s.dupReads.length > 0),
        confidence: 'high',
        evidence: Object.entries(files).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([f, n]) => `${f} — re-read ${n}×`),
        suggestion: { kind: 'rule', text: line },
        actions: ruleActions(ctx, line, topProject(hits.map((s) => ({ root: s.root, w: s.dupReads.length }))))
      }]
    }
  }
}

const bigResults = {
  id: 'big-output', category: 'waste', name: 'Huge tool outputs in the conversation',
  detect(ctx) {
    const hits = ctx.sessions.filter((s) => s.bigResults.length)
    const all = hits.flatMap((s) => s.bigResults.map((r) => ({ ...r, s })))
    const chars = sum(all, (r) => r.chars)
    if (all.length < 4 || tok(chars) < 60000) return { findings: [] }
    const line = 'Keep large outputs out of the main conversation: cap searches and listings (head_limit, narrower patterns, offset/limit), and hand broad searches or long logs to a subagent that returns only a summary.'
    return {
      findings: [{
        id: 'big-output',
        title: `${all.length} tool calls each dumped 6k+ tokens into the conversation`,
        summary: 'Big search results, file dumps and logs stay in the conversation and are re-read on every later reply, so their cost keeps growing for the rest of the session.',
        tokens: tok(chars),
        recurring: recurring(ctx.sessions, (s) => s.bigResults.length > 0),
        confidence: 'medium',
        evidence: all.sort((a, b) => b.chars - a.chars).slice(0, 6).map((r) => `${r.label} — ~${fmt(tok(r.chars))} tokens (${r.s.project})`),
        suggestion: { kind: 'rule', text: line },
        actions: ruleActions(ctx, line, topProject(all.map((r) => ({ root: r.s.root, w: r.chars }))))
      }]
    }
  }
}

const retryLoops = {
  id: 'retry-loop', category: 'waste', name: 'Retrying failing commands',
  detect(ctx) {
    const hits = ctx.sessions.filter((s) => s.retries.length)
    const all = hits.flatMap((s) => s.retries.map((r) => ({ ...r, s })))
    if (all.length < 2) return { findings: [] }
    const line = 'If the same command or tool call fails twice, stop and work out why before trying again — read the error, check the assumption, then change approach. Never retry blind variations.'
    return {
      findings: [{
        id: 'retry-loop',
        title: `Claude got stuck retrying a failing step ${all.length} times`,
        summary: `In ${hits.length} sessions the same kind of call failed 3+ times in a row. Each failed attempt costs a full round-trip with the whole conversation.`,
        tokens: tok(sum(all, (r) => r.chars)) + sum(all, (r) => r.fails) * 2000,
        recurring: recurring(ctx.sessions, (s) => s.retries.length > 0),
        confidence: 'medium',
        evidence: all.slice(-6).map((r) => `${r.label} — failed ${r.fails}× (${r.s.project})`),
        suggestion: { kind: 'rule', text: line },
        actions: ruleActions(ctx, line, topProject(all.map((r) => ({ root: r.s.root }))))
      }]
    }
  }
}

const idleResume = {
  id: 'idle-resume', category: 'waste', name: 'Resuming big sessions after a break',
  detect(ctx) {
    const all = ctx.sessions.flatMap((s) => s.idleResumes.map((r) => ({ ...r, s })))
    const cw = sum(all, (r) => r.cacheWrite)
    if (all.length < 3 || cw < 500000) return { findings: [] }
    const text = 'After an hour away, a session\u2019s cached context expires and the whole conversation is re-sent at full price on your next message. For a new task, start a fresh session (or /compact first) instead of continuing a long one.'
    return {
      findings: [{
        id: 'idle-resume',
        title: `Coming back to long sessions after a break re-sent ${fmt(cw)} tokens`,
        summary: `${all.length} times you returned to a session after 1h+ and its whole history had to be cached again.`,
        tokens: cw,
        recurring: recurring(ctx.sessions, (s) => s.idleResumes.length > 0),
        confidence: 'high',
        evidence: all.sort((a, b) => b.cacheWrite - a.cacheWrite).slice(0, 5).map((r) => `${label(r.s)} — after ${Math.round(r.gapMin / 6) / 10}h, re-sent ${fmt(r.cacheWrite)}`),
        suggestion: { kind: 'habit', text },
        actions: [{ kind: 'copy', label: 'Copy tip', text }]
      }]
    }
  }
}

const longContext = {
  id: 'long-context', category: 'waste', name: 'Very long sessions',
  detect(ctx) {
    const hits = ctx.sessions.filter((s) => s.ctx.turnsOver >= 10)
    if (hits.length < 2) return { findings: [] }
    const over = sum(hits, (s) => s.ctx.tokensOver)
    const line = 'When a task is finished and the conversation is long (past ~150k tokens), suggest starting a fresh session for the next task instead of carrying the whole history forward.'
    return {
      findings: [{
        id: 'long-context',
        title: `${hits.length} sessions ran past ${fmt(LONG_CTX)} tokens of context`,
        summary: `Every reply re-reads the whole conversation. Beyond ${fmt(LONG_CTX)}, that alone added about ${fmt(over)} tokens — mostly cheap cache reads, but they still count toward your limits.`,
        tokens: over,
        recurring: recurring(ctx.sessions, (s) => s.ctx.turnsOver >= 10),
        confidence: 'high',
        evidence: hits.sort((a, b) => b.ctx.tokensOver - a.ctx.tokensOver).slice(0, 5).map((s) => `${label(s)} — peaked at ${fmt(s.ctx.peak)}, ${s.ctx.turnsOver} replies over the line`),
        suggestion: { kind: 'rule', text: line },
        actions: ruleActions(ctx, line, null)
      }]
    }
  }
}

// ───────────────────────── model choice ─────────────────────────
const LIGHT_AGENTS = /^(Explore|web-fetch|claude-code-guide|statusline-setup)$/i
const heavy = (m) => /opus|fable/i.test(m || '')
const subagentModel = {
  id: 'subagent-model', category: 'model', name: 'Heavy models for simple subagents',
  detect(ctx) {
    const hits = ctx.subagents.filter((a) => a.meta && LIGHT_AGENTS.test(a.meta.agentType || '') && heavy(Object.keys(a.model.models)[0]))
    const tokens = sum(hits, (a) => sessionTokens(a.model))
    if (hits.length < 3 || tokens < 300000) return { findings: [] }
    const by = {}
    for (const a of hits) by[a.meta.agentType] = (by[a.meta.agentType] || 0) + sessionTokens(a.model)
    const line = 'When spawning subagents for searching, reading or fetching (Explore, web-fetch, general searches), pass model: "haiku" or "sonnet". Keep Opus/Fable subagents for work that needs deep reasoning.'
    return {
      findings: [{
        id: 'subagent-model',
        title: `${hits.length} search/fetch subagents ran on Opus or Fable`,
        summary: `Subagents that mostly search, read or fetch pages used ${fmt(tokens)} tokens on top-tier models. Haiku or Sonnet usually does this as well for a fraction of your limits.`,
        tokens,
        recurring: null,
        confidence: 'medium',
        evidence: Object.entries(by).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} subagents — ${fmt(n)} tokens`),
        suggestion: { kind: 'rule', text: line },
        actions: ruleActions(ctx, line, null)
      }]
    }
  }
}

const subagentShare = {
  id: 'subagent-share', category: 'model', name: 'How much subagents use',
  detect(ctx) {
    const total = ctx.totalTokens || 1
    const all = ctx.subagents
    const t = sum(all, (a) => sessionTokens(a.model))
    if (t / total < 0.15) return { findings: [] }
    const byModel = {}
    for (const a of all) for (const [m, v] of Object.entries(a.model.models)) byModel[m] = (byModel[m] || 0) + v.tokens
    const heavyShare = sum(Object.entries(byModel).filter(([m]) => heavy(m)), ([, v]) => v) / (t || 1)
    if (heavyShare < 0.6) return { findings: [] }
    const byType = {}
    for (const a of all) {
      const k = (a.meta && a.meta.agentType) || 'unknown'
      byType[k] = (byType[k] || 0) + sessionTokens(a.model)
    }
    const line = 'Choose a model for every subagent you spawn: haiku for searching, reading and fetching; sonnet for routine implementation; opus only when the task needs deep reasoning. Say which one you picked.'
    return {
      findings: [{
        id: 'subagent-share',
        title: `Subagents used ${Math.round((100 * t) / total)}% of your tokens, ${Math.round(heavyShare * 100)}% of it on Opus/Fable`,
        summary: `${all.length} subagents ran in the last ${ctx.windowDays} days. They inherit the main model unless told otherwise, so routine helper work runs on the most expensive tier.`,
        tokens: t,
        recurring: null,
        confidence: 'medium',
        evidence: Object.entries(byType).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} — ${fmt(v)}`),
        suggestion: { kind: 'rule', text: line },
        actions: ruleActions(ctx, line, null)
      }]
    }
  }
}

const modelMix = {
  id: 'model-mix', category: 'model', name: 'Where each model went',
  detect(ctx) {
    const by = {}
    for (const s of ctx.sessions.concat(ctx.subagents.map((a) => a.model)))
      for (const [m, v] of Object.entries(s.models)) by[m] = (by[m] || 0) + v.tokens
    const rows = Object.entries(by).sort((a, b) => b[1] - a[1])
    const fable = rows.filter(([m]) => /fable/i.test(m))
    const fableLimit = (ctx.usage || []).find((l) => /fable/i.test(l.title || ''))
    if (!fable.length || !fableLimit || fableLimit.percent < 90) return { findings: [] }
    // Which projects spent the scarce Fable budget?
    const proj = {}
    for (const s of ctx.sessions) for (const [m, v] of Object.entries(s.models)) if (/fable/i.test(m)) proj[s.project] = (proj[s.project] || 0) + v.tokens
    const ft = sum(fable, ([, n]) => n)
    const top = Object.entries(proj).sort((a, b) => b[1] - a[1])
    const text = `Fable has a separate, small weekly allowance. Start Fable sessions only for work that needs it (${top[0] ? `this week ${top[0][0]} used ${Math.round((100 * top[0][1]) / ft)}% of it` : 'hard reasoning, design'}), and run routine sessions on Opus with /model.`
    return {
      findings: [{
        id: 'fable-budget',
        title: `Fable is at ${fableLimit.percent}% — here's what used it`,
        summary: `Fable used ${fmt(ft)} tokens in the last ${ctx.windowDays} days. When it runs out you wait for the weekly reset.`,
        tokens: ft,
        recurring: null,
        confidence: 'high',
        evidence: top.slice(0, 6).map(([p, n]) => `${p} — ${fmt(n)} (${Math.round((100 * n) / ft)}% of Fable)`),
        suggestion: { kind: 'habit', text },
        actions: [{ kind: 'copy', label: 'Copy tip', text }]
      }]
    }
  }
}

// ───────────────────────── plan-limit habits ─────────────────────────
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const busiestDays = {
  id: 'busy-days', category: 'limits', name: 'Your busiest days vs your weekly reset',
  detect(ctx) {
    const days = {}
    for (const s of ctx.sessions.concat(ctx.subagents.map((a) => a.model))) for (const [d, n] of Object.entries(s.days)) days[d] = (days[d] || 0) + n
    const keys = Object.keys(days)
    if (keys.length < 7) return { findings: [], pending: `Busiest days — needs 7 days of activity (have ${keys.length})` }
    const wd = Array(7).fill(0)
    const cnt = Array(7).fill(0)
    for (const k of keys) {
      const i = new Date(k + 'T12:00:00').getDay()
      wd[i] += days[k]
      cnt[i]++
    }
    const avg = wd.map((t, i) => (cnt[i] ? t / cnt[i] : 0))
    const mean = sum(avg, (x) => x) / avg.filter((x) => x > 0).length
    const top = avg.map((v, i) => [i, v]).sort((a, b) => b[1] - a[1])[0]
    if (!mean || top[1] < 1.5 * mean) return { findings: [] }
    const weekly = (ctx.usage || []).find((l) => l.kind === 'weekly_all')
    const resetDay = weekly && weekly.resetsAt ? new Date(weekly.resetsAt).getDay() : null
    const daysIntoWeek = resetDay == null ? null : (top[0] - resetDay + 7) % 7
    const late = daysIntoWeek != null && daysIntoWeek >= 4
    const text = late
      ? `${WEEKDAYS[top[0]]} is your heaviest day and falls late in your week (your limits reset ${WEEKDAYS[resetDay]}). Check the widget before a big ${WEEKDAYS[top[0]]} push, and pull lighter work earlier in the week.`
      : `${WEEKDAYS[top[0]]} is your heaviest day. It's early in your week (resets ${resetDay == null ? '—' : WEEKDAYS[resetDay]}), so it's a good day for big jobs.`
    return {
      findings: [{
        id: 'busy-days',
        title: `${WEEKDAYS[top[0]]}s use ${(top[1] / mean).toFixed(1)}× your average day`,
        summary: text,
        tokens: null,
        recurring: null,
        confidence: keys.length >= 14 ? 'high' : 'medium',
        evidence: avg.map((v, i) => [i, v]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([i, v]) => `${WEEKDAYS[i]} — ${fmt(v)} tokens on average`),
        suggestion: { kind: 'habit', text },
        actions: [{ kind: 'copy', label: 'Copy tip', text }]
      }]
    }
  }
}

const limitHits = {
  id: 'limit-hits', category: 'limits', name: 'Hitting your plan limits',
  detect(ctx) {
    const samples = ctx.samples || []
    const span = samples.length ? (ctx.now - samples[0].t) / 86400e3 : 0
    const out = []
    for (const l of ctx.usage || []) {
      const left = Date.parse(l.resetsAt) - ctx.now
      if (l.percent >= 100 && left > 12 * 3600e3) {
        const text = `${l.title} runs out ${Math.round(left / 36e5)} hours before its reset. Watch the widget's forecast early in the week — when it says "Running hot", switch routine work to a lighter model.`
        out.push({
          id: `limit-hit:${l.key}`,
          title: `${l.title} ran out with ${Math.round(left / 864e5 * 10) / 10} days to go`,
          summary: 'Once a limit is used up you wait for the reset. Spreading the usage out keeps it available all week.',
          tokens: null,
          recurring: null,
          confidence: 'high',
          evidence: [`Reset: ${new Date(Date.parse(l.resetsAt)).toLocaleString()}`],
          suggestion: { kind: 'habit', text },
          actions: [{ kind: 'copy', label: 'Copy tip', text }]
        })
      }
    }
    if (span < 7) return { findings: out, pending: `Limit-hit patterns across weeks — needs 7 days of widget history (have ${span.toFixed(1)})` }
    // Session-limit hits by hour of day.
    const hits = samples.filter((s) => s.v && s.v.session >= 95)
    if (hits.length >= 3) {
      const hours = {}
      for (const h of hits) hours[new Date(h.t).getHours()] = (hours[new Date(h.t).getHours()] || 0) + 1
      const top = Object.entries(hours).sort((a, b) => b[1] - a[1])[0]
      const text = `You hit the 5-hour session limit most often around ${top[0]}:00. Before long sessions at that time, check the widget and keep a lighter model handy.`
      out.push({
        id: 'session-limit-hits', title: `You hit the 5-hour limit ${hits.length} times in ${Math.round(span)} days`,
        summary: text, tokens: null, recurring: null, confidence: 'medium',
        evidence: Object.entries(hours).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([h, n]) => `${h}:00 — ${n} times`),
        suggestion: { kind: 'habit', text }, actions: [{ kind: 'copy', label: 'Copy tip', text }]
      })
    }
    return { findings: out }
  }
}

// ───────────────────────── project hotspots ─────────────────────────
const projectShare = {
  id: 'project-share', category: 'hotspot', name: 'Projects using the most',
  detect(ctx) {
    const by = {}
    const top3 = {}
    for (const s of ctx.sessions) {
      const t = sessionTokens(s)
      by[s.project] = (by[s.project] || 0) + t
      ;(top3[s.project] = top3[s.project] || []).push(s)
    }
    for (const a of ctx.subagents) {
      const p = a.model.project
      by[p] = (by[p] || 0) + sessionTokens(a.model)
    }
    const total = ctx.totalTokens || 1
    const rows = Object.entries(by).sort((a, b) => b[1] - a[1])
    if (!rows.length || rows[0][1] / total < 0.25) return { findings: [] }
    const [p, t] = rows[0]
    const sessions = (top3[p] || []).sort((a, b) => sessionTokens(b) - sessionTokens(a))
    const text = `${p} is your biggest cost. Its largest sessions are listed below; long-running sessions there are the first place to save (fresh session per task, lighter model for routine steps).`
    return {
      findings: [{
        id: `project-share:${p}`,
        title: `${p} used ${Math.round((100 * t) / total)}% of your Claude Code tokens`,
        summary: `In the last ${ctx.windowDays} days: ${rows.slice(0, 4).map(([n, v]) => `${n} ${Math.round((100 * v) / total)}%`).join(', ')}.`,
        tokens: t,
        recurring: null,
        confidence: 'high',
        evidence: sessions.slice(0, 5).map((s) => `${s.title || '(untitled)'} — ${fmt(sessionTokens(s))}`),
        suggestion: { kind: 'info', text },
        actions: [{ kind: 'copy', label: 'Copy summary', text }]
      }]
    }
  }
}

const TASK_TYPES = [
  ['Video & reels', /\b(video|reel|film|footage|clip|edit|hyperframes|render|music)\b/i],
  ['Research', /\b(research|compare|investigat|analy[sz]|study|review|audit)\b/i],
  ['Web & UI', /\b(website|web|page|ui|design|dashboard|widget|landing|css)\b/i],
  ['Documents & data', /\b(doc|pdf|excel|xlsx|sheet|report|invoice|list|ledger|letter)\b/i],
  ['Photos & media files', /\b(photo|image|picture|dedup|album|media)\b/i],
  ['Build & code', /\b(build|fix|bug|implement|refactor|test|api|app|server|plugin|code)\b/i]
]
const taskTypes = {
  id: 'task-types', category: 'hotspot', name: 'Kinds of work using the most',
  detect(ctx) {
    const by = {}
    let tagged = 0
    for (const s of ctx.sessions) {
      if (!s.title) continue
      const t = (TASK_TYPES.find(([, re]) => re.test(s.title)) || ['Other'])[0]
      by[t] = (by[t] || 0) + sessionTokens(s)
      tagged++
    }
    if (tagged < 5) return { findings: [], pending: `Kinds of work — needs 5 titled sessions (have ${tagged})` }
    const total = sum(Object.values(by), (x) => x) || 1
    const rows = Object.entries(by).sort((a, b) => b[1] - a[1])
    if ((by.Other || 0) / total > 0.5) return { findings: [], pending: 'Kinds of work — session titles too varied to group reliably yet' }
    const text = `${rows[0][0]} work uses the most (${Math.round((100 * rows[0][1]) / total)}%). That's where workflow tweaks pay off most.`
    return {
      findings: [{
        id: 'task-types',
        title: `${rows[0][0]} takes ${Math.round((100 * rows[0][1]) / total)}% of your tokens`,
        summary: 'Sessions grouped by what their titles say they were about.',
        tokens: rows[0][1],
        recurring: null,
        confidence: 'low',
        evidence: rows.map(([n, v]) => `${n} — ${Math.round((100 * v) / total)}% (${fmt(v)})`),
        suggestion: { kind: 'info', text },
        actions: [{ kind: 'copy', label: 'Copy summary', text }]
      }]
    }
  }
}

const DETECTORS = [dupRead, bigResults, retryLoops, idleResume, longContext, subagentModel, subagentShare, modelMix, limitHits, busiestDays, projectShare, taskTypes]

module.exports = { DETECTORS, sessionTokens, fmt }
