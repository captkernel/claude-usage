// Local usage history: one sample per 10-minute bucket, 14 days kept.
// ~2k buckets × a few limits ≈ 60 KB on disk. Written atomically, debounced.
'use strict'
const fs = require('node:fs')
const path = require('node:path')

const BUCKET_MS = 10 * 60e3
const KEEP_MS = 14 * 24 * 3600e3

/** Stable short id per limit, independent of JSON key order in scope. */
function seriesKey(l) {
  if (l.kind === 'weekly_scoped') return 'weekly:' + l.title.replace(/^Weekly · /, '')
  return l.kind
}

class History {
  constructor(file) {
    this.file = file
    this.samples = [] // [{t, v: {key: pct}}] ascending
    this.timer = null
    this.load()
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (Array.isArray(d.samples)) this.samples = d.samples.filter((s) => s && Number.isFinite(s.t) && s.v)
    } catch {
      /* first run */
    }
  }

  /** Record the current percentages. Same bucket → overwrite (latest wins). */
  record(limits, now = Date.now()) {
    if (!limits || !limits.length) return
    const v = {}
    for (const l of limits) v[seriesKey(l)] = l.percent
    const bucket = Math.floor(now / BUCKET_MS)
    const last = this.samples[this.samples.length - 1]
    if (last && Math.floor(last.t / BUCKET_MS) === bucket) {
      last.t = now
      last.v = v
    } else this.samples.push({ t: now, v })
    const cutoff = now - KEEP_MS
    while (this.samples.length && this.samples[0].t < cutoff) this.samples.shift()
    this.scheduleSave()
  }

  /** [{t, v}] for one limit, optionally since a time. */
  series(key, since = 0) {
    const out = []
    for (const s of this.samples) if (s.t >= since && typeof s.v[key] === 'number') out.push({ t: s.t, v: s.v[key] })
    return out
  }

  scheduleSave() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.save(), 2000)
  }

  save() {
    clearTimeout(this.timer)
    try {
      const tmp = this.file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, samples: this.samples }))
      fs.renameSync(tmp, this.file)
    } catch {
      /* non-fatal */
    }
  }
}

/**
 * Pure: thin a series to at most `n` points for a sparkline (keeps the max in each
 * slot so peaks — the thing you care about — survive the downsampling).
 */
function sparkline(series, from, to, n = 56) {
  if (!series.length || to <= from) return []
  const slot = (to - from) / n
  const out = []
  for (let i = 0; i < n; i++) {
    const a = from + i * slot
    const b = a + slot
    let best = null
    for (const s of series) if (s.t >= a && s.t < b && (best == null || s.v > best)) best = s.v
    out.push(best)
  }
  return out
}

/**
 * Pure: how many percentage points of a limit were used since `since`.
 * Sums only increases, so a reset in between doesn't make it negative. The baseline
 * is the last sample before `since` if it's within an hour; otherwise we only know
 * from the first sample after it (exact=false → show as "at least").
 */
function usedSince(series, since) {
  if (!series.length) return null
  let base = null
  for (const s of series) if (s.t <= since) base = s
  const exact = !!base && since - base.t <= 3600e3
  const pts = series.filter((s) => s.t > since)
  if (!pts.length && !exact) return null
  const from = exact ? since : pts[0].t
  let prev = exact ? base : pts.shift()
  let used = 0
  for (const s of pts) {
    if (s.v > prev.v) used += s.v - prev.v
    prev = s
  }
  return { used, exact, from }
}

module.exports = { History, seriesKey, sparkline, usedSince, BUCKET_MS }
