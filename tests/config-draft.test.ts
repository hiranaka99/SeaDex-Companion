import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clearedSecrets, pickDraft, withoutSavedFlags, type ConfigDraft } from '../frontend/src/config-services.js'
import { sameData } from '../frontend/src/utils.js'

const saved: ConfigDraft = {
  sonarr_url: 'http://sonarr.local',
  download_mode: 'torrent_only',
  notify_enabled: false,
  scan_schedule: {
    enabled: true,
    mode: 'daily',
    interval_minutes: 60,
    times: ['03:00'],
    weekdays: [0],
    timezone: 'UTC',
    missed_run: 'skip',
  },
  arr_instances: [],
}

test('a draft edited and edited back is the saved configuration again', () => {
  const edited = { ...saved, sonarr_url: 'http://other.local' }
  assert.equal(sameData(saved, edited), false)
  assert.equal(sameData(saved, { ...edited, sonarr_url: 'http://sonarr.local' }), true)
})

test('nested settings are compared by value, not by the object holding them', () => {
  const schedule = saved.scan_schedule!
  assert.equal(sameData(saved, { ...saved, scan_schedule: { ...schedule, times: ['03:00'] } }), true)
  assert.equal(sameData(saved, { ...saved, scan_schedule: { ...schedule, times: ['04:30'] } }), false)
  assert.equal(sameData(saved, { ...saved, scan_schedule: { ...schedule, weekdays: [0, 1] } }), false)
  assert.equal(sameData(saved, { ...saved, arr_instances: [] }), true)
})

test('a setting added or left unset counts as it would in the saved JSON', () => {
  assert.equal(sameData(saved, { ...saved, datetime_format: 'YYYY' }), false)
  assert.equal(sameData(saved, { ...saved, datetime_format: undefined }), true)
})

test('a draft slice holds only the settings it names', () => {
  assert.deepEqual(pickDraft(saved, ['sonarr_url', 'notify_enabled', 'webhook']), {
    sonarr_url: 'http://sonarr.local',
    notify_enabled: false,
    webhook: undefined,
  })
})

test('a lost credential marked as not needed is cleared, unless a new one was typed', () => {
  const lost: ConfigDraft = { ...saved, lost_credentials: ['qbittorrent_pass', 'webhook'] }
  const dismissed: ConfigDraft = { ...lost, qbittorrent_pass: '', lost_credentials: ['webhook'] }
  assert.equal(sameData(lost, dismissed), false)
  assert.deepEqual(clearedSecrets(lost, lost), [])
  assert.deepEqual(clearedSecrets(lost, dismissed), ['qbittorrent_pass'])
  assert.deepEqual(clearedSecrets(lost, { ...dismissed, qbittorrent_pass: ' ' }), [])
  assert.equal('lost_credentials' in withoutSavedFlags(dismissed), false)
})
