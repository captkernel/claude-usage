'use strict'
const $ = (id) => document.getElementById(id)
const { el } = CU
const NS = 'http://www.w3.org/2000/svg'
const svgEl = (tag, attrs) => {
  const n = document.createElementNS(NS, tag)
  for (const k in attrs) n.setAttribute(k, attrs[k])
  return n
}
let current = null

// ---------- limits ----------
function chart(l) {
  const wrap = el('div', 'chart')
  const pts = (l.spark && l.spark.points) || []
  const n = pts.length
  if (pts.filter((v) => v != null).length < 2) {
    wrap.append(el('div', 'empty', 'History builds up as the widget runs — check back in a few hours.'))
    return wrap
  }
  const W = 300
  const H = 70
  const x = (i) => (i / (n - 1)) * W
  const y = (v) => H - (Math.min(v, 100) / 100) * H
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' })
  for (const g of [0, 50, 100]) svg.append(svgEl('line', { class: 'grid', x1: 0, x2: W, y1: y(g), y2: y(g), 'vector-effect': 'non-scaling-stroke' }))
  // Draw contiguous runs as line + area.
  let run = []
  const flush = () => {
    if (run.length > 1) {
      const d = run.map(([i, v], k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ')
      svg.append(svgEl('path', { class: 'area', d: `${d} L${x(run[run.length - 1][0]).toFixed(1)} ${H} L${x(run[0][0]).toFixed(1)} ${H} Z` }))
      svg.append(svgEl('path', { class: 'line', d, 'vector-effect': 'non-scaling-stroke' }))
    }
    run = []
  }
  pts.forEach((v, i) => (v == null ? flush() : run.push([i, v])))
  flush()
  wrap.append(svg)
  const ax = el('div', 'axis')
  const span = l.kind === 'session' ? 'Last 24 hours' : 'Last 14 days'
  ax.append(el('span', null, span), el('span', null, '0 – 100%'), el('span', null, 'now'))
  wrap.append(ax)
  return wrap
}

function limitCard(l) {
  const v = CU.verdict(l)
  const c = el('article', `lcard ${CU.severityClass(l)}`)
  const top = el('div', 'top')
  const left = el('div')
  left.append(el('div', 't', l.title), el('div', 's', l.kind === 'session' ? 'Resets every 5 hours' : 'Resets every 7 days'))
  const big = el('div', 'big', String(l.percent))
  big.append(el('small', null, '% used'))
  top.append(left, big)
  const facts = el('div', 'facts')
  facts.append(el('div', `verdict ${v.tone}`, `${v.icon} ${v.long}`.trim()))
  facts.append(el('div', 'plain', CU.usedVsTime(l)))
  const r = Date.parse(l.resetsAt)
  if (Number.isFinite(r)) facts.append(el('div', 'plain', `Resets ${CU.at(r)} · in ${CU.dur(r - Date.now())}`))
  c.append(top, CU.bar(l), facts, chart(l))
  return c
}

// ---------- today ----------
function shareCell(p) {
  const td = el('td')
  const s = el('span', 'share')
  const mini = el('span', 'mini')
  const i = el('i')
  i.style.width = Math.max(1, Math.min(100, p)) + '%'
  mini.append(i)
  s.append(mini, el('em', null, CU.pct(p, p < 10 ? 1 : 0)))
  td.append(s)
  return td
}
function breakdownTable(table, rows) {
  table.replaceChildren()
  const head = el('tr')
  ;['', 'Tokens', '% of tokens', 'Replies', '% of replies'].forEach((h) => head.append(el('th', null, h)))
  table.append(head)
  rows.slice(0, 8).forEach((r) => {
    const tr = el('tr')
    const name = el('td', 'name', r.name)
    name.title = r.name
    tr.append(name, el('td', null, CU.tokens(r.total)), shareCell(r.share), el('td', null, r.messages.toLocaleString()), shareCell(r.replyShare))
    table.append(tr)
  })
  if (rows.length > 8) {
    const rest = rows.slice(8)
    const sum = (k) => rest.reduce((a, r) => a + r[k], 0)
    const tr = el('tr')
    tr.append(el('td', 'name muted', `${rest.length} more`), el('td', null, CU.tokens(sum('total'))), shareCell(sum('share')), el('td', null, sum('messages').toLocaleString()), shareCell(sum('replyShare')))
    table.append(tr)
  }
}

const MIX = [
  ['cacheRead', 'Re-read from cache', 'Earlier conversation, re-sent cheaply each turn', 'var(--blue)'],
  ['cacheWrite', 'Written to cache', 'New context saved for re-use', 'var(--violet)'],
  ['input', 'Fresh input', 'Uncached prompt text', 'var(--ok)'],
  ['output', 'Claude’s output', 'Replies, code and tool calls Claude wrote', 'var(--accent)']
]
function stackBar(bar, legend, items) {
  bar.replaceChildren()
  legend.replaceChildren()
  items.forEach((it) => {
    if (it.pct > 0) {
      const seg = el('i')
      seg.style.width = it.pct + '%'
      seg.style.background = it.color
      seg.title = `${it.label}: ${CU.pct(it.pct, 1)}`
      bar.append(seg)
    }
    const li = el('li')
    const sw = el('span', 'sw')
    sw.style.background = it.color
    const txt = el('span')
    txt.append(document.createTextNode(it.label))
    if (it.desc) txt.append(el('span', 'd', it.desc))
    li.append(sw, txt, el('span', 'v', it.value))
    legend.append(li)
  })
}

function renderToday(state) {
  const l = state.local
  $('today-sec').hidden = !l || !l.messages
  if (!l || !l.messages) return
  const k = $('kpis')
  k.replaceChildren()
  const kpi = (val, label, hero) => {
    const d = el('div', 'kpi' + (hero ? ' hero' : ''))
    d.append(el('b', null, val), el('span', null, label))
    k.append(d)
  }
  const w = state.todayPlan && state.todayPlan.weekly_all
  if (w) {
    const from = new Date(w.from).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    kpi(`${Math.round(w.used)}%`, w.exact ? 'of your weekly limit, used today' : `of your weekly limit since ${from}, when tracking began — full-day figures from tomorrow`, true)
  }
  kpi(CU.tokens(l.total), 'tokens processed')
  kpi(l.messages.toLocaleString(), 'replies from Claude')
  kpi(CU.tokens(l.output), `tokens written by Claude (${CU.pct((100 * l.output) / l.total, 1)})`)
  kpi(String(l.sessions), l.sessions === 1 ? 'session' : 'sessions')

  breakdownTable($('by-model'), l.models)
  breakdownTable($('by-project'), l.projects || [])
  const total = l.total || 1
  stackBar(
    $('mix'),
    $('mix-legend'),
    MIX.map(([key, label, desc, color]) => ({ label, desc, color, pct: (100 * (l.mix ? l.mix[key] : 0)) / total, value: `${CU.tokens(l.mix ? l.mix[key] : 0)} · ${CU.pct((100 * (l.mix ? l.mix[key] : 0)) / total, 1)}` }))
  )
}

// ---------- sessions ----------
function renderSessions(list) {
  list = list || []
  $('sessions-sec').hidden = !list.length
  if (!list.length) return
  const c = CU.sessionCounts(list)
  $('sessions-sub').textContent = `${c.busy} working, ${c.waiting + c.needs} waiting for you — from the last 30 minutes`
  const t = $('sessions')
  t.replaceChildren()
  const head = el('tr')
  ;['Session', 'Project', 'Status', 'Context', 'Last activity'].forEach((h) => head.append(el('th', null, h)))
  t.append(head)
  list.forEach((s) => {
    const tr = el('tr')
    const name = el('td', 'name')
    name.append(el('span', `sdot ${s.state}`), document.createTextNode(s.title || '(untitled)'))
    const m = Math.round((s.age || 0) / 60000)
    const ctx = el('td', `ctx ${s.contextLevel || ''}`, s.context ? `${s.contextLevel ? '⚠ ' : ''}${CU.tokens(s.context)}` : '–')
    if (s.contextLevel) ctx.title = 'Large conversation: /compact before a break'
    tr.append(name, el('td', null, s.project), el('td', null, CU.STATE[s.state](s)), ctx, el('td', null, m < 1 ? 'just now' : `${m} min ago`))
    t.append(tr)
  })
  // Plain explanation, only while something is large.
  const big = list.filter((s) => s.contextLevel)
  const note = $('sessions-note')
  note.hidden = !big.length
  if (big.length)
    note.textContent =
      `⚠ ${big.length === 1 ? 'One session is' : `${big.length} sessions are`} over 200k tokens of context. Every reply re-reads the whole conversation, ` +
      'and after about an hour idle all of it is re-sent at full price. Run /compact before a break, or start a fresh session for new work.'
}

// ---------- week + extra ----------
const WEEK_COLORS = ['var(--accent)', 'var(--blue)', 'var(--ok)', 'var(--violet)', 'var(--warn)']
function renderWeek(u) {
  const rows = (u && u.breakdown) || []
  $('week-sec').hidden = !rows.length
  if (!rows.length) return
  stackBar($('week-bar'), $('week-legend'), rows.map((r, i) => ({ label: r.name, color: WEEK_COLORS[i % WEEK_COLORS.length], pct: r.percent, value: CU.pct(r.percent) })))
  const ex = u.extra || {}
  $('extra').textContent = ex.enabled
    ? `Extra usage is on: ${ex.currency} ${(ex.used || 0).toFixed(2)} spent${ex.limit != null ? ` of ${ex.limit}` : ''} this month.`
    : 'Extra usage is off — when you hit a limit, Claude waits for the reset instead of charging you.'
}

// ---------- main ----------
function render(state) {
  current = state
  const u = state.usage
  $('refresh').classList.toggle('spinning', !!state.loading)
  $('refresh').textContent = state.loading ? 'Refreshing…' : 'Refresh'
  $('error').hidden = !state.error
  if (state.error) $('error').textContent = state.error.message
  $('error').classList.toggle('notice', !!(state.error && state.error.code === 'rate-limited'))
  if (u) {
    $('plan').textContent = u.plan
    const meta = $('meta')
    meta.replaceChildren()
    const who = u.account && (u.account.name || u.account.email)
    const live = CU.isLive(u)
    const at = live ? u.liveAt : u.fetchedAt
    const stale = Date.now() - new Date(at) > 15 * 60e3
    if (who) meta.append(document.createTextNode(who + ' · '))
    meta.append(stale ? el('span', 'stale', `Out of date — last updated ${CU.ago(at)}`) : document.createTextNode(`${live ? 'Live from Claude Code' : 'Updated'} ${CU.ago(at)}`))
    if (live) meta.append(document.createTextNode(` · per-model limits ${CU.ago(u.fetchedAt)}`))
    const box = $('limits')
    box.replaceChildren(...u.limits.map(limitCard))
  }
  renderToday(state)
  renderSessions(state.sessions)
  renderWeek(u)
}

$('refresh').addEventListener('click', () => window.cu.refresh(true))
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.cuDetails.close()
  if (e.key === 'F5' || (e.ctrlKey && e.key.toLowerCase() === 'r')) {
    e.preventDefault()
    window.cu.refresh(true)
  }
})
setInterval(() => current && render(current), 30000)
window.cu.onUpdate(render)
window.cu.get().then(({ state }) => render(state))
