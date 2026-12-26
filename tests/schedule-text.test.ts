import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nextScanLine } from '../frontend/src/schedule-text.js'
import { formatLocaleDateTime } from '../shared/datetime-format.js'
import type { ScanSchedule } from '../shared/contracts.js'

const saved: ScanSchedule = {
  enabled: true,
  mode: 'interval',
  interval_minutes: 360,
  times: ['03:00'],
  weekdays: [1],
  timezone: 'UTC',
  missed_run: 'run_once',
}
const now = Date.UTC(2026, 10, 22, 12)
const HOUR = 3_600_000
const shown = (instant: number, timeZone?: string) =>
  formatLocaleDateTime(instant, { dateStyle: 'full', timeStyle: 'short', timeZone })

test('an unedited schedule shows the time the server runs it, and an edited one the time it would run', () => {
  const nextCheck = (now + HOUR) / 1000
  assert.deepEqual(nextScanLine(saved, saved, nextCheck, now), { edited: false, time: shown(now + HOUR) })
  assert.deepEqual(
    nextScanLine({ ...saved, missed_run: 'skip', times: ['05:00'] }, saved, nextCheck, now),
    { edited: false, time: shown(now + HOUR) },
    'Settings that do not move an interval are no edit of its timing',
  )
  assert.deepEqual(nextScanLine({ ...saved, interval_minutes: 120 }, saved, nextCheck, now), {
    edited: true,
    time: shown(now + 2 * HOUR),
  })
  assert.deepEqual(nextScanLine({ ...saved, mode: 'daily' }, saved, nextCheck, now), {
    edited: true,
    time: shown(Date.UTC(2026, 10, 23, 3), 'UTC'),
  })
  assert.equal(nextScanLine(saved, saved, null, now), null)
})
