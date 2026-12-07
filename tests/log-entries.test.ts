import assert from 'node:assert/strict'
import { test } from 'node:test'
import { countLevels, entriesSince, filterEntries, parseLogEntries, splitMatches } from '../frontend/src/log-entries.js'

const lines = [
  '  at orphaned (frame.mjs:1:1)',
  '2026-10-02 12:00:00 [INFO] Scan started',
  '2026-10-02 12:00:01 [ERROR] qBittorrent login failed',
  '  at async login (client.mjs:88:14)',
  '2026-10-02 12:00:02 [WARNING] Rate limit approaching',
  '2026-10-02 12:00:03 Plain line without a level',
  '2026-10-02 12:00:01 [ERROR] qBittorrent login failed',
]

test('log lines become entries that keep stack frames and the original text', () => {
  const entries = parseLogEntries(lines)
  assert.equal(entries.length, 6)
  assert.equal(entries[0].level, '')
  assert.equal(entries[0].message, '  at orphaned (frame.mjs:1:1)')
  assert.deepEqual(
    [entries[2].timestamp, entries[2].level, entries[2].message],
    ['2026-10-02 12:00:01', 'ERROR', 'qBittorrent login failed'],
  )
  assert.deepEqual(entries[2].continuation, ['  at async login (client.mjs:88:14)'])
  assert.deepEqual(entries[2].raw, [lines[2], lines[3]])
  assert.equal(entries[4].level, '')
  assert.equal(entries[4].message, 'Plain line without a level')
  assert.equal(new Set(entries.map(entry => entry.key)).size, entries.length, 'Identical lines still get distinct keys')
})

test('lines that already contain line breaks are split into entry and continuation', () => {
  const entries = parseLogEntries([
    '2026-10-02 12:00:00 [ERROR] Failed\r\n  at one (a.mjs:1:1)\n  at two (a.mjs:2:2)',
    '2026-10-02 12:00:01 [INFO] Next',
  ])
  assert.equal(entries.length, 2)
  assert.equal(entries[0].level, 'ERROR')
  assert.deepEqual(entries[0].continuation, ['  at one (a.mjs:1:1)', '  at two (a.mjs:2:2)'])
})

test('entry keys survive older entries rolling out of the window', () => {
  const before = parseLogEntries(lines)
  const after = parseLogEntries(lines.slice(2).concat('2026-10-02 12:00:04 [INFO] Next'))
  const stable = before.find(entry => entry.message === 'Rate limit approaching')?.key
  assert.equal(after.find(entry => entry.message === 'Rate limit approaching')?.key, stable)
})

test('a refresh keeps the objects of entries it already had, so only new or grown entries re-render', () => {
  const before = parseLogEntries(lines)
  const after = parseLogEntries(
    lines.slice(2).concat('  at retry (client.mjs:90:3)', '2026-10-02 12:00:04 [INFO] Next'),
    before,
  )
  assert.equal(after.length, 5)
  for (const message of ['qBittorrent login failed', 'Rate limit approaching', 'Plain line without a level'])
    assert.equal(
      after.find(entry => entry.message === message),
      before.find(entry => entry.message === message),
      `"${message}" is the same object`,
    )
  const grown = after[3]
  assert.notEqual(grown, before[5], 'An entry that gained a stack frame is rebuilt')
  assert.deepEqual(grown.continuation, ['  at retry (client.mjs:90:3)'])
  assert.ok(filterEntries(after, 'all', 'AT RETRY').includes(grown), 'The rebuilt entry is searchable by its new line')
  assert.equal(after[4].message, 'Next')
})

test('level filters, counts, and search agree about which entries are visible', () => {
  const entries = parseLogEntries(lines)
  assert.deepEqual(countLevels(entries), { all: 6, errors: 2, warn: 3 })
  assert.equal(filterEntries(entries, 'error', '').length, 2)
  assert.equal(filterEntries(entries, 'warn', '').length, 3)
  assert.equal(filterEntries(entries, 'all', 'ASYNC LOGIN').length, 1, 'Search reaches stack frames case-insensitively')
  assert.equal(filterEntries(entries, 'warn', 'scan').length, 0)
})

test('searching lowercases each entry once, when it is parsed, not on every keystroke', () => {
  const entries = parseLogEntries(lines)
  const lower = String.prototype.toLowerCase
  let calls = 0
  String.prototype.toLowerCase = function (this: string) {
    calls++
    return lower.call(this)
  }
  try {
    assert.equal(filterEntries(entries, 'all', 'Async Login').length, 1)
    assert.equal(filterEntries(entries, 'all', 'q').length, 2)
  } finally {
    String.prototype.toLowerCase = lower
  }
  assert.equal(calls, 2, 'Only the two queries are lowercased; the entries already carry their search text')
})

test('new entries are counted from the last entry the reader saw', () => {
  const entries = parseLogEntries(lines)
  assert.equal(entriesSince(entries, null), 0)
  assert.equal(entriesSince(entries, entries[3].key), 2)
  assert.equal(entriesSince(entries, entries[entries.length - 1].key), 0)
  assert.equal(entriesSince(entries, 'gone'), null)
})

test('counting new entries looks back from the newest and never reads the older part of the window', () => {
  const entries = parseLogEntries(
    Array.from({ length: 500 }, (_, index) => `2026-10-02 12:00:00 [INFO] Log entry ${index}`),
  )
  const seen = entries[497].key
  // The reader saw entry 497; touching anything before it means the count scanned from the front.
  for (let index = 0; index < 497; index++)
    Object.defineProperty(entries, index, {
      get() {
        throw new Error(`Read old entry ${index}`)
      },
    })
  assert.equal(entriesSince(entries, seen), 2)
})

test('search highlighting preserves the text around every match', () => {
  const parts = splitMatches('Fetched Nyaa from nyaa.si', 'nyaa')
  assert.deepEqual(parts.map(part => part.text).join(''), 'Fetched Nyaa from nyaa.si')
  assert.deepEqual(
    parts.filter(part => part.match).map(part => part.text),
    ['Nyaa', 'nyaa'],
  )
  assert.deepEqual(splitMatches('anything', '  '), [{ text: 'anything', match: false }])
})
