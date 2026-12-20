'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { paceFor } = require('../src/pace')
const { History, sparkline, seriesKey } = require('../src/history')
const { evaluate } = require('../src/alerts')
const { stateFromLines, SessionTracker } = require('../src/sessions')
const { Healer } = require('../src/heal')
const hookConfig = require('../src/hookConfig')

const H = 3600e3
const D = 24 * H
const NOW = Date.parse('2026-11-16T15:30:00Z')

// ---------- pace ----------
test('pace: weekly 55% with 65% elapsed is under pace, projects ~85%', () => {
  const reset = NOW + 0.35 * 7 * D
  const p = paceFor({ kind: 'weekly_all', percent: 55, resetsAt: new Date(reset).toISOString() }, NOW)
  assert.equal(Math.round(p.elapsed * 100), 65)
  assert.equal(p.status, 'under')
  assert.equal(p.projected, 85)
  assert.equal(p.hitsAt, null)
})

test('pace: burning fast → over, with a hit time before reset', () => {
  const reset = NOW + 3 * H // session 40% elapsed
  const p = paceFor({ kind: 'session', percent: 80, resetsAt: new Date(reset).toISOString() }, NOW)
  assert.equal(p.status, 'over')
  assert.ok(p.hitsAt > NOW && p.hitsAt < reset)
})

test('pace: recent history makes the forecast responsive', () => {
  const reset = NOW + 3 * D
  const l = { kind: 'weekly_all', percent: 60, resetsAt: new Date(reset).toISOString() }
  const calm = paceFor(l, NOW)
  const hot = paceFor(l, NOW, [{ t: NOW - 20 * H, v: 30 }]) // +30 pts in the last 20 h
  assert.ok(hot.projected > calm.projected)
  // Only an hour of flat history (whole-percent readings) must NOT drag the forecast down.
  const thin = paceFor(l, NOW, [{ t: NOW - 1 * H, v: 60 }])
  assert.equal(thin.projected, calm.projected)
})

test('pace: too early → no projection; no reset → null; at 100 → limit', () => {
  const early = paceFor({ kind: 'session', percent: 5, resetsAt: new Date(NOW + 4.9 * H).toISOString() }, NOW)
  assert.equal(early.confident, false)
  assert.equal(early.projected, null)
  assert.equal(paceFor({ kind: 'session', percent: 5, resetsAt: null }, NOW), null)
  assert.equal(paceFor({ kind: 'weekly_scoped', percent: 100, resetsAt: new Date(NOW + D).toISOString() }, NOW).status, 'limit')
})

// ---------- history ----------
test('history: 10-min buckets, 14-day trim, persists', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cu-')), 'h.json')
  const h = new History(f)
  const lim = (p) => [{ kind: 'session', title: 'Current session', percent: p }, { kind: 'weekly_scoped', title: 'Weekly · Fable', percent: 100 }]
  h.record(lim(1), NOW - 15 * D) // will be trimmed
  h.record(lim(2), NOW)
  h.record(lim(3), NOW + 60e3) // same bucket → overwrite
  h.record(lim(4), NOW + 11 * 60e3)
  assert.deepEqual(h.series('session').map((s) => s.v), [3, 4])
  assert.equal(h.series('weekly:Fable').length, 2)
  h.save()
  assert.equal(new History(f).series('session').length, 2)
})

test('sparkline keeps peaks and gaps', () => {
  const pts = sparkline([{ t: 0, v: 5 }, { t: 1, v: 50 }, { t: 9, v: 7 }], 0, 10, 5)
  assert.deepEqual(pts, [50, null, null, null, 7])
  assert.equal(seriesKey({ kind: 'weekly_all', title: 'x' }), 'weekly_all')
})

// ---------- alerts ----------
const lim = (key, percent, status, extra = {}) => ({
  key, title: key, percent, resetsAt: new Date(NOW + D).toISOString(),
  pace: { status, hitsAt: status === 'over' ? NOW + 10 * H : null, projected: 120 }, ...extra
})

test('alerts: first run only seeds (no spam on launch)', () => {
  const r = evaluate([lim('w', 100, 'limit')], null, NOW)
  assert.equal(r.notes.length, 0)
  assert.equal(r.state.seeded, true)
})

test('alerts: 90 fires once; 75 only when ahead of pace; 100 implies lower', () => {
  let s = evaluate([lim('w', 10, 'under')], null, NOW).state
  let r = evaluate([lim('w', 76, 'under')], s, NOW)
  assert.equal(r.notes.length, 0) // 75 but on/under pace → quiet
  r = evaluate([lim('w', 77, 'ahead')], r.state, NOW)
  assert.deepEqual(r.notes.map((n) => n.tag), ['75'])
  r = evaluate([lim('w', 91, 'ahead')], r.state, NOW)
  assert.deepEqual(r.notes.map((n) => n.tag), ['90'])
  r = evaluate([lim('w', 92, 'ahead')], r.state, NOW)
  assert.equal(r.notes.length, 0)
  r = evaluate([lim('w', 100, 'limit')], r.state, NOW)
  assert.deepEqual(r.notes.map((n) => n.tag), ['100'])
})

test('alerts: "will run out" forecast fires once past 50%', () => {
  let s = evaluate([lim('s', 10, 'under')], null, NOW).state
  let r = evaluate([lim('s', 55, 'over')], s, NOW)
  assert.deepEqual(r.notes.map((n) => n.tag), ['over'])
  r = evaluate([lim('s', 60, 'over')], r.state, NOW)
  assert.equal(r.notes.length, 0)
})

test('alerts: reset notification after a high window rolls over', () => {
  let s = evaluate([lim('w', 95, 'over')], null, NOW).state
  const next = { ...lim('w', 2, 'under'), resetsAt: new Date(NOW + 8 * D).toISOString() }
  const r = evaluate([next], s, NOW + D + 60e3)
  assert.deepEqual(r.notes.map((n) => n.tag), ['reset'])
  assert.equal(evaluate([next], r.state, NOW + D + 120e3).notes.length, 0)
})

// ---------- sessions ----------
const L = (o) => JSON.stringify(o)
test('session state from transcript tail', () => {
  const base = { cwd: 'D:\\Work\\Claude\\Demo', timestamp: '2026-11-16T15:00:00Z' }
  const lines = [
    L({ type: 'ai-title', aiTitle: 'Fix hotkey' }),
    L({ ...base, type: 'user', message: { content: 'go' } }),
    L({ ...base, type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash' }] } })
  ]
  let r = stateFromLines(lines)
  assert.deepEqual([r.state, r.tool, r.title, r.cwd], ['tool', 'Bash', 'Fix hotkey', 'D:\\Work\\Claude\\Demo'])
  r = stateFromLines([...lines, L({ ...base, type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } })])
  assert.equal(r.state, 'waiting')
  r = stateFromLines([...lines, L({ ...base, type: 'user', message: { content: [{ type: 'tool_result' }] } })])
  assert.equal(r.state, 'working')
  r = stateFromLines([...lines, L({ ...base, type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } })])
  assert.equal(r.state, 'waiting')
  // sidechain lines are ignored
  r = stateFromLines([...lines, L({ ...base, type: 'assistant', isSidechain: true, message: { stop_reason: 'end_turn', content: [] } })])
  assert.equal(r.state, 'tool')
})

test('SessionTracker: file → session, subagent marks parent busy, hook flag, expiry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-'))
  const id = '11111111-2222-3333-4444-555555555555'
  const f = path.join(dir, `${id}.jsonl`)
  fs.writeFileSync(f, L({ type: 'ai-title', aiTitle: 'Widget' }) + '\n' + L({ type: 'assistant', cwd: 'D:\\Work\\Claude\\ClaudeUsage', timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [] } }) + '\n')
  const t = new SessionTracker()
  const now = Date.now()
  await t.update(f, now)
  let [s] = t.list(now)
  assert.deepEqual([s.title, s.project, s.state], ['Widget', 'ClaudeUsage', 'waiting'])
  await t.update(path.join(dir, id, 'subagents', 'agent-x.jsonl'), now + 1000)
  assert.equal(t.list(now + 1000)[0].state, 'tool')
  t.flag(id, 'permission_prompt', 'Claude needs your permission to use Bash')
  assert.equal(t.list(now + 2000)[0].state, 'needs-you')
  assert.equal(t.list(now + 2 * H).length, 0)
})

// ---------- large-context warnings ----------
test('context: size comes from the newest main-chain reply, zeros and sidechains ignored', () => {
  const base = { cwd: 'D:\\Work\\Claude\\Demo', timestamp: '2026-12-01T12:00:00Z' }
  const reply = (usage, extra = {}) => L({ ...base, type: 'assistant', ...extra, message: { stop_reason: 'end_turn', content: [], usage } })
  const big = reply({ input_tokens: 4, cache_creation_input_tokens: 1000, cache_read_input_tokens: 449000 })
  assert.equal(stateFromLines([big]).context, 450004)
  // a tool result after the reply: still the reply's size
  assert.equal(stateFromLines([big, L({ ...base, type: 'user', message: { content: [{ type: 'tool_result' }] } })]).context, 450004)
  // a rate-limit placeholder (all zeros) falls back to the last real reply
  assert.equal(stateFromLines([big, reply({ input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 })]).context, 450004)
  // subagent replies never count
  assert.equal(stateFromLines([big, reply({ input_tokens: 9e5 }, { isSidechain: true })]).context, 450004)
  assert.equal(stateFromLines([reply(undefined)]).context, null)
})

test('context: levels, widget summary, toast once per level and re-armed by a compaction', () => {
  const ctx = require('../src/context')
  assert.deepEqual([ctx.level(199999), ctx.level(200000), ctx.level(400000), ctx.level(null)], [null, 'large', 'huge', null])
  assert.equal(ctx.summary([{ id: 'a', context: 50e3 }]), null)
  const one = ctx.summary([{ id: 'a', project: 'Demo', context: 450e3 }, { id: 'b', context: 10e3 }])
  assert.deepEqual([one.level, one.text], ['huge', 'Demo session is at 450k context'])
  assert.match(ctx.summary([{ id: 'a', context: 450e3 }, { id: 'b', context: 210e3 }]).text, /^2 sessions over 200k context \(largest 450k\)$/)

  const s = { id: 'a', project: 'Demo', context: 150e3 }
  let r = ctx.evaluate([s], null)
  assert.equal(r.notes.length, 0)
  r = ctx.evaluate([{ ...s, context: 210e3 }], r.state)
  assert.deepEqual(r.notes.map((n) => n.tag), ['context-large'])
  r = ctx.evaluate([{ ...s, context: 260e3 }], r.state) // same level: silent
  assert.equal(r.notes.length, 0)
  r = ctx.evaluate([{ ...s, context: 410e3 }], r.state)
  assert.deepEqual(r.notes.map((n) => n.tag), ['context-huge'])
  assert.match(r.notes[0].title, /Demo session is at 410k context/)
  r = ctx.evaluate([{ ...s, context: 30e3 }], r.state) // compacted
  r = ctx.evaluate([{ ...s, context: 205e3 }], r.state)
  assert.deepEqual(r.notes.map((n) => n.tag), ['context-large'])
  // already large at launch: recorded quietly, then not repeated
  r = ctx.evaluate([{ ...s, context: 450e3 }], null, { quiet: true })
  assert.equal(r.notes.length, 0)
  assert.equal(ctx.evaluate([{ ...s, context: 460e3 }], r.state).notes.length, 0)
})

test('SessionTracker keeps the context size and marks its level', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-'))
  const id = '99999999-2222-3333-4444-555555555555'
  const f = path.join(dir, `${id}.jsonl`)
  const line = (usage) => L({ type: 'assistant', cwd: 'D:\\Work\\Claude\\Demo', timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [], usage } }) + '\n'
  fs.writeFileSync(f, line({ input_tokens: 2, cache_read_input_tokens: 250000 }))
  const t = new SessionTracker()
  const now = Date.now()
  await t.update(f, now)
  assert.deepEqual([t.list(now)[0].context, t.list(now)[0].contextLevel], [250002, 'large'])
  // a tail with no usage keeps the last known size
  fs.writeFileSync(f, L({ type: 'user', cwd: 'D:\\Work\\Claude\\Demo', timestamp: new Date().toISOString(), message: { content: 'next' } }) + '\n')
  await t.update(f, now + 1000)
  assert.equal(t.list(now + 1000)[0].context, 250002)
})

// ---------- heal ----------
test('Healer: tries free auth-status first, then haiku; rate-limited', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-'))
  const cred = path.join(dir, 'c.json')
  const write = (exp) => fs.writeFileSync(cred, JSON.stringify({ claudeAiOauth: { accessToken: 'x', expiresAt: exp } }))
  write(Date.now() - 1000)
  const calls = []
  let renewOn = 'haiku'
  const runImpl = async (args) => {
    const step = args[0] === 'auth' ? 'auth' : 'haiku'
    calls.push(step)
    if (step === renewOn) write(Date.now() + 8 * H)
    return { ok: true, out: '' }
  }
  const h = new Healer({ credPath: cred, runImpl })
  assert.equal(h.needed(), true)
  const r = await h.heal()
  assert.deepEqual(calls, ['auth', 'haiku'])
  assert.deepEqual([r.healed, r.step], [true, 'haiku'])
  assert.equal(h.needed(), false)
  write(Date.now() - 1000)
  assert.equal((await h.heal()).reason, 'rate-limited') // 30-min gap
  // free path wins when auth status renews
  const h2 = new Healer({ credPath: cred, runImpl })
  renewOn = 'auth'
  calls.length = 0
  assert.equal((await h2.heal()).step, 'auth-status')
  assert.deepEqual(calls, ['auth'])
})

// ---------- hook config ----------
test('hookConfig: add/remove our http hook without disturbing others', () => {
  const url = 'http://127.0.0.1:47615/hook'
  const other = { matcher: '', hooks: [{ type: 'command', command: 'echo hi' }] }
  const base = { model: 'opus', hooks: { Notification: [other], Stop: [other] } }
  const on = hookConfig.apply(base, true, url)
  assert.equal(on.hooks.Notification.length, 2)
  assert.equal(on.hooks.Notification[1].hooks[0].timeout, 2)
  assert.deepEqual(hookConfig.apply(on, true, url).hooks.Notification.length, 2) // idempotent
  const off = hookConfig.apply(on, false, url)
  assert.deepEqual(off, base)
  assert.deepEqual(hookConfig.apply({ model: 'x' }, false, url), { model: 'x' })
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cu-')), 'settings.json')
  fs.writeFileSync(f, JSON.stringify({ model: 'opus' }))
  hookConfig.set(true, url, f)
  assert.equal(hookConfig.isEnabled(url, f), true)
  assert.ok(fs.existsSync(f + '.claude-usage.bak'))
  hookConfig.set(false, url, f)
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { model: 'opus' })
  fs.writeFileSync(f, '{ broken')
  assert.throws(() => hookConfig.set(true, url, f))
  assert.equal(fs.readFileSync(f, 'utf8'), '{ broken')
})

// ---------- v1.2: today percentages ----------
const { usedSince } = require('../src/history')
const { LocalActivity: LA } = require('../src/local')
test('usedSince: exact baseline before midnight, sums increases across a reset', () => {
  const m = 1000 * 3600e3
  const s = [{ t: m - 600e3, v: 40 }, { t: m + 1, v: 42 }, { t: m + 2, v: 50 }, { t: m + 3, v: 3 }, { t: m + 4, v: 6 }]
  assert.deepEqual(usedSince(s, m), { used: 13, exact: true, from: m })
  const late = usedSince(s.slice(2), m) // no sample before midnight → "at least"
  assert.equal(late.exact, false)
  assert.equal(late.used, 3)
  assert.equal(usedSince([], m), null)
})
test('local summary gives per-model and per-project shares', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-'))
  const now = new Date().toISOString()
  const mk = (id, model, cwd, out) => JSON.stringify({ type: 'assistant', timestamp: now, requestId: id, sessionId: 's', cwd, message: { id, model, usage: { input_tokens: 0, output_tokens: out } } }) + '\n'
  fs.writeFileSync(path.join(dir, 'a.jsonl'), mk('1', 'claude-opus-5-5', 'D:/Work/Claude/Demo', 75) + mk('2', 'claude-haiku-5-5', 'D:/Work/Claude/Notes', 25))
  const s = await new LA(dir).refresh()
  assert.deepEqual(s.models.map((m) => [m.name, m.share, m.replyShare]), [['Opus 5.5', 75, 50], ['Haiku 5.5', 25, 50]])
  assert.deepEqual(s.projects.map((p) => p.name), ['Demo', 'Notes'])
  assert.equal(s.mix.output, 100)
})
test('projectName groups sub-folders under the workspace project', () => {
  const { projectName } = require('../src/local')
  assert.deepEqual(
    ['D:\\Work\\Claude\\ClaudeUsage\\research', 'D:\\Work\\Claude\\Demo\\Reel\\v2', 'D:\\Work\\Claude', 'D:\\x\\y', '/home/u/proj', null].map(projectName),
    ['ClaudeUsage', 'Demo', 'Claude', 'y', 'proj', 'unknown']
  )
})
