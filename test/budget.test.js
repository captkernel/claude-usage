'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Budget, HOURLY_CAP } = require('../src/budget')

const MIN = 60e3
const T = 1_800_000_000_000

test('budget: 60 s gap applies to everyone, including clicks', () => {
  const b = new Budget()
  assert.equal(b.check(T).ok, true)
  b.record(T)
  const c = b.check(T + 20e3)
  assert.deepEqual([c.ok, c.reason, c.until], [false, 'too-soon', T + MIN])
  assert.equal(b.check(T + MIN).ok, true)
})

test('budget: hourly cap, freed as old calls age out', () => {
  const b = new Budget()
  for (let i = 0; i < HOURLY_CAP; i++) b.record(T + i * 2 * MIN)
  const last = T + (HOURLY_CAP - 1) * 2 * MIN
  const c = b.check(last + 2 * MIN)
  assert.deepEqual([c.ok, c.reason], [false, 'hourly-cap'])
  assert.equal(c.until, T + 60 * MIN)
  assert.equal(b.check(T + 60 * MIN + 1).ok, true)
})

test('budget: 429 back-off grows 5→10→20→40→60 min and resets on success', () => {
  const b = new Budget()
  const waits = [1, 2, 3, 4, 5, 6].map(() => (b.rateLimited(T) - T) / MIN)
  assert.deepEqual(waits, [5, 10, 20, 40, 60, 60])
  const c = b.check(T + 30 * MIN)
  assert.deepEqual([c.ok, c.reason], [false, 'backoff'])
  b.success()
  assert.equal(b.check(T + 30 * MIN).ok, true)
  assert.equal((b.rateLimited(T) - T) / MIN, 5)
})

test('budget: survives a restart (restarts must not reset it)', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cu-b-')), 'b.json')
  const a = new Budget(f)
  a.record(T)
  a.rateLimited(T)
  const b = new Budget(f)
  assert.equal(b.last, T)
  assert.equal(b.check(T + MIN).reason, 'backoff')
  assert.equal(b.nextAllowed(T + MIN), T + 5 * MIN)
})
