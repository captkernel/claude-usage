'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const sl = require('../src/statusline')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cu-sl-'))

test('path conversion both ways', () => {
  assert.equal(sl.toPosix('C:\\Users\\me\\AppData\\Roaming\\Claude Usage\\statusline.json'), '/c/Users/me/AppData/Roaming/Claude Usage/statusline.json')
  assert.equal(sl.toWindows('/c/Users/me/.claude/statusline-command.sh'), 'C:\\Users\\me\\.claude\\statusline-command.sh')
  assert.equal(sl.toWindows('C:\\x.sh'), 'C:\\x.sh')
})

test('scriptFromCommand handles common forms', () => {
  assert.equal(sl.scriptFromCommand('bash /c/Users/me/.claude/statusline-command.sh'), 'C:\\Users\\me\\.claude\\statusline-command.sh')
  assert.equal(sl.scriptFromCommand('bash "C:\\My Dir\\s.sh"'), 'C:\\My Dir\\s.sh')
  assert.equal(sl.scriptFromCommand('C:\\s.sh'), 'C:\\s.sh')
  assert.equal(sl.scriptFromCommand('npx -y ccstatusline@latest'), null)
  assert.equal(sl.scriptFromCommand(''), null)
})

test('addLine / removeLine are exact and idempotent', () => {
  const src = '#!/usr/bin/env bash\n# Receives JSON on stdin\n\ninput=$(cat)\n\necho hi\n'
  const out = 'C:\\Users\\me\\AppData\\Roaming\\Claude Usage\\statusline.json'
  const a = sl.addLine(src, out)
  const lines = a.split('\n')
  assert.equal(lines[3], 'input=$(cat)')
  assert.equal(lines[4], `printf '%s' "$input" > "/c/Users/me/AppData/Roaming/Claude Usage/statusline.json" 2>/dev/null ${sl.MARK}`)
  assert.equal(sl.addLine(a, out), a)
  assert.equal(sl.removeLine(a), src)
  assert.throws(() => sl.addLine('#!/bin/bash\necho no stdin\n', out), /input=\$\(cat\)/)
  assert.ok(sl.addLine('a\r\ninput=$(cat)\r\nb', out).includes('\r\n'))
})

test('the inserted line really writes the JSON when bash runs it', { skip: !fs.existsSync('C:\\Program Files\\Git\\bin\\bash.exe') }, () => {
  const dir = tmp()
  const out = path.join(dir, 'feed dir', 'statusline.json')
  fs.mkdirSync(path.dirname(out))
  const script = path.join(dir, 's.sh')
  fs.writeFileSync(script, sl.addLine('#!/usr/bin/env bash\ninput=$(cat)\necho done\n', out))
  const json = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 12.4, resets_at: 1794900000 } } })
  const r = require('node:child_process').spawnSync('C:\\Program Files\\Git\\bin\\bash.exe', [sl.toPosix(script)], { input: json, encoding: 'utf8' })
  assert.equal(r.stdout.trim(), 'done')
  assert.equal(fs.readFileSync(out, 'utf8'), json)
})

test('set() toggles via settings.json, backs up, and reports why it cannot', () => {
  const dir = tmp()
  const script = path.join(dir, 'status.sh')
  fs.writeFileSync(script, '#!/usr/bin/env bash\ninput=$(cat)\necho x\n')
  const settings = path.join(dir, 'settings.json')
  fs.writeFileSync(settings, JSON.stringify({ statusLine: { type: 'command', command: `bash ${sl.toPosix(script)}` } }))
  const bak = path.join(dir, 'bak')
  sl.set(true, path.join(dir, 'feed.json'), bak, settings)
  assert.equal(sl.isEnabled(settings), true)
  assert.equal(fs.readdirSync(bak).length, 1)
  sl.set(false, path.join(dir, 'feed.json'), bak, settings)
  assert.equal(sl.isEnabled(settings), false)
  assert.equal(fs.readFileSync(script, 'utf8'), '#!/usr/bin/env bash\ninput=$(cat)\necho x\n')
  fs.writeFileSync(settings, JSON.stringify({ model: 'opus' }))
  assert.throws(() => sl.set(true, 'x', bak, settings), /No Claude Code status line/)
})

test('parseFeed + merge overlay only session/weekly, keep per-model limits', () => {
  const feed = sl.parseFeed(JSON.stringify({ rate_limits: { five_hour: { used_percentage: 41.6, resets_at: 1794900000 }, seven_day: { used_percentage: 92.2, resets_at: 1795000000 } } }))
  assert.deepEqual(feed.session, { percent: 42, resetsAt: new Date(1794900000 * 1000).toISOString() })
  assert.equal(sl.parseFeed('{"rate_limits":'), null) // half-written file
  assert.equal(sl.parseFeed('{"model":{}}'), null) // no rate limits (e.g. API-key login)
  const api = {
    fetchedAt: '2026-11-16T10:00:00Z',
    headline: null,
    limits: [
      { key: 'session', kind: 'session', percent: 10, severity: 'normal', resetsAt: 'x' },
      { key: 'weekly_all', kind: 'weekly_all', percent: 50, severity: 'normal', resetsAt: 'y' },
      { key: 'fable', kind: 'weekly_scoped', percent: 100, severity: 'critical', resetsAt: 'z' }
    ]
  }
  const m = sl.merge(api, feed, Date.parse('2026-11-16T10:05:00Z'))
  assert.deepEqual(m.limits.map((l) => [l.kind, l.percent, l.severity]), [['session', 42, 'normal'], ['weekly_all', 92, 'critical'], ['weekly_scoped', 100, 'critical']])
  assert.equal(m.headline.kind, 'weekly_all')
  assert.equal(m.liveAt, '2026-11-16T10:05:00.000Z')
  assert.equal(sl.merge(null, feed, 0), null)
})
