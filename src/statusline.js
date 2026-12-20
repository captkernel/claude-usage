// Free live numbers from Claude Code's own status line.
//
// Claude Code pipes a JSON blob into the status-line command on every repaint; for
// Pro/Max it includes rate_limits.five_hour / seven_day {used_percentage, resets_at}.
// Opt-in (tray menu): we add ONE marked line to the user's status-line script that
// saves that blob to a file, using bash builtins only (no extra process, no latency):
//     printf '%s' "$input" > "/c/Users/.../Claude Usage/statusline.json" 2>/dev/null # claude-usage-widget
// While that file is fresh the widget barely needs the API (only for per-model limits
// and the weekly breakdown). Removing the line is exact; the script is backed up first.
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SETTINGS = path.join(os.homedir(), '.claude', 'settings.json')
const MARK = '# claude-usage-widget'

/** "C:\Users\me\x y\f.json" -> "/c/Users/me/x y/f.json" (Git Bash form) */
function toPosix(p) {
  return String(p).replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase()).replace(/\\/g, '/')
}
/** "/c/Users/me/f.sh" -> "C:\Users\me\f.sh"; Windows paths pass through */
function toWindows(p) {
  const m = /^\/([a-zA-Z])\/(.*)$/.exec(p)
  return m ? `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}` : p
}

/** Pure: the script file a statusLine command runs ("bash /c/x.sh", "sh 'C:\x.sh'", "C:\x.sh"). */
function scriptFromCommand(cmd) {
  if (!cmd) return null
  const m = /^\s*(?:bash|sh)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd) || /^\s*(?:"([^"]+\.sh)"|'([^']+\.sh)'|(\S+\.sh))\s*$/.exec(cmd)
  if (!m) return null
  return toWindows(m[1] || m[2] || m[3])
}

function readSettings(file = SETTINGS) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

/** Where the user's status-line script lives, or a reason we can't use it. */
function locate(settingsFile = SETTINGS) {
  let s
  try {
    s = readSettings(settingsFile)
  } catch {
    return { ok: false, reason: 'Could not read ~/.claude/settings.json' }
  }
  const cmd = s.statusLine && s.statusLine.type === 'command' ? s.statusLine.command : null
  if (!cmd) return { ok: false, reason: 'No Claude Code status line is configured' }
  const script = scriptFromCommand(cmd)
  if (!script || !fs.existsSync(script)) return { ok: false, reason: 'The status line is not a bash script file this can edit' }
  return { ok: true, script }
}

const lineFor = (outFile) => `printf '%s' "$input" > "${toPosix(outFile)}" 2>/dev/null ${MARK}`

/** Pure: add our line right after the script reads stdin into $input. */
function addLine(text, outFile) {
  if (text.includes(MARK)) return text
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const i = lines.findIndex((l) => /^\s*input=\$\(cat\)\s*$/.test(l))
  if (i === -1) throw new Error('The status line script does not read its input with input=$(cat)')
  lines.splice(i + 1, 0, lineFor(outFile))
  return lines.join(eol)
}
function removeLine(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  return text.split(/\r?\n/).filter((l) => !l.includes(MARK)).join(eol)
}

function isEnabled(settingsFile = SETTINGS) {
  const loc = locate(settingsFile)
  if (!loc.ok) return false
  try {
    return fs.readFileSync(loc.script, 'utf8').includes(MARK)
  } catch {
    return false
  }
}

/** Turn the free feed on/off. Backs the script up first. Throws with a readable reason. */
function set(on, outFile, backupDir, settingsFile = SETTINGS) {
  const loc = locate(settingsFile)
  if (!loc.ok) throw new Error(loc.reason)
  const text = fs.readFileSync(loc.script, 'utf8')
  const next = on ? addLine(text, outFile) : removeLine(text)
  if (next === text) return loc.script
  fs.mkdirSync(backupDir, { recursive: true })
  fs.writeFileSync(path.join(backupDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-statusline-command.sh`), text)
  fs.writeFileSync(loc.script + '.cu-tmp', next)
  fs.renameSync(loc.script + '.cu-tmp', loc.script)
  return loc.script
}

/**
 * Pure: status-line JSON -> {session, weekly} limit patches, or null.
 * resets_at is epoch SECONDS; used_percentage is 0–100.
 */
function parseFeed(json) {
  let d
  try {
    d = typeof json === 'string' ? JSON.parse(json) : json
  } catch {
    return null // caught mid-write; next update will be whole
  }
  const rl = d && d.rate_limits
  if (!rl) return null
  const win = (w) =>
    w && typeof w.used_percentage === 'number'
      ? { percent: Math.max(0, Math.min(100, Math.round(w.used_percentage))), resetsAt: Number.isFinite(w.resets_at) ? new Date(w.resets_at * 1000).toISOString() : null }
      : null
  const out = { session: win(rl.five_hour), weekly: win(rl.seven_day) }
  return out.session || out.weekly ? out : null
}

/** Pure: overlay fresh status-line numbers onto the last API usage (keeps per-model limits etc.). */
function merge(apiUsage, feed, feedAt) {
  if (!apiUsage || !feed) return apiUsage
  const limits = apiUsage.limits.map((l) => {
    const p = l.kind === 'session' ? feed.session : l.kind === 'weekly_all' ? feed.weekly : null
    if (!p) return l
    const percent = p.percent
    return { ...l, percent, resetsAt: p.resetsAt || l.resetsAt, severity: percent >= 90 ? 'critical' : percent >= 70 ? 'warning' : 'normal', live: true }
  })
  const session = limits.find((l) => l.kind === 'session')
  const weekly = limits.find((l) => l.kind === 'weekly_all')
  const headline = [session, weekly].filter(Boolean).sort((a, b) => b.percent - a.percent)[0] || apiUsage.headline
  return { ...apiUsage, limits, headline, liveAt: new Date(feedAt).toISOString() }
}

module.exports = { toPosix, toWindows, scriptFromCommand, locate, addLine, removeLine, isEnabled, set, parseFeed, merge, MARK }
