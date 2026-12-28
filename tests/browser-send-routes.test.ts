import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ProwlarrCoverage, Release } from '../shared/contracts.js'
import type { DownloadMode } from '../shared/download-contracts.js'
import type { UsenetAvailabilityResult, UsenetHashAvailability, UsenetUnitState } from '../shared/usenet-contracts.js'
import { DEFAULT_CONFIG, publicConfig } from '../server/config.js'
import { browserSendRoutes } from '../frontend/src/send-routes.js'
import { sendRouteWording } from '../shared/send-routes.js'
import { USENET_PROVIDERS } from '../server/usenet-providers.js'
import { PROWLARR_CONNECTION_KEYS } from '../shared/usenet-contracts.js'
import type { Config } from '../frontend/src/types.js'

const SAB = { sabnzbd_url: 'http://sab.test', sabnzbd_key: 'sab-key' }
const PROWLARR = { prowlarr_enabled: true, prowlarr_url: 'http://prowlarr.test', prowlarr_key: 'prowlarr-key' }

const config = (
  mode: DownloadMode,
  changes: Partial<typeof DEFAULT_CONFIG> = {},
  coverage?: ProwlarrCoverage,
): Config => ({
  ...publicConfig({ ...DEFAULT_CONFIG, ...SAB, download_mode: mode, ...changes }),
  ...(coverage ? { prowlarr_coverage: coverage } : {}),
})

const publicRelease: Release = {
  kind: 'best',
  releaseGroup: 'Group A',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 1000,
  info_hashes: ['a'.repeat(40)],
  torrent_available: true,
}
const privateRelease: Release = {
  ...publicRelease,
  tracker: 'AB',
  info_hashes: [],
  torrent_available: false,
  private_sources: [{ id: 'files:' + 'b'.repeat(40), files: [{ name: '01.mkv', length: 500 }] }],
}

const ORDINARY = {}

const row = (
  aggregate: UsenetUnitState,
  changes: Partial<UsenetAvailabilityResult> = {},
): UsenetAvailabilityResult => ({
  key: 'show',
  release: 0,
  identity: 'identity:show',
  hashes: [{ hash: 'a'.repeat(40), state: aggregate, provider: 'animetosho' }],
  aggregate,
  checked_at: '',
  stale: false,
  refreshing: false,
  ...changes,
})

const copy = (state: UsenetUnitState, changes: Partial<UsenetHashAvailability> = {}): UsenetHashAvailability => ({
  hash: 'a'.repeat(40),
  state,
  ...changes,
})
const FOUND = copy('available', { provider: 'animetosho' })
const OLD_ABSENCE = copy('no_match', { provider: 'prowlarr', stale: true })
const OLD_FAILURE = copy('lookup_failed', { provider: 'prowlarr', stale: true })

const AVAILABILITY = {
  none: undefined,
  proven: row('available', { search: 'prowlarr' }),
  unsearched: row('not_checked', { search: 'prowlarr' }),
  unverified: row('unverified', { search: 'prowlarr' }),
  fallback: row('no_match', { fallback: 'prowlarr' }),
  ruledOut: row('no_match', { search: 'prowlarr' }),
  failed: row('lookup_failed', { search: 'prowlarr' }),
  halfUnsearched: row('incomplete', { fallback: 'prowlarr', hashes: [FOUND, copy('no_match')] }),
  halfProcessing: row('incomplete', {
    fallback: 'prowlarr',
    hashes: [FOUND, copy('no_match'), copy('processing', { provider: 'animetosho' })],
  }),
  halfRuledOut: row('incomplete', { search: 'prowlarr', hashes: [FOUND, copy('no_match', { provider: 'prowlarr' })] }),
  oldAbsence: row('no_match', { search: 'prowlarr', hashes: [OLD_ABSENCE] }),
  oldFailure: row('lookup_failed', { search: 'prowlarr', hashes: [OLD_FAILURE] }),
  halfOldAbsence: row('incomplete', { search: 'prowlarr', hashes: [FOUND, OLD_ABSENCE] }),
  oldWithResults: row('no_match', { search: 'prowlarr', hashes: [{ ...OLD_ABSENCE, candidate_count: 2 }] }),
  prowlarrDown: row('no_match', {
    search: 'prowlarr',
    hashes: [{ ...OLD_ABSENCE, refresh_error: 'Prowlarr returned HTTP 503' }],
  }),
  indexerDown: row('lookup_failed', {
    search: 'prowlarr',
    hashes: [OLD_ABSENCE, copy('lookup_failed', { provider: 'animetosho', stale: true })],
  }),
}

test('a proven Usenet copy is sendable, one a search or NZB check may still prove is pending', () => {
  const private_ = config('choose', PROWLARR, { trackers: [], usenet: true })
  const both = (usenet: 'usenet_unchecked' | 'no_usenet_copy') =>
    `${sendRouteWording('tracker_uncovered', 'AB')}; ${sendRouteWording(usenet)}`
  const cases: [keyof typeof AVAILABILITY, boolean, boolean, 'usenet_unchecked' | 'no_usenet_copy' | null][] = [
    ['none', false, false, 'usenet_unchecked'],
    ['proven', true, false, null],
    ['unsearched', false, true, null],
    ['unverified', false, true, null],
    ['fallback', false, true, null],
    ['ruledOut', false, false, 'no_usenet_copy'],
    ['failed', false, false, 'no_usenet_copy'],
    ['halfUnsearched', false, true, null],
    ['halfProcessing', false, false, 'no_usenet_copy'],
    ['halfRuledOut', false, false, 'no_usenet_copy'],
    ['oldAbsence', false, true, null],
    ['oldFailure', false, true, null],
    ['halfOldAbsence', false, true, null],
    ['oldWithResults', false, false, 'no_usenet_copy'],
    ['prowlarrDown', false, false, 'no_usenet_copy'],
    ['indexerDown', false, false, 'no_usenet_copy'],
  ]
  for (const [availability, sendable, pending, reason] of cases) {
    const route = browserSendRoutes(private_).release(ORDINARY, privateRelease, AVAILABILITY[availability])
    assert.deepEqual(route.usenet, { sendable, pending, reason }, availability)
    assert.equal(route.protocol, reason ? 'torrent' : 'usenet', availability)
    assert.equal(route.blocked, reason && both(reason), availability)
  }
})

test('a copy found stays sendable while what Prowlarr covers is still loading', () => {
  const loading = browserSendRoutes(config('usenet_only', PROWLARR))
  assert.deepEqual(loading.release(ORDINARY, privateRelease, AVAILABILITY.proven).usenet, {
    sendable: true,
    pending: false,
    reason: null,
  })
  assert.deepEqual(loading.release(ORDINARY, privateRelease, AVAILABILITY.unsearched).usenet, {
    sendable: false,
    pending: true,
    reason: null,
  })
  assert.equal(loading.usenetSearchable(privateRelease), true)
  assert.equal(
    loading.release(ORDINARY, privateRelease, AVAILABILITY.none).blocked,
    sendRouteWording('usenet_unchecked'),
  )
  const known = browserSendRoutes(config('usenet_only', PROWLARR, { trackers: [], usenet: false }))
  assert.equal(known.usenetSearchable(privateRelease), false)
  assert.equal(
    known.release(ORDINARY, privateRelease, AVAILABILITY.none).blocked,
    sendRouteWording('prowlarr_usenet_missing'),
  )
})

test('the availability fingerprint changes with the Usenet sources, not with the download mode', () => {
  const base = browserSendRoutes(config('choose', PROWLARR)).availabilityFingerprint
  assert.equal(browserSendRoutes(config('usenet_only', PROWLARR)).availabilityFingerprint, base)
  assert.equal(
    browserSendRoutes(config('choose', { ...PROWLARR, sonarr_url: 'http://sonarr.test' })).availabilityFingerprint,
    base,
  )
  for (const changes of [
    { tracker_mode: 'public' as const },
    { sabnzbd_url: 'http://other-sab.test' },
    { sabnzbd_key: '' },
  ])
    assert.notEqual(
      browserSendRoutes(config('choose', { ...PROWLARR, ...changes })).availabilityFingerprint,
      base,
      JSON.stringify(changes),
    )
})

test('the availability fingerprint changes with every setting that changes which indexer or Prowlarr answers', () => {
  const sources = { ...PROWLARR, amenzb_enabled: true, amenzb_url: 'https://amenzb.test', amenzb_key: 'amenzb-key' }
  const base = browserSendRoutes(config('choose', sources)).availabilityFingerprint
  const watched = [
    ...Object.values(USENET_PROVIDERS).flatMap(provider => provider.configKeys),
    ...PROWLARR_CONNECTION_KEYS,
  ]
  assert.ok(watched.includes('amenzb_key'), 'a secret setting is among them')
  for (const key of watched) {
    const current = { ...DEFAULT_CONFIG, ...sources }[key]
    const changed = typeof current === 'boolean' ? !current : key.endsWith('_key') ? '' : 'https://changed.test'
    assert.notEqual(
      browserSendRoutes(config('choose', { ...sources, [key]: changed })).availabilityFingerprint,
      base,
      key,
    )
  }
})
