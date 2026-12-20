// Large-context warnings for live sessions. Pure functions, no I/O.
//
// Why it matters: every reply re-reads the whole conversation, and after about an
// hour idle the cached copy expires, so the next message re-sends all of it at full
// price. A 450k session cost ~9% of a 5-hour limit just to resume (2026-12-01).
//
// Levels:  'large' ≥ 200k tokens   'huge' ≥ 400k tokens
// Toasts fire once per session per level, and re-arm after a compaction drops the
// session back under 200k.
'use strict'

const LARGE = 200_000
const HUGE = 400_000
const RANK = { large: 1, huge: 2 }

function level(tokens) {
  if (!Number.isFinite(tokens)) return null
  if (tokens >= HUGE) return 'huge'
  if (tokens >= LARGE) return 'large'
  return null
}

const fmtK = (n) => `${Math.round(n / 1000)}k`

/** Tokens the model had to read for one assistant reply = the conversation so far. */
function contextOf(record) {
  const u = record && record.message && record.message.usage
  if (!u) return null
  const n = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)
  return n > 0 ? n : null // rate-limit placeholders report all zeros
}

/** One line for the compact widget, or null when nothing is large. */
function summary(list) {
  const big = (list || []).filter((s) => level(s.context)).sort((a, b) => b.context - a.context)
  if (!big.length) return null
  const top = big[0]
  const lvl = level(top.context)
  const text =
    big.length === 1
      ? `${top.project || 'A'} session is at ${fmtK(top.context)} context`
      : `${big.length} sessions over ${fmtK(LARGE)} context (largest ${fmtK(top.context)})`
  return { level: lvl, count: big.length, text, advice: '/compact before a break' }
}

/**
 * @param list   sessions from SessionTracker.list()
 * @param state  {fired: {sessionId: level}}
 * @param opts   {quiet} record crossings without notifying (used right after launch)
 * @returns {notes: [{title, body, tag}], state}
 */
function evaluate(list, state, opts = {}) {
  const fired = { ...((state && state.fired) || {}) }
  const notes = []
  for (const s of list || []) {
    if (s.context == null) continue
    const lvl = level(s.context)
    if (!lvl) {
      delete fired[s.id] // compacted or cleared: warn again if it grows back
      continue
    }
    if ((RANK[fired[s.id]] || 0) >= RANK[lvl]) continue
    fired[s.id] = lvl
    if (opts.quiet) continue
    const who = s.project && s.project !== '?' ? `${s.project} session` : 'A Claude session'
    notes.push(
      lvl === 'huge'
        ? {
            tag: 'context-huge',
            title: `${who} is at ${fmtK(s.context)} context`,
            body: 'Every reply re-reads all of it. Run /compact before any break: after an hour idle the whole conversation is re-sent at full price.'
          }
        : {
            tag: 'context-large',
            title: `${who} has passed ${fmtK(LARGE)} context`,
            body: 'A good moment to /compact or start a fresh session. Long conversations use your limit faster, most of all when resumed after a break.'
          }
    )
  }
  return { notes, state: { fired } }
}

module.exports = { LARGE, HUGE, level, fmtK, contextOf, summary, evaluate }
