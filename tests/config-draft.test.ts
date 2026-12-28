import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changedSettings, clearedSecrets, pickDraft, type ConfigDraft } from '../frontend/src/config-services.js'
import { sameData } from '../frontend/src/utils.js'
import { applyConfigUpdate, DEFAULT_CONFIG } from '../server/config.js'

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
  const lost: ConfigDraft = { ...saved, qbittorrent_pass: '', lost_credentials: ['qbittorrent_pass', 'webhook'] }
  const dismissed: ConfigDraft = { ...lost, lost_credentials: ['webhook'] }
  assert.equal(sameData(lost, dismissed), false)
  assert.deepEqual(clearedSecrets(lost, lost), [])
  assert.deepEqual(clearedSecrets(lost, dismissed), ['qbittorrent_pass'])
  assert.deepEqual(clearedSecrets(lost, { ...dismissed, qbittorrent_pass: ' ' }), [])
  assert.deepEqual(changedSettings(lost, dismissed), { clear_secrets: ['qbittorrent_pass'] })
})

test('a save sends only what was changed on the page, so settings saved elsewhere since stay', () => {
  const page: ConfigDraft = {
    ...saved,
    sonarr_key: '',
    sonarr_key_configured: true,
    credentials_problem: null,
    arr_tags_enabled: true,
    arr_tag_best: 'seadex-best',
  }
  assert.deepEqual(changedSettings(page, { ...page }), { clear_secrets: [] })
  assert.deepEqual(changedSettings(page, { ...page, notify_enabled: true, sonarr_key: 'new' }), {
    notify_enabled: true,
    sonarr_key: 'new',
    clear_secrets: [],
  })
  assert.deepEqual(changedSettings(page, { ...page, sonarr_key_configured: false }), { clear_secrets: ['sonarr_key'] })

  const instance = { id: 'uhd4k', kind: 'sonarr', name: 'Sonarr 4K', url: 'http://sonarr4k.test' }
  const added = changedSettings(page, { ...page, arr_instances: [instance] as ConfigDraft['arr_instances'] })
  const elsewhere = { sonarr_url: 'http://moved.test', download_mode: 'usenet_only' }
  const stored = applyConfigUpdate(applyConfigUpdate(DEFAULT_CONFIG, page), elsewhere)
  const result = applyConfigUpdate(stored, added)
  assert.deepEqual(
    [result.sonarr_url, result.download_mode, result.arr_instances.map(({ name }) => name)],
    ['http://moved.test', 'usenet_only', ['Sonarr 4K']],
  )
})

test('a tag name typed before the tags were switched off is not saved', () => {
  const page: ConfigDraft = { ...saved, arr_tags_enabled: true, arr_tag_best: 'seadex-best' }
  const renamed = { ...page, arr_tag_best: 'top' }
  assert.deepEqual(changedSettings(page, renamed), { arr_tag_best: 'top', clear_secrets: [] })
  assert.deepEqual(changedSettings(page, { ...renamed, arr_tags_enabled: false }), {
    arr_tags_enabled: false,
    clear_secrets: [],
  })
})
