// Pace + forecast for a usage limit. Pure functions, no I/O.
//
// A limit window is [resetsAt - windowMs, resetsAt]. "Elapsed" is how far through
// that window we are; if used% runs ahead of elapsed%, you're burning too fast.
// The forecast blends the whole-window average rate (stable) with the recent rate
// from history (responsive), so it neither panics on one busy hour nor ignores it.
'use strict'

const HOUR = 3600e3
const WINDOW_MS = { session: 5 * HOUR, weekly_all: 7 * 24 * HOUR, weekly_scoped: 7 * 24 * HOUR }
// Below this much elapsed time a projection is noise (1 busy minute ≠ a trend).
const MIN_ELAPSED = { session: 0.08, weekly_all: 0.04, weekly_scoped: 0.04 }
// How far back "recent" reaches for each window type.
const RECENT_MS = { session: 1 * HOUR, weekly_all: 24 * HOUR, weekly_scoped: 24 * HOUR }

function windowMsFor(kind) {
  return WINDOW_MS[kind] || WINDOW_MS.weekly_all
}

/**
 * @param limit  normalized limit {kind, percent, resetsAt}
 * @param now    ms epoch
 * @param series optional [{t, v}] history for this limit (ascending t)
 * @returns null when the window is unknown, else
 *   {elapsed 0..1, expected %, delta pts, projected %, hitsAt ms|null, status, confident}
 *   status: 'limit' (at 100) | 'over' (will hit before reset) | 'ahead' | 'on' | 'under'
 */
function paceFor(limit, now = Date.now(), series = null) {
  if (!limit || !limit.resetsAt) return null
  const reset = Date.parse(limit.resetsAt)
  if (!Number.isFinite(reset)) return null
  const win = windowMsFor(limit.kind)
  const start = reset - win
  const elapsed = clamp((now - start) / win, 0, 1)
  const remainingMs = Math.max(0, reset - now)
  const used = limit.percent
  const expected = elapsed * 100
  const delta = used - expected

  const confident = elapsed >= (MIN_ELAPSED[limit.kind] || 0.05)
  const avgRate = now > start ? used / (now - start) : 0 // % per ms

  // Recent rate: oldest in-window sample within the recent horizon vs now. The API
  // reports whole percents, so a short span reads as "0% per hour" and would drag the
  // forecast down — require at least half the horizon of history before trusting it.
  let recentRate = null
  if (Array.isArray(series) && series.length) {
    const recent = RECENT_MS[limit.kind] || HOUR
    const horizon = now - recent
    const base = series.find((s) => s.t >= Math.max(horizon, start) && s.t <= now - recent / 2)
    if (base && used >= base.v) recentRate = (used - base.v) / (now - base.t)
  }
  const rate = recentRate == null ? avgRate : 0.5 * avgRate + 0.5 * recentRate

  let projected = used + rate * remainingMs
  projected = Math.min(Math.round(projected), 999)
  let hitsAt = null
  if (used < 100 && rate > 0 && projected >= 100) hitsAt = now + (100 - used) / rate

  let status
  if (used >= 100) status = 'limit'
  else if (confident && projected >= 100) status = 'over'
  else if (delta > 5) status = 'ahead'
  else if (delta < -5) status = 'under'
  else status = 'on'

  return { elapsed, expected: Math.round(expected), delta: Math.round(delta), projected: confident ? projected : null, hitsAt: confident ? hitsAt : null, status, confident, resetAt: reset }
}

function clamp(v, a, b) {
  return Math.max(a, Math.min(b, v))
}

module.exports = { paceFor, windowMsFor, WINDOW_MS }
