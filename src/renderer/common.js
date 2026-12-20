'use strict'
// Shared formatting + plain-language wording for the widget and the details window.
/* exported CU */
const CU = (() => {
  const el = (tag, cls, text) => {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }

  function tokens(n) {
    if (n == null) return '–'
    if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + 'B'
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M'
    if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k'
    return String(n)
  }
  function pct(n, digits = 0) {
    if (n == null || !Number.isFinite(n)) return '–'
    if (n > 0 && n < 1 && digits === 0) return '<1%'
    return n.toFixed(digits) + '%'
  }
  function dur(ms) {
    if (ms <= 0) return 'now'
    const m = Math.round(ms / 60000)
    if (m < 60) return `${m}m`
    const h = Math.floor(m / 60)
    if (h < 24) return `${h}h ${m % 60}m`
    const d = Math.floor(h / 24)
    return `${d}d ${h % 24}h`
  }
  /** "12:20 AM" today-ish, else "Thu 7:30 AM" */
  function at(ms) {
    const d = new Date(ms)
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    return ms - Date.now() < 20 * 3600e3 && d.getDate() === new Date().getDate() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`
  }
  function ago(iso) {
    if (!iso) return ''
    const s = Math.max(0, Math.round((Date.now() - new Date(iso)) / 1000))
    if (s < 5) return 'just now'
    if (s < 60) return `${s}s ago`
    const m = Math.floor(s / 60)
    if (m < 60) return `${m}m ago`
    return `${Math.floor(m / 60)}h ago`
  }
  const windowWord = (l) => (l.kind === 'session' ? 'session' : 'week')

  /**
   * Plain-English verdict for a limit.
   *  tone: ok | warn | crit | muted
   *  short: one line for the compact widget
   *  long:  a sentence for the details window
   */
  function verdict(l) {
    const p = l.pace
    const reset = Date.parse(l.resetsAt)
    const back = Number.isFinite(reset) ? at(reset) : 'soon'
    if (l.percent >= 100 || (p && p.status === 'limit'))
      return { tone: 'crit', icon: '⛔', short: `Used up · back ${back}`, long: `You've used all of it — it's paused until the reset.` }
    if (!p) return { tone: 'muted', icon: '', short: 'No forecast available', long: 'No reset time was reported for this limit.' }
    if (!p.confident)
      return { tone: 'muted', icon: '○', short: 'Just reset · too early to tell', long: `This ${windowWord(l)} only just started, so there's not enough to predict from yet.` }
    const proj = Math.min(p.projected, 100)
    if (p.status === 'over' && p.hitsAt)
      return {
        tone: 'crit', icon: '⚠',
        short: `Will run out ~${at(p.hitsAt)}`,
        long: `At your current speed you'll run out around ${at(p.hitsAt)} — ${dur(reset - p.hitsAt)} before it resets ${back}.`
      }
    if (p.status === 'ahead')
      return {
        tone: 'warn', icon: '▲',
        short: `Running hot · ~${proj}% by reset`,
        long: `You're using it faster than time is passing. Keep this speed and you'll reach about ${proj}% by the reset — close, but it should last.`
      }
    return {
      tone: 'ok', icon: '✓',
      short: `On track · ~${proj}% by reset`,
      long: `Plenty left. At this speed you'll reach about ${proj}% by the reset.`
    }
  }

  /** "Used 56% · 65% of the week has passed" */
  function usedVsTime(l) {
    const p = l.pace
    if (!p) return `Used ${l.percent}%`
    return `Used ${l.percent}% · ${Math.round(p.elapsed * 100)}% of the ${windowWord(l)} has passed`
  }

  function resetText(l) {
    const r = Date.parse(l.resetsAt)
    if (!Number.isFinite(r)) return ''
    return `Resets in ${dur(r - Date.now())}`
  }

  function severityClass(l) {
    const v = verdict(l)
    return v.tone === 'crit' ? 'critical' : v.tone === 'warn' ? 'warning' : 'normal'
  }

  /** Bar with fill, dotted forecast ghost and the white "time passed" marker. */
  function bar(l, cls = '') {
    const p = l.pace
    const b = el('div', 'bar ' + cls)
    if (p && p.projected != null && p.projected > l.percent && l.percent < 100) {
      const ghost = el('b', 'ghost')
      ghost.style.width = Math.min(p.projected, 100) + '%'
      b.append(ghost)
    }
    const fill = el('i')
    fill.style.width = Math.max(l.percent, l.percent > 0 ? 2 : 0) + '%'
    b.append(fill)
    if (p && l.percent < 100) {
      const mark = el('span', 'mark')
      mark.style.left = (p.elapsed * 100).toFixed(1) + '%'
      b.append(mark)
      b.title = `Filled = ${l.percent}% used. White line = ${Math.round(p.elapsed * 100)}% of the ${windowWord(l)} has passed.`
    }
    b.setAttribute('role', 'meter')
    b.setAttribute('aria-label', `${l.title}: ${l.percent}% used`)
    b.setAttribute('aria-valuenow', String(l.percent))
    b.setAttribute('aria-valuemin', '0')
    b.setAttribute('aria-valuemax', '100')
    return b
  }

  const STATE = {
    'needs-you': (s) => s.message || 'Needs your input',
    tool: (s) => `Running ${s.tool || 'a tool'}`,
    working: () => 'Thinking',
    waiting: () => 'Waiting for you'
  }
  function sessionCounts(list) {
    list = list || []
    const needs = list.filter((s) => s.state === 'needs-you').length
    const busy = list.filter((s) => s.state === 'working' || s.state === 'tool').length
    return { needs, busy, waiting: list.length - busy - needs, total: list.length }
  }

  /** Session/weekly numbers came from Claude Code's status line more recently than the API. */
  const isLive = (u) => !!(u && u.liveAt && Date.parse(u.liveAt) > Date.parse(u.fetchedAt || 0))

  return { el, tokens, pct, dur, at, ago, isLive, verdict, usedVsTime, resetText, severityClass, bar, STATE, sessionCounts }
})()
