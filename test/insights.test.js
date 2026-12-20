'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { parseSession, projectRoot } = require('../src/insights/parse')
const { DETECTORS } = require('../src/insights/detectors')
const actions = require('../src/insights/actions')
const { parseResult, promptFor } = require('../src/insights/explain')
const { analyze } = require('../src/insights/engine')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cu-ins-'))
const J = (o) => JSON.stringify(o)
const T0 = Date.parse('2026-11-16T10:00:00Z')
const at = (min) => new Date(T0 + min * 60e3).toISOString()
let mid = 0
function asst(min, { tools = [], usage = {}, model = 'claude-opus-5-5', stop = 'tool_use' } = {}) {
  mid++
  return J({
    type: 'assistant', timestamp: at(min), requestId: 'r' + mid, cwd: 'D:\\Work\\Claude\\Demo\\src', sessionId: 's',
    message: { id: 'm' + mid, model, stop_reason: stop, usage: { input_tokens: 1, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000, ...usage }, content: tools.map(([id, name, input]) => ({ type: 'tool_use', id, name, input })) }
  })
}
const result = (min, id, text, isError = false) => J({ type: 'user', timestamp: at(min), message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] } })

function fixture() {
  const big = 'x'.repeat(30000)
  return [
    J({ type: 'ai-title', aiTitle: 'Fix the demo' }),
    asst(0, { tools: [['t1', 'Read', { file_path: 'D:\\Work\\Claude\\Demo\\a.ts' }]] }),
    result(0.1, 't1', 'a'.repeat(4000)),
    asst(1, { tools: [['t2', 'Read', { file_path: 'D:\\Work\\Claude\\Demo\\a.ts' }]] }), // redundant
    result(1.1, 't2', 'a'.repeat(4000)),
    asst(2, { tools: [['t3', 'Edit', { file_path: 'D:\\Work\\Claude\\Demo\\a.ts' }]] }),
    result(2.1, 't3', 'ok'),
    asst(3, { tools: [['t4', 'Read', { file_path: 'D:\\Work\\Claude\\Demo\\a.ts' }]] }), // after edit → fine
    result(3.1, 't4', 'a'.repeat(4000)),
    asst(4, { tools: [['t5', 'Bash', { command: 'grep -r foo .' }]] }),
    result(4.1, 't5', big),
    asst(5, { tools: [['t6', 'Bash', { command: 'npm run x' }]] }),
    result(5.1, 't6', 'boom', true),
    asst(6, { tools: [['t7', 'Bash', { command: 'npm run x --y' }]] }),
    result(6.1, 't7', 'boom', true),
    asst(7, { tools: [['t8', 'Bash', { command: 'npm run x --z' }]] }),
    result(7.1, 't8', 'boom', true),
    asst(8, { tools: [['t9', 'Agent', { subagent_type: 'Explore', description: 'find' }]] }),
    result(8.1, 't9', 'found'),
    asst(80, { usage: { cache_creation_input_tokens: 250000, cache_read_input_tokens: 0 }, stop: 'end_turn' }), // idle resume
    asst(81, { usage: { cache_read_input_tokens: 260000 }, stop: 'end_turn' }),
    'not json at all'
  ].join('\n')
}

test('parseSession: dup reads, big outputs, retries, idle resume, context, agents', async () => {
  const dir = tmp()
  const f = path.join(dir, 'aaaaaaaa-1111-2222-3333-444444444444.jsonl')
  fs.writeFileSync(f, fixture())
  const m = await parseSession(f)
  assert.equal(m.title, 'Fix the demo')
  assert.equal(m.project, 'Demo')
  assert.equal(m.root, 'D:\\Work\\Claude\\Demo')
  assert.equal(m.turns, 11)
  assert.deepEqual(m.dupReads.map((r) => [path.basename(r.path), r.extra]), [['a.ts', 1]])
  assert.equal(m.bigResults.length, 1)
  assert.match(m.bigResults[0].label, /grep -r foo/)
  assert.equal(m.retries.length, 1)
  assert.equal(m.retries[0].fails, 3)
  assert.equal(m.idleResumes.length, 1)
  assert.equal(m.idleResumes[0].cacheWrite, 250000)
  assert.equal(m.ctx.turnsOver, 2)
  assert.deepEqual(m.agents, [{ type: 'Explore', model: null }])
  assert.equal(m.tools.Bash, 4)
})

test('projectRoot', () => {
  assert.equal(projectRoot('D:\\Work\\Claude\\Demo\\v2\\out'), 'D:\\Work\\Claude\\Demo')
  assert.equal(projectRoot('D:\\Work\\Claude'), 'D:\\Work\\Claude')
  assert.equal(projectRoot(null), null)
})

// ---------- actions: preview / apply / undo ----------
test('addLine/removeLine: new section, append, idempotent, clean removal', () => {
  const base = '# Project\n\nSome text.\n'
  const a = actions.addLine(base, 'x', 'Rule one.')
  assert.match(a, /## Learned from Claude usage/)
  assert.match(a, /- Rule one\. <!-- cu-learning:x -->/)
  assert.equal(actions.addLine(a, 'x', 'Rule one.'), a) // idempotent
  const b = actions.addLine(a, 'y', 'Rule two.')
  assert.ok(b.indexOf('Rule one') < b.indexOf('Rule two'))
  const c = actions.removeLine(b, 'x')
  assert.ok(!c.includes('Rule one') && c.includes('Rule two'))
  const d = actions.removeLine(c, 'y')
  assert.ok(!d.includes('Learned from Claude usage'))
  assert.equal(d.trim(), base.trim())
  // section in the middle of a file: new bullets stay inside it
  const mid = '# A\n\n## Learned from Claude usage\n- old <!-- cu-learning:o -->\n\n## Later\ntext\n'
  const e = actions.addLine(mid, 'n', 'New.')
  assert.ok(e.indexOf('New.') < e.indexOf('## Later'))
  // CRLF preserved
  assert.ok(actions.addLine('# A\r\nx\r\n', 'z', 'R.').includes('\r\n'))
})

test('apply → undo round-trips a real file, with backup; creates and removes a new file', () => {
  const dir = tmp()
  const file = path.join(dir, 'proj', 'CLAUDE.md')
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, '# Proj\n\nHello.\n')
  const act = { kind: 'claude-md-line', file, line: 'Do the thing.' }
  const pv = actions.preview(act, 'id1')
  assert.equal(pv.exists, true)
  assert.deepEqual(pv.adds, ['## Learned from Claude usage', '- Do the thing.'])
  const rec = actions.apply(act, 'id1', path.join(dir, 'bak'))
  assert.ok(fs.readFileSync(file, 'utf8').includes('Do the thing.'))
  assert.ok(fs.readdirSync(path.join(dir, 'bak')).length === 1)
  assert.equal(actions.preview(act, 'id1').already, true)
  actions.undo(rec, 'id1')
  assert.equal(fs.readFileSync(file, 'utf8').trim(), '# Proj\n\nHello.')
  // new file
  const nf = path.join(dir, 'new', 'CLAUDE.md')
  const r2 = actions.apply({ kind: 'claude-md-line', file: nf, line: 'X.' }, 'id2', path.join(dir, 'bak'))
  assert.ok(fs.existsSync(nf))
  actions.undo(r2, 'id2')
  assert.ok(!fs.existsSync(nf))
  assert.throws(() => actions.apply({ kind: 'copy', text: 'x' }, 'id3', dir))
})

test('LearningState persists decisions', () => {
  const f = path.join(tmp(), 's.json')
  const s = new actions.LearningState(f)
  s.set('a', { status: 'dismissed' })
  s.markSeen(['a', 'b'])
  const s2 = new actions.LearningState(f)
  assert.equal(s2.get('a').status, 'dismissed')
  assert.deepEqual(s2.data.seen, ['a', 'b'])
})

// ---------- explain ----------
test('explain: parses JSON answer and token cost; prompt carries evidence', () => {
  const out = 'noise ' + J({ result: 'Here: {"why":"Because.","rule":"Do X.","habit":""}', usage: { input_tokens: 10, cache_creation_input_tokens: 600, output_tokens: 90 }, total_cost_usd: 0.001 })
  const r = parseResult(out)
  assert.deepEqual([r.why, r.rule, r.habit, r.tokens], ['Because.', 'Do X.', '', 700])
  const raw = parseResult(J({ result: 'plain text answer', usage: {} }))
  assert.equal(raw.why, 'plain text answer')
  assert.match(promptFor({ title: 'T', summary: 'S', evidence: ['e1'], suggestion: { text: 'x' } }), /- e1/)
})

// ---------- detectors + engine end-to-end ----------
function model(over = {}) {
  return {
    id: 'x', project: 'Demo', root: 'D:\\Work\\Claude\\Demo', title: 'T', turns: 10, start: T0, end: T0,
    totals: { input: 0, output: 1000, cacheWrite: 0, cacheRead: 100000 }, models: { 'claude-opus-5-5': { turns: 10, tokens: 101000, output: 1000 } },
    days: {}, tools: {}, dupReads: [], bigResults: [], retries: [], idleResumes: [], ctx: { peak: 0, turnsOver: 0, tokensOver: 0 }, mechanical: { turns: 0, small: 0 }, agents: [], ...over
  }
}
const run = (id, ctx) => DETECTORS.find((d) => d.id === id).detect({ subagents: [], usage: [], samples: [], now: T0, windowDays: 14, workspace: 'D:\\Work\\Claude', totalTokens: 1e6, ...ctx })

test('detectors: thresholds, recurring counts and apply targets', () => {
  const dup = { dupReads: [{ path: 'D:\\Work\\Claude\\Demo\\a.ts', extra: 3, chars: 80000 }] }
  const sessions = [model(dup), model(dup), model(), model(dup)]
  const r = run('dup-read', { sessions })
  assert.equal(r.findings.length, 1)
  assert.deepEqual(r.findings[0].recurring, { n: 3, of: 4 })
  const acts = r.findings[0].actions
  assert.equal(acts[0].file, 'D:\\Work\\Claude\\CLAUDE.md')
  assert.equal(acts[1].file, 'D:\\Work\\Claude\\Demo\\CLAUDE.md')
  assert.equal(acts[2].kind, 'copy')
  assert.equal(run('dup-read', { sessions: [model()] }).findings.length, 0) // below threshold → quiet

  const long = { ctx: { peak: 500000, turnsOver: 40, tokensOver: 9e6 } }
  assert.equal(run('long-context', { sessions: [model(long), model(long)] }).findings.length, 1)

  // busiest days needs 7 days of activity → otherwise "pending"
  assert.match(run('busy-days', { sessions: [model({ days: { '2026-11-16': 5 } })] }).pending, /needs 7 days/)

  // Fable budget only when the Fable limit is nearly used
  const fable = model({ models: { 'claude-fable-5-2': { turns: 5, tokens: 5e6, output: 1 } } })
  assert.equal(run('model-mix', { sessions: [fable], usage: [{ title: 'Weekly · Fable', percent: 50 }] }).findings.length, 0)
  assert.equal(run('model-mix', { sessions: [fable], usage: [{ title: 'Weekly · Fable', percent: 100 }] }).findings.length, 1)
})

test('engine.analyze end-to-end on a fixture tree; second run uses the cache', async () => {
  const root = tmp()
  const proj = path.join(root, 'D--Work-Claude-Demo')
  fs.mkdirSync(proj)
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(proj, `aaaaaaaa-1111-2222-3333-44444444444${i}.jsonl`), fixture())
  const cachePath = path.join(root, 'cache.json')
  const r = await analyze({ projectsDir: root, cachePath, now: Date.now() })
  assert.equal(r.stats.sessions, 3)
  assert.ok(r.findings.some((f) => f.id === 'retry-loop'))
  assert.ok(r.findings.every((f) => f.category && f.actions && f.suggestion))
  assert.ok(fs.existsSync(cachePath))
  let parsed = 0
  const r2 = await analyze({ projectsDir: root, cachePath, now: Date.now(), onProgress: (d) => (parsed = d) })
  assert.equal(r2.findings.length, r.findings.length)
  assert.equal(parsed, 3)
})
