// Claude Usage — Windows tray widget for live Claude plan usage.
//
// Backend architecture (all in this one main process, no extra services):
//  ┌ Scheduler ─ adaptive timer → fetchUsage() (free endpoint, 0 model tokens)
//  │              3 min visible · 5 min while Claude Code is busy · 10 min normal ·
//  │              30 min idle · next reset · ALL calls (clicks too) via Budget: 60 s gap, 15/h, 429 back-off ·
//  │              skips the call entirely when the token is known-expired.
//  ├ Healer ──── renews an expired login via Claude Code (0 → ~655 Haiku tokens)
//  ├ History ─── 10-min buckets, 14 days → pace (recent rate) + sparklines
//  ├ Alerts ──── pure evaluate() on each fresh reading → Windows toasts
//  └ Watcher ─── fs.watch on ~/.claude/projects (event-driven, no polling):
//                 • LocalActivity reads only appended bytes (today's tokens)
//                 • SessionTracker reads the last 64 KB → live session state
//                 • optional Notification http-hook → "needs you"
'use strict'
const { app, BrowserWindow, Tray, Menu, nativeImage, globalShortcut, ipcMain, screen, shell, Notification, powerMonitor } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const http = require('node:http')
const { fetchUsage } = require('./usage')
const { LocalActivity, startOfLocalDay } = require('./local')
const { ringBitmap } = require('./trayIcon')
const { paceFor } = require('./pace')
const { History, seriesKey, sparkline, usedSince } = require('./history')
const alerts = require('./alerts')
const { Healer } = require('./heal')
const { Budget } = require('./budget')
const statusline = require('./statusline')
const { SessionTracker } = require('./sessions')
const hookConfig = require('./hookConfig')
const contextWarn = require('./context')
const { Worker } = require('node:worker_threads')
const { clipboard } = require('electron')
const learnActions = require('./insights/actions')
const { explain } = require('./insights/explain')

const HOTKEY = 'CommandOrControl+Alt+W'
const WIDTH = 360
const USAGE_PAGE = 'https://claude.ai/settings/usage'
const HOOK_PORT = 47615
const PROJECTS = path.join(require('node:os').homedir(), '.claude', 'projects')
const MIN_GAP_MS = 60_000
const MIN = 60e3

process.on('uncaughtException', (e) => log('uncaught', e && e.stack))
process.on('unhandledRejection', (e) => log('unhandled', e && e.stack))

function log(...a) {
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'claude-usage.log'), `[${new Date().toISOString()}] ${a.join(' ')}\n`)
  } catch {
    /* ignore */
  }
}

// ---------- settings ----------
const ud = (f) => path.join(app.getPath('userData'), f)
let cfg = { position: null, pinned: false, launchOnStartup: true, notifications: true, selfHeal: true }
function readJson(f, fallback) {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return fallback
  }
}
function writeJson(f, v) {
  try {
    fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 2))
    fs.renameSync(f + '.tmp', f)
  } catch (e) {
    log('writeJson', f, e.message)
  }
}
const saveSettings = () => writeJson(ud('settings.json'), cfg)

// ---------- state ----------
let local, history, healer, sessions
let alertState = null
let state = { usage: null, local: null, sessions: [], error: null, loading: false, healing: false, hotkey: { accelerator: 'Ctrl+Alt+W', ok: false }, hookEnabled: false }
let account = null
let lastFetch = 0
let lastOk = 0
let inflight = null
let budget = null
let pollTimer = null

function push() {
  // How much of each plan limit today's work consumed (from local history — free).
  if (history) {
    const midnight = startOfLocalDay()
    const t = {}
    for (const key of ['weekly_all', 'session']) t[key] = usedSince(history.series(key, midnight - 2 * 3600e3), midnight)
    state.todayPlan = t
  }
  for (const w of [win, details]) if (w && !w.isDestroyed()) w.webContents.send('usage:update', state)
  updateTray()
}

/** Attach pace + sparkline to each limit (history is local → free). */
function enrich(usage, now = Date.now()) {
  if (!usage) return usage
  const limits = usage.limits.map((l) => {
    const key = seriesKey(l)
    const span = l.kind === 'session' ? 24 * 3600e3 : 14 * 24 * 3600e3
    const series = history.series(key, now - span)
    return {
      ...l,
      pace: paceFor(l, now, series),
      spark: { from: now - span, to: now, points: sparkline(series, now - span, now, l.kind === 'session' ? 48 : 56) }
    }
  })
  return { ...usage, limits, headline: limits.find((l) => l.key === (usage.headline && usage.headline.key)) || usage.headline }
}

/**
 * Fetch fresh usage — if the request budget allows it. Nothing bypasses the budget
 * (clicks included); when it says no, the widget keeps showing the last reading and
 * says when the next check will happen. reason: 'user'|'timer'|'boot'|'unlock'|'resume'|'heal'
 */
async function refresh(reason = 'timer') {
  const now = Date.now()
  if (inflight) return inflight
  const gate = budget.check(now)
  // The one retry right after a login self-heal may skip the 60 s gap — nothing else.
  if (!gate.ok && !(reason === 'heal' && gate.reason === 'too-soon')) {
    state.nextCheckAt = gate.until
    if (reason === 'user') push()
    schedule()
    return state
  }
  budget.record(now)
  lastFetch = now
  state = { ...state, loading: true, nextCheckAt: null }
  push()
  inflight = (async () => {
    // Known-expired token → don't waste a call on a guaranteed 401; heal first.
    if (healer.needed()) await tryHeal(reason === 'user')
    try {
      const u = await fetchUsage({ withProfile: !account })
      if (u.account) account = u.account
      apiUsage = { ...u, account }
      history.record(u.limits)
      state.usage = enrich(withFeed(apiUsage))
      state.error = null
      lastOk = Date.now()
      writeJson(ud('last-usage.json'), { ...u, account }) // shown (as stale) after a restart
      budget.success()
      runAlerts(state.usage.limits)
    } catch (e) {
      const code = e && e.code
      state.error = { code: code || 'network', message: code ? e.message : 'Offline or Anthropic unreachable.' }
      if (code === 'rate-limited') {
        const until = budget.rateLimited()
        state.nextCheckAt = until
        const t = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
        state.error.message = state.usage
          ? `Anthropic asked us to check less often. Showing the reading from ${t(Date.parse(state.usage.fetchedAt))}; next check ${t(until)}.`
          : `Anthropic asked us to check less often. Next check ${t(until)}.`
      }
      if (code === 'auth') {
        const r = await tryHeal(true)
        if (r && r.healed) {
          inflight = null
          return refresh('heal')
        }
      }
      log('fetch failed', code, e && e.message)
    }
    state.loading = false
    push()
    return state
  })().finally(() => {
    inflight = null
    schedule()
  })
  return inflight
}

async function tryHeal(urgent) {
  if (!cfg.selfHeal) return null
  // Background heals are rarer: only if nobody has looked for a while is it worth tokens.
  if (!urgent && Date.now() - healer.last < 3 * 3600e3 && healer.last) return null
  state.healing = true
  push()
  const r = await healer.heal()
  state.healing = false
  if (!r.healed && state.error && state.error.code === 'auth') state.error.message = 'Login expired — open Claude Code once (auto-renew ' + (r.reason || 'failed') + ').'
  return r
}

// ---------- free feed from Claude Code's status line (opt-in) ----------
let apiUsage = null // last reading from the API (the base we overlay onto)
let feed = null // { data: {session, weekly}, at: ms }
let feedMtime = 0
const FEED_FRESH_MS = 3 * MIN
const feedFile = () => ud('statusline.json')
const feedFresh = (now = Date.now()) => !!(feed && now - feed.at < FEED_FRESH_MS)

/** API usage with the newer status-line numbers laid over session + weekly. */
function withFeed(base) {
  if (!base || !feed || !feedFresh()) return base
  if (feed.at <= Date.parse(base.fetchedAt || 0)) return base
  return statusline.merge(base, feed.data, feed.at)
}

/** One stat() every 10 s; only re-reads when Claude Code has written something new. */
function pollFeed() {
  let st
  try {
    st = fs.statSync(feedFile())
  } catch {
    return
  }
  if (st.mtimeMs === feedMtime) return
  feedMtime = st.mtimeMs
  let text
  try {
    text = fs.readFileSync(feedFile(), 'utf8')
  } catch {
    return
  }
  const data = statusline.parseFeed(text)
  if (!data) return
  const changed = !feed || JSON.stringify(feed.data) !== JSON.stringify(data)
  feed = { data, at: st.mtimeMs }
  if (!apiUsage) return
  const merged = withFeed(apiUsage)
  state.usage = enrich(merged)
  lastOk = Math.max(lastOk, feed.at)
  if (changed) {
    history.record(merged.limits)
    runAlerts(state.usage.limits)
  }
  throttledPush()
}

// ---------- adaptive scheduler ----------
function nextDelay(now = Date.now()) {
  const visible = (win && !win.isDestroyed() && win.isVisible()) || (details && !details.isDestroyed() && details.isVisible() && !details.isMinimized())
  const busy = state.sessions.some((s) => s.state === 'working' || s.state === 'tool')
  let idle = 0
  try {
    idle = powerMonitor.getSystemIdleTime()
  } catch {
    /* */
  }
  // Usage percentages move slowly (whole-percent steps), so a few checks an hour is
  // plenty — and keeps us far below Anthropic's undocumented limit.
  let d = visible ? 3 * MIN : busy ? 5 * MIN : idle > 600 ? 30 * MIN : 10 * MIN
  // Token known-expired and nobody looking → stop polling (heal happens on open).
  if (!visible && healer && healer.needed() && healer.last && now - healer.last < 3 * 3600e3) d = 30 * MIN
  // Snap to the next reset so reset toasts + fresh numbers arrive on time.
  const resets = ((state.usage && state.usage.limits) || []).map((l) => Date.parse(l.resetsAt)).filter((t) => t > now)
  const soonest = Math.min(...resets)
  if (Number.isFinite(soonest) && soonest + 20e3 - now < d) d = Math.max(MIN_GAP_MS, soonest + 20e3 - now)
  // Claude Code's status line is feeding us session + weekly for free → the API is
  // only needed for per-model limits and the weekly breakdown.
  if (feedFresh(now)) d = Math.max(d, 30 * MIN)
  // Never schedule before the budget would allow a call.
  return Math.max(d, budget.nextAllowed(now) - now + 1000)
}
function schedule() {
  clearTimeout(pollTimer)
  pollTimer = setTimeout(() => void refresh('timer'), nextDelay())
}

// ---------- alerts ----------
function runAlerts(limits) {
  const r = alerts.evaluate(limits, alertState)
  alertState = r.state
  writeJson(ud('alerts.json'), alertState)
  if (!cfg.notifications || !Notification.isSupported()) return
  for (const n of r.notes) {
    const note = new Notification({ title: n.title, body: n.body, silent: n.tag === 'reset' })
    note.on('click', show)
    note.show()
    log('notify', n.tag, n.title)
  }
}

// ---------- large-context warnings (once per session per level) ----------
let contextAlertState = null
const bootAt = Date.now()
function runContextAlerts(list) {
  // Sessions that were already large when the app started are recorded, not announced.
  const r = contextWarn.evaluate(list, contextAlertState, { quiet: Date.now() - bootAt < 60e3 })
  contextAlertState = r.state
  if (!cfg.notifications || !Notification.isSupported()) return
  for (const n of r.notes) {
    const note = new Notification({ title: n.title, body: n.body })
    note.on('click', show)
    note.show()
    log('notify', n.tag, n.title)
  }
}

// ---------- transcript watcher (event-driven, no polling) ----------
function startWatcher() {
  const pending = new Map()
  const handle = (file) => {
    pending.delete(file)
    let mtime = Date.now()
    try {
      mtime = fs.statSync(file).mtimeMs
    } catch {
      return
    }
    void sessions.update(file, mtime)
    void local.touch(file).then((s) => {
      state.local = s
      throttledPush()
    })
  }
  try {
    const w = fs.watch(PROJECTS, { recursive: true }, (_ev, name) => {
      if (!name || !name.endsWith('.jsonl')) return
      const file = path.join(PROJECTS, name)
      clearTimeout(pending.get(file))
      pending.set(file, setTimeout(() => handle(file), 400))
    })
    w.on('error', (e) => log('watch error', e.message))
  } catch (e) {
    log('watch failed', e.message)
  }
  // Seed sessions from files touched in the last 30 min, and re-scan as a safety net.
  const seed = async () => {
    const files = await local.listFiles(PROJECTS, Date.now() - 30 * MIN)
    for (const f of files) {
      try {
        await sessions.update(f.p, fs.statSync(f.p).mtimeMs)
      } catch {
        /* */
      }
    }
  }
  void seed()
  setInterval(() => {
    void local.refresh().then((s) => {
      state.local = s
    })
    state.sessions = sessions.list() // expire stale sessions even with no file events
    state.contextWarning = contextWarn.summary(state.sessions)
    throttledPush()
  }, 5 * MIN)
}
let pushT = null
function throttledPush() {
  if (pushT) return
  pushT = setTimeout(() => {
    pushT = null
    push()
  }, 1000)
}

// ---------- optional Notification hook receiver ----------
function startHookServer() {
  const srv = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/hook') {
      res.writeHead(404).end()
      return
    }
    let body = ''
    req.on('data', (c) => {
      body += c
      if (body.length > 1e6) req.destroy()
    })
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
      try {
        const d = JSON.parse(body)
        if (d.hook_event_name === 'Notification') sessions.flag(d.session_id, d.notification_type, d.message)
      } catch {
        /* ignore */
      }
    })
  })
  srv.on('error', (e) => log('hook server', e.message))
  srv.listen(HOOK_PORT, '127.0.0.1')
}

// ---------- main window ----------
let win = null
let lastShownAt = 0
let quitting = false
let height = 560

function createWindow() {
  win = new BrowserWindow({
    width: WIDTH, height, show: false, frame: false, transparent: false,
    backgroundMaterial: 'acrylic', backgroundColor: '#00000000',
    resizable: false, maximizable: false, minimizable: false, skipTaskbar: true,
    alwaysOnTop: !cfg.pinned, roundedCorners: true, title: 'Claude Usage',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.on('blur', () => {
    if (cfg.pinned || Date.now() - lastShownAt < 300) return
    if (!win.webContents.isDevToolsOpened()) win.hide()
  })
  win.on('hide', schedule)
  let moveTimer = null
  win.on('moved', () => {
    clearTimeout(moveTimer)
    moveTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return
      const [x, y] = win.getPosition()
      cfg.position = { x, y }
      saveSettings()
    }, 400)
  })
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault()
      win.hide()
    }
  })
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'))
}

function clampInto(x, y, w, h, anchor) {
  const wa = screen.getDisplayNearestPoint(anchor).workArea
  return {
    x: Math.round(Math.max(wa.x, Math.min(x, wa.x + wa.width - w))),
    y: Math.round(Math.max(wa.y, Math.min(y, wa.y + wa.height - h)))
  }
}
function position() {
  const saved = cfg.position
  const anchor = saved || screen.getCursorScreenPoint()
  const wa = screen.getDisplayNearestPoint(anchor).workArea
  const p = clampInto(saved ? saved.x : wa.x + wa.width - WIDTH - 12, saved ? saved.y : wa.y + wa.height - height - 12, WIDTH, height, anchor)
  win.setPosition(p.x, p.y)
}
function show() {
  if (!win || win.isDestroyed()) createWindow()
  position()
  lastShownAt = Date.now()
  win.show()
  win.focus()
  void refresh('user')
}
function toggle() {
  if (win && win.isVisible() && (win.isFocused() || !cfg.pinned)) win.hide()
  else show()
}
function setPinned(p) {
  cfg.pinned = !!p
  saveSettings()
  if (win && !win.isDestroyed()) {
    win.setAlwaysOnTop(!cfg.pinned)
    win.webContents.send('usage:pinned', cfg.pinned)
  }
  buildMenu()
}

// ---------- learnings (analysis is automatic & local; APPLYING is never automatic) ----------
let learnState = null
let learnings = { status: 'idle', progress: null, result: null, error: null }
let learnWorker = null

function learningsView() {
  const r = learnings.result
  const items = r
    ? r.findings.map((f) => {
        const st = learnState.get(f.id)
        return { ...f, status: st.status || 'new', appliedAction: st.appliedAction, explanation: st.explanation || null, seen: learnState.data.seen.includes(f.id) }
      })
    : []
  const kindRank = { rule: 0, habit: 1, info: 2 }
  items.sort((a, b) => kindRank[a.suggestion.kind] - kindRank[b.suggestion.kind] || (b.tokens || 0) - (a.tokens || 0))
  return { ...learnings, result: r ? { ...r, findings: items } : null }
}
function newLearningsCount() {
  const v = learningsView()
  return v.result ? v.result.findings.filter((f) => f.status === 'new' && !f.seen).length : 0
}
function pushLearnings() {
  state.newLearnings = newLearningsCount()
  if (details && !details.isDestroyed()) details.webContents.send('learnings:update', learningsView())
  throttledPush()
}

function runAnalysis(reason) {
  if (learnWorker) return
  learnings = { ...learnings, status: 'running', progress: { done: 0, total: 0 }, error: null }
  pushLearnings()
  const usage = (state.usage && state.usage.limits) || []
  learnWorker = new Worker(path.join(__dirname, 'insights', 'worker.js'), {
    workerData: { projectsDir: PROJECTS, cachePath: ud('insights-cache.json'), usage: JSON.parse(JSON.stringify(usage)), samples: history.samples, windowDays: 14 }
  })
  learnWorker.on('message', (m) => {
    if (m.type === 'progress') {
      learnings.progress = { done: m.done, total: m.total }
      pushLearnings()
    } else if (m.type === 'done') {
      learnings = { status: 'idle', progress: null, result: m.result, error: null }
      writeJson(ud('learnings-last.json'), m.result)
      log('learnings: analysed', m.result.stats.files, 'files,', m.result.findings.length, 'findings (' + reason + ')')
      pushLearnings()
    } else if (m.type === 'error') {
      learnings = { ...learnings, status: 'idle', error: m.message.split('\n')[0] }
      pushLearnings()
    }
  })
  learnWorker.on('exit', () => {
    learnWorker = null
    if (learnings.status === 'running') {
      learnings.status = 'idle'
      pushLearnings()
    }
  })
}
function findFinding(id) {
  return learnings.result && learnings.result.findings.find((f) => f.id === id)
}
/** Action by index, or 'ai' = the rule Claude suggested in an explanation. */
function actionFor(f, which) {
  if (which === 'ai') {
    const ex = learnState.get(f.id).explanation
    if (!ex || !ex.rule) return null
    return { kind: 'claude-md-line', label: 'Add Claude’s rule to workspace CLAUDE.md', file: path.join(learningsWorkspace(), 'CLAUDE.md'), line: ex.rule.replace(/\s+/g, ' ').trim() }
  }
  return f.actions[which] || null
}
function learningsWorkspace() {
  return (learnings.result && learnings.result.stats.workspace) || require('node:os').homedir()
}

// ---------- details window (opened by clicking the widget) ----------
let details = null
// onShown runs once the details window is actually up and focused — only then may the
// compact widget hide, or Windows hands focus to another app and details opens behind it.
function openDetails(onShown = () => {}) {
  if (details && !details.isDestroyed()) {
    if (details.isMinimized()) details.restore()
    details.show()
    details.focus()
    onShown()
    return
  }
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const w = Math.min(980, wa.width - 40)
  const h = Math.min(860, wa.height - 40)
  details = new BrowserWindow({
    width: w, height: h, minWidth: 560, minHeight: 480,
    x: Math.round(wa.x + (wa.width - w) / 2), y: Math.round(wa.y + (wa.height - h) / 2),
    title: 'Claude Usage — Details', backgroundColor: '#141210', autoHideMenuBar: true, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  })
  details.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  details.loadFile(path.join(__dirname, 'renderer', 'details.html'))
  details.once('ready-to-show', () => {
    details.show()
    details.focus()
    onShown()
  })
  details.on('focus', () => void refresh('user'))
  details.on('closed', () => {
    details = null
    schedule()
  })
}

// ---------- tray ----------
let tray = null
function updateTray() {
  if (!tray) return
  const u = state.usage
  const h = u && u.headline
  const stale = !lastOk || Date.now() - lastOk > 20 * MIN
  const scale = screen.getPrimaryDisplay().scaleFactor || 1
  const size = Math.round(16 * scale)
  const sev = h && (h.severity !== 'normal' ? h.severity : h.pace && (h.pace.status === 'over' || h.pace.status === 'ahead') ? 'warning' : 'normal')
  tray.setImage(nativeImage.createFromBitmap(ringBitmap(size, h && !stale ? h.percent : null, sev), { width: size, height: size, scaleFactor: scale }))
  let tip = 'Claude Usage — Ctrl+Alt+W'
  if (u) {
    const s = u.limits.find((l) => l.kind === 'session')
    const w = u.limits.find((l) => l.kind === 'weekly_all')
    const fc = w && w.pace && w.pace.projected != null ? ` → ~${Math.min(w.pace.projected, 999)}%` : ''
    tip = `Claude ${u.plan}${stale ? ' (stale)' : ''}\nSession ${s ? s.percent : '–'}% · Week ${w ? w.percent : '–'}%${fc}`
    const busy = state.sessions.filter((x) => x.state !== 'waiting').length
    if (state.sessions.length) tip += `\n${busy} working · ${state.sessions.length - busy} your turn`
  } else if (state.error) tip = `Claude Usage — ${state.error.message}`
  tray.setToolTip(tip.slice(0, 127))
}
function buildMenu() {
  if (!tray) return
  const toggleItem = (label, key, after) => ({
    label, type: 'checkbox', checked: !!cfg[key],
    click: (m) => {
      cfg[key] = m.checked
      saveSettings()
      if (after) after()
    }
  })
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open  (Ctrl+Alt+W)', click: show },
    { label: 'Details…', click: () => openDetails() },
    {
      label: 'Learnings…',
      click: () => openDetails(() => details && !details.isDestroyed() && details.webContents.send('details:tab', 'learnings'))
    },
    { label: 'Refresh now', click: () => void refresh('user') },
    { label: 'Open usage page on claude.ai', click: () => shell.openExternal(USAGE_PAGE) },
    { type: 'separator' },
    { label: 'Pin as desktop widget', type: 'checkbox', checked: cfg.pinned, click: (m) => setPinned(m.checked) },
    toggleItem('Usage notifications', 'notifications'),
    {
      label: 'Free live numbers from Claude Code (adds 1 line to your status line)',
      type: 'checkbox',
      checked: state.feedEnabled,
      click: (m) => {
        try {
          const script = statusline.set(m.checked, feedFile(), ud('backups'))
          log('statusline feed', m.checked ? 'on' : 'off', script)
        } catch (e) {
          log('statusline feed failed', e.message)
          if (Notification.isSupported()) new Notification({ title: 'Couldn’t change the status line', body: e.message }).show()
        }
        state.feedEnabled = statusline.isEnabled()
        if (!state.feedEnabled) feed = null
        buildMenu()
        schedule()
      }
    },
    toggleItem('Auto-renew expired login (≈655 Haiku tokens, max 6/day)', 'selfHeal'),
    {
      label: "\"Needs you\" alerts (adds a Claude Code hook)", type: 'checkbox', checked: state.hookEnabled,
      click: (m) => {
        try {
          hookConfig.set(m.checked, `http://127.0.0.1:${HOOK_PORT}/hook`)
        } catch (e) {
          log('hook config', e.message)
        }
        state.hookEnabled = hookConfig.isEnabled(`http://127.0.0.1:${HOOK_PORT}/hook`)
        buildMenu()
      }
    },
    toggleItem('Start with Windows', 'launchOnStartup', applyLogin),
    { type: 'separator' },
    { label: 'Quit Claude Usage', click: () => { quitting = true; app.quit() } }
  ]))
}
function applyLogin() {
  if (!app.isPackaged) return
  app.setLoginItemSettings({ openAtLogin: cfg.launchOnStartup, args: ['--hidden'] })
}
/** Windows only shows toasts for an AUMID that has a Start Menu shortcut. */
function ensureShortcut() {
  if (!app.isPackaged) return
  const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Claude Usage.lnk')
  try {
    if (!fs.existsSync(lnk)) shell.writeShortcutLink(lnk, 'create', { target: process.execPath, appUserModelId: 'com.captkernel.claudeusage', description: 'Claude plan usage widget (Ctrl+Alt+W)' })
  } catch (e) {
    log('shortcut', e.message)
  }
}

// ---------- hotkey ----------
function registerHotkey(attempt = 0) {
  let ok = false
  try {
    ok = globalShortcut.register(HOTKEY, toggle) && globalShortcut.isRegistered(HOTKEY)
  } catch (e) {
    log('hotkey threw', e.message)
  }
  state.hotkey = { accelerator: 'Ctrl+Alt+W', ok }
  if (!ok && attempt < 6) setTimeout(() => registerHotkey(attempt + 1), [1, 2, 5, 10, 30, 60][attempt] * 1000)
  if (!ok) log('hotkey unavailable, attempt', attempt)
}

// ---------- boot ----------
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', show)
  app.setAppUserModelId('com.captkernel.claudeusage')
  app.whenReady().then(() => {
    cfg = { ...cfg, ...readJson(ud('settings.json'), {}) }
    alertState = readJson(ud('alerts.json'), null)
    history = new History(ud('history.json'))
    budget = new Budget(ud('request-budget.json'))
    lastFetch = budget.last
    // Show the last good reading straight away (it says how old it is) instead of a
    // blank "Connecting…" if the first fetch is slow, offline or rate-limited.
    const last = readJson(ud('last-usage.json'), null)
    if (last && Array.isArray(last.limits)) {
      account = last.account || null
      apiUsage = last
      state.usage = enrich(last)
    }
    local = new LocalActivity(PROJECTS)
    healer = new Healer({ log })
    sessions = new SessionTracker()
    learnState = new learnActions.LearningState(ud('learnings-state.json'))
    const lastRun = readJson(ud('learnings-last.json'), null)
    if (lastRun && lastRun.findings) learnings.result = lastRun
    // Analysis is local and cheap; refresh it in the background (never applies anything).
    setTimeout(() => runAnalysis('boot'), 60e3)
    setInterval(() => runAnalysis('interval'), 6 * 3600e3)
    sessions.onChange = (list) => {
      const wasBusy = state.sessions.some((s) => s.state !== 'waiting')
      state.sessions = list
      state.contextWarning = contextWarn.summary(list)
      runContextAlerts(list)
      throttledPush()
      // Claude Code just started working → usage will move; tighten the schedule.
      if (!wasBusy && list.some((s) => s.state !== 'waiting')) schedule()
    }
    try {
      state.hookEnabled = hookConfig.isEnabled(`http://127.0.0.1:${HOOK_PORT}/hook`)
    } catch {
      /* */
    }

    ipcMain.handle('usage:get', () => ({ state, pinned: cfg.pinned }))
    ipcMain.handle('usage:refresh', () => refresh('user'))
    ipcMain.on('win:height', (_e, h) => {
      const n = Math.round(Number(h))
      if (!win || !Number.isFinite(n)) return
      height = Math.max(200, Math.min(n, 1000))
      const [x, y] = win.getPosition()
      const wa = screen.getDisplayNearestPoint({ x, y }).workArea
      win.setBounds({ x, y: Math.max(wa.y, Math.min(y, wa.y + wa.height - height)), width: WIDTH, height })
    })
    ipcMain.on('win:hide', () => win && win.hide())
    ipcMain.on('win:pin', (_e, p) => setPinned(p))
    ipcMain.on('open:usage-page', () => shell.openExternal(USAGE_PAGE))
    ipcMain.on('details:open', (_e, tab) => {
      openDetails(() => {
        if (win && !win.isDestroyed() && !cfg.pinned) win.hide()
        if (tab === 'learnings' && details && !details.isDestroyed()) details.webContents.send('details:tab', 'learnings')
      })
    })
    ipcMain.on('details:close', () => details && details.close())
    ipcMain.handle('learnings:get', () => learningsView())
    ipcMain.handle('learnings:run', () => runAnalysis('user'))
    ipcMain.handle('learnings:seen', (_e, ids) => {
      if (Array.isArray(ids)) learnState.markSeen(ids.map(String))
      pushLearnings()
    })
    ipcMain.handle('learnings:preview', (_e, id, which) => {
      const f = findFinding(id)
      const a = f && actionFor(f, which)
      return a ? learnActions.preview(a, id) : null
    })
    ipcMain.handle('learnings:apply', (_e, id, which) => {
      const f = findFinding(id)
      const a = f && actionFor(f, which)
      if (!a) return { ok: false, error: 'Nothing to apply.' }
      if (a.kind === 'copy') {
        clipboard.writeText(a.text)
        return { ok: true, copied: true }
      }
      try {
        const rec = learnActions.apply(a, id, ud('backups'))
        learnState.set(id, { status: 'applied', at: Date.now(), appliedAction: { ...a, undo: rec } })
        log('learning applied', id, a.file)
        pushLearnings()
        return { ok: true }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    })
    ipcMain.handle('learnings:undo', (_e, id) => {
      const st = learnState.get(id)
      try {
        if (st.appliedAction) learnActions.undo(st.appliedAction.undo, id)
        learnState.set(id, { status: 'new', appliedAction: null, at: Date.now() })
        log('learning undone', id)
        pushLearnings()
        return { ok: true }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    })
    ipcMain.handle('learnings:dismiss', (_e, id, dismissed) => {
      learnState.set(id, { status: dismissed ? 'dismissed' : 'new', at: Date.now() })
      pushLearnings()
    })
    ipcMain.handle('learnings:explain', async (_e, id) => {
      const f = findFinding(id)
      if (!f) return { ok: false, error: 'Unknown learning' }
      try {
        const ex = await explain(f)
        learnState.set(id, { explanation: { ...ex, at: Date.now() } })
        log('learning explained', id, ex.tokens, 'tokens')
        pushLearnings()
        return { ok: true }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    })
    ipcMain.handle('clipboard:copy', (_e, text) => clipboard.writeText(String(text || '')))

    createWindow()
    tray = new Tray(nativeImage.createEmpty())
    tray.on('click', toggle)
    buildMenu()
    updateTray()
    registerHotkey()
    applyLogin()
    ensureShortcut()
    startWatcher()
    startHookServer()
    try {
      state.feedEnabled = statusline.isEnabled()
    } catch {
      state.feedEnabled = false
    }
    pollFeed()
    setInterval(pollFeed, 10e3)
    powerMonitor.on('unlock-screen', () => void refresh('unlock'))
    powerMonitor.on('resume', () => void refresh('resume'))

    if (!process.argv.includes('--hidden') || cfg.pinned) win.once('ready-to-show', show)
    void local.refresh().then((s) => {
      state.local = s
      push()
    })
    void refresh('boot')
    log('ready')
  })
  app.on('before-quit', () => {
    quitting = true
    if (history) history.save()
  })
  app.on('window-all-closed', () => { /* live in the tray */ })
  app.on('will-quit', () => globalShortcut.unregisterAll())
}
