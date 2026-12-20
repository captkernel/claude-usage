'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { normalizeUsage, planLabel, fetchUsage } = require('../src/usage')
const { parseLine, prettyModel, LocalActivity } = require('../src/local')
const { ringBitmap } = require('../src/trayIcon')

const SAMPLE = {
  five_hour: { utilization: 3, resets_at: '2026-11-16T18:50:00Z' },
  seven_day: { utilization: 55, resets_at: '2026-11-19T02:00:00Z' },
  limits: [
    { kind: 'session', group: 'session', percent: 3, severity: 'normal', resets_at: '2026-11-16T18:50:00Z', scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: 55, severity: 'normal', resets_at: '2026-11-19T02:00:00Z', scope: null },
    { kind: 'weekly_scoped', group: 'weekly', percent: 100, severity: 'critical', resets_at: '2026-11-19T02:00:00Z', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: true }
  ],
  seven_day_breakdown: { as_of: '2026-11-16T15:26:01Z', rows: [{ key: 'claude_code', display_name: 'Claude Code', percent: 100 }, { key: 'chat', display_name: 'Chats', percent: 0 }] },
  extra_usage: { is_enabled: false },
  spend: { used: { amount_minor: 0, currency: 'USD', exponent: 2 } }
}

test('normalizeUsage maps limits, labels and headline', () => {
  const u = normalizeUsage(SAMPLE)
  assert.equal(u.limits.length, 3)
  assert.equal(u.limits[2].title, 'Weekly · Fable')
  assert.equal(u.limits[2].severity, 'critical')
  assert.equal(u.headline.kind, 'weekly_all') // binding general limit, not the model-scoped one
  assert.equal(u.breakdown[0].name, 'Claude Code')
  assert.equal(u.extra.enabled, false)
  assert.equal(u.extra.used, 0)
})

test('normalizeUsage falls back to legacy five_hour/seven_day shape', () => {
  const u = normalizeUsage({ five_hour: { utilization: 81.4, resets_at: 'x' }, seven_day: { utilization: 12 } })
  assert.deepEqual(u.limits.map((l) => [l.kind, l.percent, l.severity]), [['session', 81, 'warning'], ['weekly_all', 12, 'normal']])
  assert.equal(u.headline.kind, 'session')
})

test('normalizeUsage tolerates junk', () => {
  const u = normalizeUsage({ limits: [{ kind: 'session', percent: 'abc' }] })
  assert.equal(u.limits[0].percent, 0)
  assert.doesNotThrow(() => normalizeUsage(null))
})

test('planLabel', () => {
  assert.equal(planLabel('max', 'default_claude_max_5x'), 'Max 5x')
  assert.equal(planLabel('pro', null), 'Pro')
})

test('fetchUsage maps auth errors without leaking the token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-'))
  const cred = path.join(dir, 'c.json')
  fs.writeFileSync(cred, JSON.stringify({ claudeAiOauth: { accessToken: 'SECRET', subscriptionType: 'max' } }))
  const fake = async () => ({ ok: false, status: 401 })
  await assert.rejects(fetchUsage({ credPath: cred, fetchImpl: fake }), (e) => e.code === 'auth' && !e.message.includes('SECRET'))
  const ok = async () => ({ ok: true, status: 200, json: async () => SAMPLE })
  const u = await fetchUsage({ credPath: cred, fetchImpl: ok })
  assert.equal(u.plan, 'Max')
})

test('parseLine reads assistant usage and skips others', () => {
  const line = JSON.stringify({ type: 'assistant', timestamp: '2026-11-16T10:00:00Z', requestId: 'r1', sessionId: 's', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 } } })
  const r = parseLine(line)
  assert.equal(r.key, 'm1|r1')
  assert.equal(r.output, 10)
  assert.equal(parseLine('{"type":"user","usage":1}'), null)
  assert.equal(parseLine('not json "usage"'), null)
})

test('prettyModel', () => {
  assert.equal(prettyModel('claude-opus-5-5'), 'Opus 5.5')
  assert.equal(prettyModel('claude-haiku-4-5-20251001'), 'Haiku 4.5')
  assert.equal(prettyModel('claude-fable-5-2'), 'Fable 5.2')
})

test('LocalActivity reads incrementally and dedupes streamed lines', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-'))
  const f = path.join(dir, 'p', 's.jsonl')
  fs.mkdirSync(path.dirname(f))
  const now = new Date().toISOString()
  const mk = (id, out) => JSON.stringify({ type: 'assistant', timestamp: now, requestId: 'r' + id, sessionId: 's1', message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: out } } }) + '\n'
  fs.writeFileSync(f, mk('a', 5) + mk('a', 5) + mk('b', 7))
  const la = new LocalActivity(dir)
  let s = await la.refresh()
  assert.equal(s.messages, 2)
  assert.equal(s.output, 12)
  fs.appendFileSync(f, mk('c', 3).slice(0, 20)) // partial line
  s = await la.refresh()
  assert.equal(s.messages, 2)
  fs.appendFileSync(f, mk('c', 3).slice(20))
  s = await la.refresh()
  assert.equal(s.messages, 3)
  assert.equal(s.models[0].name, 'Opus 5.5')
})

test('ringBitmap size and fill', () => {
  const b = ringBitmap(32, 50, 'normal')
  assert.equal(b.length, 32 * 32 * 4)
  assert.ok(b.some((v, i) => i % 4 === 3 && v > 0))
})
