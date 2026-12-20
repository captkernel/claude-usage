// Request budget for the usage endpoint. EVERY call goes through here — background
// polls, opening the widget, the Refresh button, boot. Persisted to disk so restarting
// the app can't reset it (a dozen quick restarts is what first got us rate-limited).
//
// Anthropic's limit on /api/oauth/usage isn't documented and its 429s say
// "Retry-After: 0", so we stay well under any plausible limit:
//   • at most one call per 60 s, even for clicks (you see the last reading instead)
//   • at most 15 calls in any rolling hour
//   • after a 429: back off 5 → 10 → 20 → 40 → 60 min, and clicks respect it too
'use strict'
const fs = require('node:fs')

const MIN = 60e3
const MIN_GAP = 1 * MIN
const HOURLY_CAP = 15
const BACKOFF_STEPS = [5, 10, 20, 40, 60].map((m) => m * MIN)

class Budget {
  constructor(file = null) {
    this.file = file
    this.calls = [] // timestamps of real requests in the last hour
    this.backoffUntil = 0
    this.strikes = 0
    if (file) {
      try {
        const d = JSON.parse(fs.readFileSync(file, 'utf8'))
        this.calls = Array.isArray(d.calls) ? d.calls.filter(Number.isFinite) : []
        this.backoffUntil = Number(d.backoffUntil) || 0
        this.strikes = Number(d.strikes) || 0
      } catch {
        /* fresh */
      }
    }
  }

  get last() {
    return this.calls.length ? this.calls[this.calls.length - 1] : 0
  }

  /** @returns {{ok: true} | {ok: false, reason: 'backoff'|'too-soon'|'hourly-cap', until: number}} */
  check(now = Date.now()) {
    this.calls = this.calls.filter((t) => now - t < 60 * MIN)
    if (now < this.backoffUntil) return { ok: false, reason: 'backoff', until: this.backoffUntil }
    if (this.last && now - this.last < MIN_GAP) return { ok: false, reason: 'too-soon', until: this.last + MIN_GAP }
    if (this.calls.length >= HOURLY_CAP) return { ok: false, reason: 'hourly-cap', until: this.calls[0] + 60 * MIN }
    return { ok: true }
  }

  /** Earliest time a call would be allowed. */
  nextAllowed(now = Date.now()) {
    const c = this.check(now)
    return c.ok ? now : c.until
  }

  record(now = Date.now()) {
    this.calls.push(now)
    this.save()
  }

  success() {
    if (this.strikes || this.backoffUntil) {
      this.strikes = 0
      this.backoffUntil = 0
      this.save()
    }
  }

  rateLimited(now = Date.now()) {
    const wait = BACKOFF_STEPS[Math.min(this.strikes, BACKOFF_STEPS.length - 1)]
    this.strikes++
    this.backoffUntil = now + wait
    this.save()
    return this.backoffUntil
  }

  save() {
    if (!this.file) return
    try {
      fs.writeFileSync(this.file + '.tmp', JSON.stringify({ calls: this.calls, backoffUntil: this.backoffUntil, strikes: this.strikes }))
      fs.renameSync(this.file + '.tmp', this.file)
    } catch {
      /* non-fatal */
    }
  }
}

module.exports = { Budget, MIN_GAP, HOURLY_CAP, BACKOFF_STEPS }
