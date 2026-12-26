import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nextScanTime } from '../shared/scan-schedule.js'

const schedule = {
  enabled: true,
  mode: 'daily' as const,
  interval_minutes: 60,
  times: ['02:30'],
  weekdays: [0],
  timezone: 'Europe/Berlin',
}
const next = (from: string, overrides = {}) =>
  new Date(nextScanTime({ ...schedule, ...overrides }, Date.parse(from))!).toISOString()

test('calendar schedules skip nonexistent times and never repeat a DST occurrence', () => {
  assert.equal(next('2026-03-29T00:00:00Z'), '2026-03-30T00:30:00.000Z')
  assert.equal(next('2026-10-25T00:00:00Z'), '2026-10-25T00:30:00.000Z')
  assert.equal(next('2026-10-25T00:45:00Z'), '2026-10-26T01:30:00.000Z')
})

test('a weekly time the clocks skip next comes the Sunday after they go forward', () => {
  const berlin = { mode: 'weekly' }
  const newYork = { mode: 'weekly', timezone: 'America/New_York' }
  assert.equal(next('2027-03-21T01:29:00Z', berlin), '2027-03-21T01:30:00.000Z')
  assert.equal(next('2027-03-21T01:30:00Z', berlin), '2027-04-04T00:30:00.000Z')
  assert.equal(next('2027-03-24T12:00:00Z', berlin), '2027-04-04T00:30:00.000Z')
  assert.equal(next('2027-04-04T00:30:00Z', berlin), '2027-04-11T00:30:00.000Z')
  assert.equal(next('2027-03-07T07:29:00Z', newYork), '2027-03-07T07:30:00.000Z')
  assert.equal(next('2027-03-07T07:30:00Z', newYork), '2027-03-21T06:30:00.000Z')
  assert.equal(next('2027-03-10T12:00:00Z', newYork), '2027-03-21T06:30:00.000Z')
  assert.equal(next('2027-03-21T06:30:00Z', newYork), '2027-03-28T06:30:00.000Z')
})

test('weekly and fractional timezone schedules use local calendar dates', () => {
  assert.equal(
    next('2026-10-02T15:00:00Z', { mode: 'weekly', weekdays: [1], times: ['03:00'] }),
    '2026-10-05T01:00:00.000Z',
  )
  assert.equal(
    next('2026-10-02T00:00:00Z', { timezone: 'Asia/Kathmandu', times: ['06:00'] }),
    '2026-10-02T00:15:00.000Z',
  )
  assert.equal(
    next('2026-04-04T14:40:00Z', { timezone: 'Australia/Lord_Howe', times: ['01:45'] }),
    '2026-04-04T14:45:00.000Z',
  )
  assert.equal(
    next('2026-04-04T14:50:00Z', { timezone: 'Australia/Lord_Howe', times: ['01:45'] }),
    '2026-04-05T15:15:00.000Z',
  )
})
