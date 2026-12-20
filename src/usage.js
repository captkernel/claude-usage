// Fetches live plan usage from the Claude account that Claude Code is signed into.
// Auth = the OAuth access token Claude Code keeps in ~/.claude/.credentials.json.
// We only READ that file (never refresh/rotate the token ourselves, so we can't
// break Claude Code's login). The file is re-read on every fetch, so whenever
// Claude Code refreshes the token we pick it up automatically.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const CRED_PATH = path.join(os.homedir(), '.claude', '.credentials.json')
const API = 'https://api.anthropic.com/api/oauth'
const HEADERS_BASE = { 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' }

function readCredentials(credPath = CRED_PATH) {
  let raw
  try {
    raw = fs.readFileSync(credPath, 'utf8').replace(/^﻿/, '')
  } catch {
    throw new UsageError('no-credentials', 'Not signed in — run `claude` and log in once.')
  }
  const o = JSON.parse(raw).claudeAiOauth
  if (!o || !o.accessToken) throw new UsageError('no-credentials', 'No Claude account login found in Claude Code.')
  return {
    token: o.accessToken,
    expiresAt: typeof o.expiresAt === 'number' ? o.expiresAt : null,
    plan: o.subscriptionType || null,
    tier: o.rateLimitTier || null
  }
}

class UsageError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

async function getJson(url, token, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    headers: { ...HEADERS_BASE, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000)
  })
  if (res.status === 401 || res.status === 403) {
    throw new UsageError('auth', 'Login expired — open Claude Code once to refresh it.')
  }
  if (res.status === 429) throw new UsageError('rate-limited', 'Rate-limited by Anthropic — retrying shortly.')
  if (!res.ok) throw new UsageError('http', `Anthropic returned HTTP ${res.status}.`)
  return res.json()
}

/** "default_claude_max_5x" + "max" -> "Max 5x" */
function planLabel(plan, tier) {
  const m = /max_(\d+)x/i.exec(tier || '')
  if (m) return `Max ${m[1]}x`
  if (!plan) return 'Claude'
  return plan.charAt(0).toUpperCase() + plan.slice(1)
}

function labelForLimit(l) {
  const model = l.scope && l.scope.model && l.scope.model.display_name
  const surface = l.scope && l.scope.surface && (l.scope.surface.display_name || l.scope.surface)
  switch (l.kind) {
    case 'session':
      return { title: 'Current session', sub: '5-hour window' }
    case 'weekly_all':
      return { title: 'Weekly · all models', sub: '7-day window' }
    case 'weekly_scoped':
      return { title: `Weekly · ${model || surface || 'scoped'}`, sub: model ? 'model limit' : 'scoped limit' }
    default:
      return { title: String(l.kind || 'Limit').replace(/_/g, ' '), sub: l.group || '' }
  }
}

const SEV = new Set(['normal', 'warning', 'critical'])
function severityFor(pct, given) {
  if (SEV.has(given)) return given
  if (pct >= 90) return 'critical'
  if (pct >= 70) return 'warning'
  return 'normal'
}

/** Pure: raw /usage payload -> the shape the widget renders. */
function normalizeUsage(raw) {
  raw = raw || {}
  let limits = []
  if (Array.isArray(raw.limits) && raw.limits.length) {
    limits = raw.limits.map((l) => {
      const pct = clampPct(l.percent)
      return {
        key: l.kind + (l.scope ? ':' + JSON.stringify(l.scope) : ''),
        kind: l.kind,
        ...labelForLimit(l),
        percent: pct,
        severity: severityFor(pct, l.severity),
        resetsAt: l.resets_at || null,
        active: !!l.is_active
      }
    })
  } else {
    // Older payload shape: fixed five_hour / seven_day / seven_day_<model> keys.
    const legacy = [
      ['five_hour', 'session', 'Current session', '5-hour window'],
      ['seven_day', 'weekly_all', 'Weekly · all models', '7-day window'],
      ['seven_day_opus', 'weekly_scoped', 'Weekly · Opus', 'model limit'],
      ['seven_day_sonnet', 'weekly_scoped', 'Weekly · Sonnet', 'model limit']
    ]
    for (const [k, kind, title, sub] of legacy) {
      const w = raw[k]
      if (!w || typeof w.utilization !== 'number') continue
      const pct = clampPct(w.utilization)
      limits.push({ key: k, kind, title, sub, percent: pct, severity: severityFor(pct), resetsAt: w.resets_at || null, active: false })
    }
  }

  const bd = raw.seven_day_breakdown
  const breakdown =
    bd && Array.isArray(bd.rows)
      ? bd.rows.map((r) => ({ key: r.key, name: r.display_name || r.key, percent: clampPct(r.percent) }))
      : []

  const ex = raw.extra_usage || {}
  const spend = raw.spend || {}
  const used = spend.used && typeof spend.used.amount_minor === 'number'
    ? spend.used.amount_minor / Math.pow(10, spend.used.exponent || 2)
    : null
  const extra = {
    enabled: !!ex.is_enabled,
    currency: (spend.used && spend.used.currency) || ex.currency || 'USD',
    used,
    limit: typeof ex.monthly_limit === 'number' ? ex.monthly_limit : null
  }

  const session = limits.find((l) => l.kind === 'session')
  const weekly = limits.find((l) => l.kind === 'weekly_all')
  // Headline = the binding constraint among the general limits (session, weekly).
  const headline = [session, weekly].filter(Boolean).sort((a, b) => b.percent - a.percent)[0] || limits[0] || null

  return { limits, breakdown, extra, headline, asOf: (bd && bd.as_of) || null }
}

function clampPct(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(100, Math.round(v)))
}

/** Full live fetch: credentials -> usage (+ profile once). */
async function fetchUsage({ fetchImpl = fetch, credPath = CRED_PATH, withProfile = false } = {}) {
  const cred = readCredentials(credPath)
  const [usageRaw, profile] = await Promise.all([
    getJson(`${API}/usage`, cred.token, fetchImpl),
    withProfile ? getJson(`${API}/profile`, cred.token, fetchImpl).catch(() => null) : Promise.resolve(null)
  ])
  const out = normalizeUsage(usageRaw)
  out.plan = planLabel(cred.plan, cred.tier)
  out.fetchedAt = new Date().toISOString()
  if (profile) {
    out.account = {
      name: (profile.account && (profile.account.display_name || profile.account.full_name)) || null,
      email: (profile.account && profile.account.email) || null,
      org: (profile.organization && profile.organization.name) || null
    }
  }
  return out
}

module.exports = { fetchUsage, normalizeUsage, planLabel, readCredentials, UsageError, CRED_PATH }
