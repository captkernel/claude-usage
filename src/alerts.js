// Threshold notifications. Pure decision function + tiny persisted state.
//
// Rules (time-aware, once per crossing per window):
//  - 90% and 100%: always notify.
//  - 75%: only if you're ahead of pace (otherwise 75% late in the week is fine).
//  - "Will run out": once per window when the forecast says you'll hit the limit
//    before it resets (and you're past 50%, so it isn't noise).
//  - Reset: when a limit you'd pushed to ≥90% comes back.
// The very first evaluation only seeds state, so launching the app never spams you
// about limits that were already high.
'use strict'

/** Window identity: limit key + reset time rounded to the minute (API has µs jitter). */
function windowId(l) {
  const r = Date.parse(l.resetsAt || '')
  return `${l.key}@${Number.isFinite(r) ? Math.round(r / 60e3) : 'none'}`
}

function fmtWhen(ms, now) {
  const d = new Date(ms)
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (ms - now < 20 * 3600e3) return time
  return `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`
}

/**
 * @param limits  normalized limits, each with .pace (from paceFor) attached
 * @param state   {seeded, fired: {windowId: [tags]}, high: {limitKey: windowId}}
 * @returns {notes: [{title, body, tag}], state}
 */
function evaluate(limits, state, now = Date.now()) {
  const s = {
    seeded: !!(state && state.seeded),
    fired: { ...((state && state.fired) || {}) },
    high: { ...((state && state.high) || {}) }
  }
  const notes = []
  const live = new Set()

  for (const l of limits || []) {
    const wid = windowId(l)
    live.add(wid)
    const fired = new Set(s.fired[wid] || [])
    const p = l.pace || {}
    const want = []

    if (l.percent >= 100) want.push(['100', `${l.title}: limit reached`, `Resets ${fmtWhen(Date.parse(l.resetsAt), now)}.`])
    else if (l.percent >= 90) want.push(['90', `${l.title} at ${l.percent}%`, paceLine(p, l, now)])
    else if (l.percent >= 75 && (p.status === 'over' || p.status === 'ahead'))
      want.push(['75', `${l.title} at ${l.percent}% — ahead of pace`, paceLine(p, l, now)])

    if (p.status === 'over' && l.percent >= 50 && l.percent < 100 && p.hitsAt)
      want.push(['over', `${l.title} will run out early`, `At this pace you'll hit the limit ${fmtWhen(p.hitsAt, now)}, before it resets ${fmtWhen(Date.parse(l.resetsAt), now)}.`])

    for (const [tag, title, body] of want) {
      // Higher thresholds imply the lower ones (no 75 after 90 in the same window).
      const implied = tag === '100' ? ['100', '90', '75'] : tag === '90' ? ['90', '75'] : [tag]
      if (!fired.has(tag) && s.seeded) notes.push({ title, body, tag })
      implied.forEach((t) => fired.add(t))
    }
    s.fired[wid] = [...fired]

    // Reset detection: we remembered this limit as high in an older window.
    const prevHigh = s.high[l.key]
    if (prevHigh && prevHigh !== wid && s.seeded && l.percent < 50)
      notes.push({ title: `${l.title} has reset`, body: `Back to ${l.percent}%. Fresh window until ${fmtWhen(Date.parse(l.resetsAt), now)}.`, tag: 'reset' })
    if (l.percent >= 90) s.high[l.key] = wid
    else if (prevHigh && prevHigh !== wid) delete s.high[l.key]
  }

  // Forget windows that no longer exist.
  for (const k of Object.keys(s.fired)) if (!live.has(k)) delete s.fired[k]
  s.seeded = true
  return { notes, state: s }
}

function paceLine(p, l, now) {
  if (p && p.hitsAt) return `At this pace you'll hit 100% ${fmtWhen(p.hitsAt, now)}.`
  if (p && p.projected != null) return `On track for ~${Math.min(p.projected, 100)}% at reset (${fmtWhen(Date.parse(l.resetsAt), now)}).`
  return `Resets ${fmtWhen(Date.parse(l.resetsAt), now)}.`
}

module.exports = { evaluate, windowId }
