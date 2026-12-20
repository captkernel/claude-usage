// Builds fixture.js from YOUR local app state so details.html can be rendered headless.
// fixture.js holds real usage data: it is git-ignored, never commit it.
const fs = require('fs'), path = require('path') // run from this folder
const ROOT = path.join(__dirname, '..', '..', 'src')
const { paceFor } = require(ROOT + '/pace')
const { History, seriesKey, sparkline, usedSince } = require(ROOT + '/history')
const { LocalActivity, startOfLocalDay } = require(ROOT + '/local')
const UD = path.join(process.env.APPDATA, 'Claude Usage')
const read = (f) => JSON.parse(fs.readFileSync(path.join(UD, f), 'utf8'))
;(async () => {
  const now = Date.now()
  const h = new History(path.join(UD, 'history.json'))
  const u = { ...read('last-usage.json'), account: null } // keep your name/email out of screenshots
  const limits = u.limits.map((l) => {
    const span = l.kind === 'session' ? 864e5 : 14 * 864e5
    const s = h.series(seriesKey(l), now - span)
    return { ...l, pace: paceFor(l, now, s), spark: { points: sparkline(s, now - span, now, l.kind === 'session' ? 48 : 56) } }
  })
  const local = await new LocalActivity().refresh()
  const ctx = require(ROOT + '/context')
  const sessions = [
    { id: 'a', title: 'Add dark mode toggle', project: 'web-app', state: 'tool', tool: 'PowerShell', age: 5000, context: 84000 },
    { id: 'b', title: 'Refactor API client', project: 'api-server', state: 'waiting', age: 240000, context: 231000 },
    { id: 'c', title: 'Write release notes', project: 'docs', state: 'waiting', age: 600000, context: 451336 }
  ].map((s) => ({ ...s, contextLevel: ctx.level(s.context) }))
  const state = { usage: { ...u, limits, fetchedAt: new Date(now - 20000).toISOString() }, local, sessions,
    contextWarning: ctx.summary(process.argv.includes('--one') ? sessions.filter((s) => s.id !== 'b') : sessions),
    todayPlan: { weekly_all: usedSince(h.series('weekly_all', startOfLocalDay() - 72e5), startOfLocalDay()) } }
  const lr = read('learnings-last.json')
  const learn = { status: 'idle', result: { ...lr, findings: lr.findings.map((f) => ({ ...f, status: 'new', seen: true })) } }
  fs.writeFileSync(path.join(__dirname, 'fixture.js'), `window.__STATE=${JSON.stringify(state)};window.__LEARN=${JSON.stringify(learn)};`)
  console.log('fixture ok', limits.length, 'limits', learn.result.findings.length, 'findings')
})()
