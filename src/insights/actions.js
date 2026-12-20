// Applying a learning — ONLY ever called from an explicit click in the Learnings tab.
// Every change has a preview first and an exact undo after. Files are backed up before
// they're touched, written atomically, and lines we add carry a marker so undo removes
// exactly what we added and nothing else.
'use strict'
const fs = require('node:fs')
const path = require('node:path')

const SECTION = '## Learned from Claude usage'
const SECTION_NOTE = '<!-- Added one at a time from the Claude Usage widget (Learnings tab). Delete any line you disagree with. -->'
const marker = (id) => `<!-- cu-learning:${id} -->`

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '')
  } catch {
    return null
  }
}
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file + '.cu-tmp', text)
  fs.renameSync(file + '.cu-tmp', file)
}
function backup(file, backupDir) {
  const t = readText(file)
  if (t == null) return null
  fs.mkdirSync(backupDir, { recursive: true })
  const b = path.join(backupDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${path.basename(path.dirname(file))}-${path.basename(file)}`)
  fs.writeFileSync(b, t)
  return b
}

/** Pure: text with our bullet added under the learnings section (created if needed). */
function addLine(text, id, line) {
  const eol = text && text.includes('\r\n') ? '\r\n' : '\n'
  const bullet = `- ${line} ${marker(id)}`
  if (text && text.includes(marker(id))) return text // already there
  const lines = text ? text.split(/\r?\n/) : []
  const h = lines.findIndex((l) => l.trim() === SECTION)
  if (h === -1) {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop()
    if (lines.length) lines.push('')
    lines.push(SECTION, SECTION_NOTE, bullet, '')
    return lines.join(eol)
  }
  let end = h + 1
  while (end < lines.length && !/^#{1,2} /.test(lines[end])) end++
  let at = end
  while (at > h + 1 && lines[at - 1].trim() === '') at--
  lines.splice(at, 0, bullet)
  return lines.join(eol)
}

/** Pure: text with our bullet removed; drops the section if it's now empty. */
function removeLine(text, id) {
  if (!text || !text.includes(marker(id))) return text
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  let lines = text.split(/\r?\n/).filter((l) => !l.includes(marker(id)))
  const h = lines.findIndex((l) => l.trim() === SECTION)
  if (h !== -1) {
    let end = h + 1
    while (end < lines.length && !/^#{1,2} /.test(lines[end])) end++
    const body = lines.slice(h + 1, end).filter((l) => l.trim() && l.trim() !== SECTION_NOTE)
    if (!body.length) {
      lines.splice(h, end - h)
      while (lines.length && lines[lines.length - 1].trim() === '') lines.pop()
      lines.push('')
    }
  }
  return lines.join(eol)
}

/** What clicking Apply would do — shown to the user before anything is written. */
function preview(action, id) {
  if (action.kind === 'claude-md-line') {
    const text = readText(action.file)
    const already = !!(text && text.includes(marker(id)))
    const hasSection = !!(text && text.split(/\r?\n/).some((l) => l.trim() === SECTION))
    return {
      kind: action.kind,
      file: action.file,
      exists: text != null,
      already,
      adds: [...(hasSection ? [] : [SECTION]), `- ${action.line}`],
      note: text == null ? 'This file does not exist yet — it will be created.' : hasSection ? `Added under "${SECTION}".` : `A new "${SECTION}" section is added at the end of the file.`
    }
  }
  return { kind: action.kind, note: 'Nothing is written to disk.' }
}

/** @returns undo record */
function apply(action, id, backupDir) {
  if (action.kind !== 'claude-md-line') throw new Error('This learning has nothing to apply — use Copy.')
  const before = readText(action.file)
  const bak = backup(action.file, backupDir)
  writeAtomic(action.file, addLine(before || '', id, action.line))
  return { kind: action.kind, file: action.file, created: before == null, backup: bak }
}

function undo(rec, id) {
  if (!rec || rec.kind !== 'claude-md-line') return
  const text = readText(rec.file)
  if (text == null) return
  const next = removeLine(text, id)
  if (rec.created && !next.trim()) fs.unlinkSync(rec.file)
  else writeAtomic(rec.file, next)
}

// ---------- persisted decisions (applied / dismissed / explanations) ----------
class LearningState {
  constructor(file) {
    this.file = file
    this.data = { items: {}, seen: [] }
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (d && d.items) this.data = { items: d.items, seen: d.seen || [] }
    } catch {
      /* first run */
    }
  }
  get(id) {
    return this.data.items[id] || {}
  }
  set(id, patch) {
    this.data.items[id] = { ...this.get(id), ...patch }
    this.save()
  }
  markSeen(ids) {
    this.data.seen = [...new Set([...this.data.seen, ...ids])].slice(-500)
    this.save()
  }
  save() {
    try {
      writeAtomic(this.file, JSON.stringify(this.data, null, 2))
    } catch {
      /* non-fatal */
    }
  }
}

module.exports = { addLine, removeLine, preview, apply, undo, LearningState, SECTION, marker }
