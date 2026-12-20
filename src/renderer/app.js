'use strict'
// Compact widget: high-level only. Any click opens the details window.
const $ = (id) => document.getElementById(id)
const { el } = CU

let current = null
let pinned = false

function limitRow(l, secondary) {
  const v = CU.verdict(l)
  const n = el('div', `limit ${secondary ? 'secondary' : 'primary'} ${CU.severityClass(l)}`)
  const row = el('div', 'row')
  row.append(el('div', 'title', l.title.replace('Current session', 'Session (5 h)').replace('Weekly · all models', 'This week · all models')))
  const pct = el('div', 'pct', String(l.percent))
  pct.append(el('small', null, '%'))
  row.append(pct)
  const line = el('div', 'verdict-line')
  line.append(el('span', `verdict ${v.tone}`, `${v.icon} ${v.short}`.trim()))
  if (l.percent < 100) line.append(el('span', 'reset', CU.resetText(l)))
  n.append(row, CU.bar(l), line)
  return n
}

function render(state) {
  current = state
  const u = state.usage
  $('btn-refresh').classList.toggle('spinning', !!state.loading)
  const err = $('error')
  err.hidden = !state.error
  if (state.error) err.textContent = state.error.message
  // Being asked to slow down isn't a failure: the last reading is still on screen.
  err.classList.toggle('notice', !!(state.error && state.error.code === 'rate-limited'))

  if (u) {
    $('plan').textContent = u.plan || 'Claude'
    const box = $('limits')
    box.replaceChildren()
    const primary = u.limits.filter((l) => l.kind === 'session' || l.kind === 'weekly_all')
    primary.forEach((l) => box.append(limitRow(l, false)))
    u.limits.filter((l) => !primary.includes(l)).forEach((l) => box.append(limitRow(l, true)))
  } else if (!$('limits').childElementCount) {
    $('limits').append(el('div', 'loading', 'Loading your limits…'))
  }

  // Sessions — one line
  const c = CU.sessionCounts(state.sessions)
  const ss = $('sum-sessions')
  ss.hidden = !c.total
  ss.replaceChildren()
  if (c.total) {
    ss.append(el('span', 'lbl', 'Live'))
    const parts = el('span', 'val')
    const bit = (n, cls, text) => {
      if (!n) return
      if (parts.childElementCount) parts.append(document.createTextNode('  '))
      const s = el('span', 'sbit')
      s.append(el('span', `sdot ${cls}`), document.createTextNode(`${n} ${text}`))
      parts.append(s)
    }
    bit(c.needs, 'needs-you', 'need you')
    bit(c.busy, 'working', 'working')
    bit(c.waiting, 'waiting', 'waiting for you')
    ss.append(parts)
  }

  // Large context — one line, only while a live session is over 200k tokens
  const cw = state.contextWarning
  const sc = $('sum-context')
  sc.hidden = !cw
  sc.replaceChildren()
  if (cw) {
    sc.className = `sumrow ctxrow ${cw.level}`
    sc.title = 'Every reply re-reads the whole conversation, and after an hour idle it is all re-sent at full price.'
    sc.append(el('span', 'lbl', 'Big'))
    const val = el('span', 'val')
    val.append(el('span', 'ctx-what', `⚠ ${cw.text}`), el('span', 'ctx-advice', cw.advice))
    sc.append(val)
  }

  // Today — one line
  const l = state.local
  const st = $('sum-today')
  st.hidden = !l || !l.messages
  st.replaceChildren()
  if (l && l.messages) {
    st.append(el('span', 'lbl', 'Today'))
    const w = state.todayPlan && state.todayPlan.weekly_all
    const bits = []
    if (w && w.exact) bits.push(`${Math.round(w.used)}% of your week`)
    bits.push(`${l.messages.toLocaleString()} replies`, `${CU.tokens(l.total)} tokens`)
    st.append(el('span', 'val', bits.join(' · ')))
  }

  // New learnings — one line; opens straight to the Learnings tab
  const n = state.newLearnings || 0
  const sl = $('sum-learn')
  sl.hidden = !n
  sl.replaceChildren()
  if (n) sl.append(el('span', 'lbl', 'Learn'), el('span', 'val', `${n} new learning${n === 1 ? '' : 's'} from your usage ›`))

  renderMeta()
  fit()
}

$('sum-learn').addEventListener('click', (e) => {
  e.stopPropagation()
  window.cuDetails.open('learnings')
})

function renderMeta() {
  const u = current && current.usage
  const meta = $('meta')
  meta.replaceChildren()
  if (!u) {
    meta.textContent = current && current.error ? 'Not connected' : 'Connecting to your Claude account…'
    return
  }
  const live = CU.isLive(u)
  const at = live ? u.liveAt : u.fetchedAt
  const stale = Date.now() - new Date(at) > 15 * 60e3
  document.body.classList.toggle('is-stale', stale)
  const who = u.account && (u.account.name || u.account.email)
  if (who) meta.append(document.createTextNode(who + ' · '))
  meta.append(stale ? el('span', 'stale', `Out of date — last updated ${CU.ago(at)}`) : document.createTextNode(`${live ? 'Live from Claude Code' : 'Updated'} ${CU.ago(at)}`))
  if (current.healing) meta.append(document.createTextNode(' · renewing login…'))
  if (!live && current.nextCheckAt && !current.error && current.nextCheckAt > Date.now())
    meta.append(document.createTextNode(` · next check in ${CU.dur(current.nextCheckAt - Date.now())}`))
  if (current.hotkey && !current.hotkey.ok) meta.append(document.createTextNode(' · Ctrl+Alt+W taken'))
}

setInterval(() => current && render(current), 30000)

let lastH = 0
function fit() {
  requestAnimationFrame(() => {
    const h = Math.ceil($('panel').scrollHeight)
    if (h && h !== lastH) {
      lastH = h
      window.cu.setHeight(h)
    }
  })
}

function setPinUi(p) {
  pinned = p
  $('btn-pin').setAttribute('aria-pressed', String(p))
  $('btn-pin').title = p ? 'Unpin (hide when clicking away)' : 'Pin as desktop widget'
}

$('btn-refresh').addEventListener('click', (e) => {
  e.stopPropagation()
  window.cu.refresh(true)
})
$('btn-close').addEventListener('click', (e) => {
  e.stopPropagation()
  window.cu.hide()
})
$('btn-pin').addEventListener('click', (e) => {
  e.stopPropagation()
  setPinUi(!pinned)
  window.cu.pin(pinned)
})
// Click anywhere on the widget → details. (Dragging uses the header area.)
$('panel').addEventListener('click', (e) => {
  if (e.target.closest('.actions')) return
  window.cuDetails.open()
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.cu.hide()
  if (e.key === 'Enter') window.cuDetails.open()
  if (e.key === 'F5' || (e.ctrlKey && e.key.toLowerCase() === 'r')) {
    e.preventDefault()
    window.cu.refresh(true)
  }
})

window.cu.onUpdate(render)
window.cu.onPinned(setPinUi)
window.cu.get().then(({ state, pinned: p }) => {
  setPinUi(p)
  render(state)
})
