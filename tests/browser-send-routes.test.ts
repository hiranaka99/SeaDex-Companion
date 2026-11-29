// The browser's send-routes adapter: how a release's Usenet availability folds into its send route, and the
// availability fingerprint. Everything the settings and the release decide alone is the shared module's, covered by
// its table test (`send-routes.test.ts`).

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ProwlarrCoverage, Release } from '../shared/contracts.js'
import type { DownloadMode } from '../shared/download-contracts.js'
import type { UsenetAvailabilityResult, UsenetUnitState } from '../shared/usenet-contracts.js'
import { DEFAULT_CONFIG, publicConfig } from '../server/config.js'
import { browserSendRoutes } from '../frontend/src/send-routes.js'
import { sendRouteWording } from '../shared/send-routes.js'
import { USENET_PROVIDERS } from '../server/usenet-providers.js'
import { PROWLARR_CONNECTION_KEYS } from '../shared/usenet-contracts.js'
import type { Config } from '../frontend/src/types.js'

const SAB = { sabnzbd_url: 'http://sab.test', sabnzbd_key: 'sab-key' }
const PROWLARR = { prowlarr_enabled: true, prowlarr_url: 'http://prowlarr.test', prowlarr_key: 'prowlarr-key' }

/** The configuration the interface reads, with what Prowlarr's indexers cover once it answered. */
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

/** A season TVDB does not split, whose releases are sent by their own files alone. */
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

const AVAILABILITY = {
  none: undefined,
  proven: row('available', { search: 'prowlarr' }),
  /** Prowlarr can still search for a copy, or check the results it found. */
  unsearched: row('not_checked', { search: 'prowlarr' }),
  unverified: row('unverified', { search: 'prowlarr' }),
  /** The hash indexers have no NZB, and Prowlarr can still look. */
  fallback: row('no_match', { fallback: 'prowlarr' }),
  ruledOut: row('no_match', { search: 'prowlarr' }),
  failed: row('lookup_failed', { search: 'prowlarr' }),
}

test('a proven Usenet copy is sendable, one a search or NZB check may still prove is pending', () => {
  const private_ = config('choose', PROWLARR, { trackers: [], usenet: true })
  // Neither protocol sends: the tracker has no Prowlarr indexer, and Usenet says why it cannot.
  const both = (usenet: 'usenet_unchecked' | 'no_usenet_copy') =>
    `${sendRouteWording('tracker_uncovered', 'AB')}; ${sendRouteWording(usenet)}`
  // [availability, Usenet sendable, Usenet pending, default protocol, why nothing can send]
  const cases: [keyof typeof AVAILABILITY, boolean, boolean, string, string | null][] = [
    ['none', false, false, 'torrent', both('usenet_unchecked')],
    ['proven', true, false, 'usenet', null],
    ['unsearched', false, true, 'usenet', null],
    ['unverified', false, true, 'usenet', null],
    ['fallback', false, true, 'usenet', null],
    ['ruledOut', false, false, 'torrent', both('no_usenet_copy')],
    ['failed', false, false, 'torrent', both('no_usenet_copy')],
  ]
  for (const [availability, sendable, pending, protocol, blocked] of cases) {
    const route = browserSendRoutes(private_).release(ORDINARY, privateRelease, AVAILABILITY[availability])
    assert.deepEqual(route.usenet, { sendable, pending }, availability)
    assert.equal(route.protocol, protocol, availability)
    assert.equal(route.blocked, blocked, availability)
  }
})

test('a copy found stays sendable while what Prowlarr covers is still loading', () => {
  const loading = browserSendRoutes(config('usenet_only', PROWLARR))
  assert.deepEqual(loading.release(ORDINARY, privateRelease, AVAILABILITY.proven).usenet, {
    sendable: true,
    pending: false,
  })
  assert.deepEqual(loading.release(ORDINARY, privateRelease, AVAILABILITY.unsearched).usenet, {
    sendable: false,
    pending: true,
  })
  // Not yet known to lack a Usenet indexer: the release is looked up, and reads as unchecked, never as missing one.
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

test('no copy counts without SABnzbd, and the reason says Usenet needs it', () => {
  const route = browserSendRoutes(config('usenet_only', { sabnzbd_url: '' })).release(
    ORDINARY,
    publicRelease,
    AVAILABILITY.proven,
  )
  assert.deepEqual(route.usenet, { sendable: false, pending: false })
  assert.equal(route.blocked, sendRouteWording('sabnzbd_missing'))
})

test('a public release with no hash indexer enabled says Usenet needs one, and keeps its torrent', () => {
  const noIndexer = { animetosho_enabled: false, amenzb_enabled: false }
  const ruledOut = row('not_configured')
  assert.equal(
    browserSendRoutes(config('usenet_only', noIndexer)).release(ORDINARY, publicRelease, ruledOut).blocked,
    sendRouteWording('hash_indexer_missing'),
  )
  const choose = browserSendRoutes(config('choose', noIndexer)).release(ORDINARY, publicRelease, ruledOut)
  assert.equal(choose.torrent.open, true)
  assert.equal(choose.protocol, 'torrent')
  assert.equal(choose.blocked, null)
})

test('a split season refuses Usenet its own files whatever its copies, and its whole release takes them', () => {
  const split = { split_seasons: [1, 2] }
  const release: Release = { ...publicRelease, whole_release: { seasons: [1, 2], held: [] } }
  const proven = row('available')
  const refused = sendRouteWording('split_season')
  const choose = browserSendRoutes(config('choose'))
  const season = choose.release(split, release, proven)
  assert.equal(season.protocol, 'torrent')
  assert.deepEqual(season.usenet, { sendable: false, pending: false, refused })
  assert.equal(season.blocked, null, 'the torrent still sends the season')
  assert.deepEqual(choose.whole(split, release, proven)?.usenet, { sendable: true, pending: false })

  // With no torrent to send the season by, the refusal is the reason nothing can.
  const usenetOnly = browserSendRoutes(config('usenet_only'))
  assert.equal(usenetOnly.release(split, release, proven).blocked, refused)
  // Without a Usenet copy anywhere, the copies' own reason stays.
  assert.equal(usenetOnly.release(split, release, row('no_match')).blocked, sendRouteWording('no_usenet_copy'))
  assert.equal(choose.whole(ORDINARY, release, proven), null)
})

test('the availability fingerprint changes with the Usenet sources, not with the download mode', () => {
  const base = browserSendRoutes(config('choose', PROWLARR)).availabilityFingerprint
  assert.equal(browserSendRoutes(config('usenet_only', PROWLARR)).availabilityFingerprint, base)
  assert.equal(
    browserSendRoutes(config('choose', { ...PROWLARR, sonarr_url: 'http://sonarr.test' })).availabilityFingerprint,
    base,
  )
  for (const changes of [
    { animetosho_enabled: false },
    { amenzb_enabled: true },
    { prowlarr_url: 'http://other.test' },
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
