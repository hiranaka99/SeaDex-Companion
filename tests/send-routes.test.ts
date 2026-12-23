import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Config, ProwlarrCoverage, Release, TrackerMode } from '../shared/contracts.js'
import type { DownloadMode, DownloadProtocol } from '../shared/download-contracts.js'
import { DEFAULT_CONFIG, publicConfig } from '../server/config.js'
import {
  chosenNzbBlocked,
  sendRoutes,
  trackerCoverage,
  type SendOptions,
  type SendRouteSettings,
  type UsenetAvailability,
} from '../shared/send-routes.js'

const MODES: DownloadMode[] = ['torrent_only', 'usenet_only', 'choose']
const TRACKER_MODES: TrackerMode[] = ['private', 'public', 'reachable']

const SABNZBD = {
  on: { sabnzbd_url: 'http://sab.test', sabnzbd_key: 'sab-key' },
  off: { sabnzbd_url: '', sabnzbd_key: '' },
  keyless: { sabnzbd_url: 'http://sab.test', sabnzbd_key: '' },
}
const HASH_INDEXERS = {
  animetosho: { animetosho_enabled: true, amenzb_enabled: false },
  amenzb: { animetosho_enabled: false, amenzb_enabled: true, amenzb_key: 'amenzb-key' },
  amenzbKeyless: { animetosho_enabled: false, amenzb_enabled: true, amenzb_key: '' },
  off: { animetosho_enabled: false, amenzb_enabled: false },
}
const PROWLARR_ON = { prowlarr_enabled: true, prowlarr_url: 'http://prowlarr.test', prowlarr_key: 'prowlarr-key' }
const PROWLARR: Record<string, { settings: Partial<Config>; coverage?: ProwlarrCoverage }> = {
  off: { settings: { prowlarr_enabled: false } },
  keyless: { settings: { ...PROWLARR_ON, prowlarr_key: '' }, coverage: { trackers: ['AB'], usenet: true } },
  unanswered: { settings: PROWLARR_ON },
  usenet: { settings: PROWLARR_ON, coverage: { trackers: [], usenet: true } },
  tracker: { settings: PROWLARR_ON, coverage: { trackers: [' ab '], usenet: false } },
  both: { settings: PROWLARR_ON, coverage: { trackers: ['AB'], usenet: true } },
}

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
const RELEASES = {
  public: publicRelease,
  private: privateRelease,
  misfit: { ...publicRelease, excluded_by: 'Numbering', excluded_kind: 'episode_order' as const },
}

const SEASONS = ['ordinary', 'split', 'whole'] as const
type Season = (typeof SEASONS)[number]

interface Case {
  mode: DownloadMode
  sabnzbd?: keyof typeof SABNZBD
  hashIndexers?: keyof typeof HASH_INDEXERS
  prowlarr?: keyof typeof PROWLARR
  trackerMode?: TrackerMode
  release: keyof typeof RELEASES
  season?: Season
}

const serverSettings = (c: Case): Config => ({
  ...DEFAULT_CONFIG,
  download_mode: c.mode,
  tracker_mode: c.trackerMode || 'private',
  ...SABNZBD[c.sabnzbd || 'on'],
  ...HASH_INDEXERS[c.hashIndexers || 'animetosho'],
  ...PROWLARR[c.prowlarr || 'off'].settings,
})

function answer(settings: SendRouteSettings, c: Case, options?: SendOptions) {
  const routes = sendRoutes(settings, PROWLARR[c.prowlarr || 'off'].coverage)
  const release = RELEASES[c.release]
  const season = c.season || 'ordinary'
  const route =
    season === 'ordinary'
      ? routes.send({}, release, options)
      : routes[season === 'split' ? 'send' : 'sendWhole'](
          { split_seasons: [1, 2] },
          { ...release, whole_release: { seasons: [1, 2], held: [] } },
          options,
        )
  assert.ok(route, 'a split season offers its whole release')
  return {
    torrent: route.torrent.open,
    usenet: route.usenet.open,
    protocol: route.protocol,
    torrentReason: route.torrent.reason,
    usenetReason: route.usenet.reason,
  }
}

function onBothShapes(c: Case, options?: SendOptions) {
  const server = serverSettings(c)
  const fromServer = answer(server, c, options)
  assert.deepEqual(answer(publicConfig(server), c, options), fromServer, `browser shape: ${JSON.stringify(c)}`)
  return fromServer
}

test('the send route follows the settings, the release and its season', () => {
  type Row = [Case, boolean, boolean, DownloadProtocol, string | null, string | null]
  const rows: Row[] = [
    [{ mode: 'choose', release: 'public' }, true, true, 'torrent', null, null],
    [{ mode: 'torrent_only', release: 'public' }, true, false, 'torrent', null, 'torrent_only_mode'],
    [{ mode: 'usenet_only', release: 'public' }, false, true, 'usenet', 'usenet_only_mode', null],
    [{ mode: 'choose', hashIndexers: 'amenzb', release: 'public' }, true, true, 'torrent', null, null],
    [{ mode: 'choose', hashIndexers: 'off', release: 'public' }, true, false, 'torrent', null, 'hash_indexer_missing'],
    [
      { mode: 'choose', hashIndexers: 'amenzbKeyless', prowlarr: 'both', release: 'public' },
      true,
      false,
      'torrent',
      null,
      'hash_indexer_missing',
    ],
    [
      { mode: 'usenet_only', hashIndexers: 'off', prowlarr: 'usenet', release: 'public' },
      false,
      false,
      'usenet',
      'usenet_only_mode',
      'hash_indexer_missing',
    ],
    [{ mode: 'choose', sabnzbd: 'off', release: 'public' }, true, false, 'torrent', null, 'sabnzbd_missing'],
    [
      { mode: 'usenet_only', sabnzbd: 'keyless', release: 'public' },
      false,
      false,
      'usenet',
      'usenet_only_mode',
      'sabnzbd_missing',
    ],
    [{ mode: 'choose', release: 'private' }, false, false, 'torrent', 'private_tracker', 'prowlarr_usenet_missing'],
    [
      { mode: 'usenet_only', hashIndexers: 'off', prowlarr: 'usenet', release: 'private' },
      false,
      true,
      'usenet',
      'usenet_only_mode',
      null,
    ],
    [
      { mode: 'choose', hashIndexers: 'off', prowlarr: 'usenet', release: 'private' },
      false,
      true,
      'usenet',
      'tracker_uncovered',
      null,
    ],
    [{ mode: 'choose', prowlarr: 'both', release: 'private' }, true, true, 'torrent', null, null],
    [
      { mode: 'choose', prowlarr: 'both', trackerMode: 'reachable', release: 'private' },
      true,
      true,
      'torrent',
      null,
      null,
    ],
    [
      { mode: 'choose', prowlarr: 'tracker', release: 'private' },
      true,
      false,
      'torrent',
      null,
      'prowlarr_usenet_missing',
    ],
    [{ mode: 'choose', prowlarr: 'unanswered', release: 'private' }, false, true, 'usenet', 'private_tracker', null],
    [
      { mode: 'choose', prowlarr: 'keyless', release: 'private' },
      false,
      false,
      'torrent',
      'private_tracker',
      'prowlarr_usenet_missing',
    ],
    [
      { mode: 'choose', prowlarr: 'both', trackerMode: 'public', release: 'private' },
      false,
      false,
      'torrent',
      'private_tracker',
      'private_trackers_off',
    ],
    [{ mode: 'torrent_only', prowlarr: 'both', release: 'private' }, true, false, 'torrent', null, 'torrent_only_mode'],
    [
      { mode: 'usenet_only', sabnzbd: 'off', prowlarr: 'both', release: 'private' },
      false,
      false,
      'usenet',
      'usenet_only_mode',
      'sabnzbd_missing',
    ],
    [
      { mode: 'choose', prowlarr: 'both', release: 'misfit' },
      false,
      false,
      'torrent',
      'episode_order',
      'episode_order',
    ],
    [{ mode: 'usenet_only', release: 'misfit' }, false, false, 'usenet', 'episode_order', 'episode_order'],
    [{ mode: 'choose', release: 'misfit', season: 'whole' }, false, false, 'torrent', 'episode_order', 'episode_order'],
    [{ mode: 'choose', release: 'public', season: 'split' }, true, false, 'torrent', null, 'split_season'],
    [
      { mode: 'usenet_only', release: 'public', season: 'split' },
      false,
      false,
      'usenet',
      'usenet_only_mode',
      'split_season',
    ],
    [{ mode: 'choose', release: 'public', season: 'whole' }, true, true, 'torrent', null, null],
    [{ mode: 'usenet_only', release: 'public', season: 'whole' }, false, true, 'usenet', 'usenet_only_mode', null],
    [
      { mode: 'choose', hashIndexers: 'off', prowlarr: 'usenet', release: 'private', season: 'whole' },
      false,
      true,
      'usenet',
      'tracker_uncovered',
      null,
    ],
    [
      { mode: 'choose', hashIndexers: 'off', release: 'public', season: 'split' },
      true,
      false,
      'torrent',
      null,
      'hash_indexer_missing',
    ],
    [
      { mode: 'usenet_only', sabnzbd: 'off', release: 'public', season: 'split' },
      false,
      false,
      'usenet',
      'usenet_only_mode',
      'sabnzbd_missing',
    ],
    [{ mode: 'torrent_only', release: 'public', season: 'split' }, true, false, 'torrent', null, 'torrent_only_mode'],
  ]
  for (const [c, torrent, usenet, protocol, torrentReason, usenetReason] of rows)
    assert.deepEqual(onBothShapes(c), { torrent, usenet, protocol, torrentReason, usenetReason }, JSON.stringify(c))
})

test('every combination of settings, release and season gets the same answer from both settings shapes', () => {
  let cases = 0
  for (const mode of MODES)
    for (const sabnzbd of Object.keys(SABNZBD) as (keyof typeof SABNZBD)[])
      for (const hashIndexers of Object.keys(HASH_INDEXERS) as (keyof typeof HASH_INDEXERS)[])
        for (const prowlarr of Object.keys(PROWLARR))
          for (const trackerMode of TRACKER_MODES)
            for (const release of Object.keys(RELEASES) as (keyof typeof RELEASES)[])
              for (const season of SEASONS) {
                const c: Case = { mode, sabnzbd, hashIndexers, prowlarr, trackerMode, release, season }
                const route = onBothShapes(c)
                const name = JSON.stringify(c)
                if (mode === 'torrent_only' || sabnzbd !== 'on' || release === 'misfit' || season === 'split')
                  assert.equal(route.usenet, false, name)
                if (mode === 'usenet_only' || release === 'misfit') assert.equal(route.torrent, false, name)
                if (mode !== 'choose') assert.equal(route.protocol, mode === 'torrent_only' ? 'torrent' : 'usenet')
                const routes = (settings: SendRouteSettings) => sendRoutes(settings, PROWLARR[prowlarr].coverage)
                const server = routes(serverSettings(c))
                const browser = routes(publicConfig(serverSettings(c)))
                assert.deepEqual(browser.readiness, server.readiness, name)
                assert.equal(browser.usenetReady, server.usenetReady, name)
                assert.equal(
                  browser.usenetLookupBlocked(RELEASES[release]),
                  server.usenetLookupBlocked(RELEASES[release]),
                  name,
                )
                cases++
              }
  assert.equal(cases, 3 * 3 * 4 * 6 * 3 * 3 * 3)
})

test('a single-protocol mode forces its protocol, and the server needs one named in choose mode', () => {
  const protocolFor = (mode: DownloadMode, requested?: DownloadProtocol) =>
    sendRoutes(serverSettings({ mode, release: 'public' })).protocolFor(requested)
  assert.equal(protocolFor('torrent_only'), 'torrent')
  assert.equal(protocolFor('torrent_only', 'torrent'), 'torrent')
  assert.equal(protocolFor('torrent_only', 'usenet'), 'mode_conflict')
  assert.equal(protocolFor('usenet_only'), 'usenet')
  assert.equal(protocolFor('usenet_only', 'torrent'), 'mode_conflict')
  assert.equal(protocolFor('choose'), 'protocol_required')
  assert.equal(protocolFor('choose', 'usenet'), 'usenet')
  assert.equal(protocolFor('choose', 'torrent'), 'torrent')
})

test('a chosen protocol stands in choose mode only', () => {
  const usenet = { requested: 'usenet' as const }
  assert.equal(onBothShapes({ mode: 'choose', release: 'public' }, usenet).protocol, 'usenet')
  assert.equal(onBothShapes({ mode: 'choose', release: 'public', season: 'split' }, usenet).protocol, 'usenet')
  assert.equal(onBothShapes({ mode: 'torrent_only', release: 'public' }, usenet).protocol, 'torrent')
  const torrent = { requested: 'torrent' as const }
  assert.equal(onBothShapes({ mode: 'usenet_only', release: 'public' }, torrent).protocol, 'usenet')
  assert.equal(onBothShapes({ mode: 'choose', release: 'misfit' }, usenet).protocol, 'usenet')
})

test('Usenet availability, when the browser passes it, decides whether a Usenet send can go now', () => {
  const usenet = (c: Case, availability: UsenetAvailability) => {
    const route = onBothShapes(c, { availability })
    return [route.usenet, route.usenetReason, route.protocol]
  }
  const privateOnly: Case = { mode: 'choose', hashIndexers: 'off', prowlarr: 'usenet', release: 'private' }
  assert.deepEqual(usenet(privateOnly, 'proven'), [true, null, 'usenet'])
  assert.deepEqual(usenet(privateOnly, 'pending'), [true, null, 'usenet'])
  assert.deepEqual(usenet(privateOnly, 'ruled_out'), [false, 'no_usenet_copy', 'torrent'])
  assert.deepEqual(usenet(privateOnly, 'unchecked'), [false, 'usenet_unchecked', 'torrent'])
  assert.deepEqual(usenet({ ...privateOnly, prowlarr: 'unanswered' }, 'proven'), [true, null, 'usenet'])
  assert.deepEqual(usenet({ mode: 'choose', hashIndexers: 'off', release: 'public' }, 'ruled_out'), [
    false,
    'hash_indexer_missing',
    'torrent',
  ])
  assert.deepEqual(usenet({ mode: 'choose', sabnzbd: 'off', release: 'public' }, 'proven'), [
    false,
    'sabnzbd_missing',
    'torrent',
  ])
  const split: Case = { mode: 'usenet_only', release: 'public', season: 'split' }
  assert.deepEqual(usenet(split, 'proven'), [false, 'split_season', 'usenet'])
  assert.deepEqual(usenet(split, 'ruled_out'), [false, 'no_usenet_copy', 'usenet'])
  assert.deepEqual(usenet(split, 'unchecked'), [false, 'split_season', 'usenet'], 'no check could open it')
  assert.deepEqual(usenet({ ...split, season: 'whole' }, 'proven'), [true, null, 'usenet'])
  assert.deepEqual(usenet({ mode: 'usenet_only', release: 'misfit' }, 'proven'), [false, 'episode_order', 'usenet'])
})

test('a pending Usenet copy keeps the send open until a check settles it', () => {
  const routes = sendRoutes(serverSettings({ mode: 'usenet_only', release: 'public' }))
  assert.equal(routes.send({}, publicRelease, { availability: 'pending' }).usenet.pending, true)
  assert.equal(routes.send({}, publicRelease, { availability: 'proven' }).usenet.pending, false)
  assert.equal(routes.send({}, publicRelease).usenet.pending, false)
})

test('an inseparable selection closes only a torrent route that was open, and otherwise keeps its reason', () => {
  const episode_selection = { covered: [1, 2], held: [1], target: [], wanted: [2], scope: 'inseparable' as const }
  const reason = (c: Case) =>
    sendRoutes(serverSettings(c), PROWLARR[c.prowlarr || 'off'].coverage).send(
      {},
      { ...RELEASES[c.release], episode_selection },
    ).torrent.reason
  assert.equal(reason({ mode: 'choose', release: 'public' }), 'inseparable')
  assert.equal(reason({ mode: 'torrent_only', release: 'private', prowlarr: 'both' }), 'inseparable')
  assert.equal(reason({ mode: 'usenet_only', release: 'public' }), 'usenet_only_mode')
  assert.equal(reason({ mode: 'torrent_only', release: 'private' }), 'private_tracker')
  assert.equal(reason({ mode: 'choose', release: 'private', prowlarr: 'usenet' }), 'tracker_uncovered')
  assert.equal(reason({ mode: 'choose', release: 'misfit' }), 'episode_order')
})

test('an inseparable selection has one reason for both protocols, set by whether its whole release is offered', () => {
  const episode_selection = { covered: [1, 2], held: [1], target: [], wanted: [2], scope: 'inseparable' as const }
  const release = { ...publicRelease, episode_selection }
  const split = { split_seasons: [1, 2] }
  const linked = { ...release, whole_release: { seasons: [1, 2], held: [] } }
  const routes = sendRoutes(serverSettings({ mode: 'choose', release: 'public' }))
  const reasons = (...[season, listed]: Parameters<typeof routes.send>) => {
    const { torrent, usenet } = routes.send(season, listed, { availability: 'proven' })
    return [torrent.reason, usenet.reason, usenet.refused]
  }
  assert.deepEqual(reasons({}, release), Array(3).fill('inseparable'))
  assert.deepEqual(reasons(split, linked), Array(3).fill('inseparable'))
  assert.deepEqual(reasons(split, release), Array(3).fill('inseparable_no_whole_release'))
  const usenet = (c: Partial<Case>) =>
    sendRoutes(serverSettings({ mode: 'usenet_only', release: 'public', ...c })).send(split, release).usenet.reason
  assert.equal(usenet({ mode: 'torrent_only' }), 'torrent_only_mode')
  assert.equal(usenet({ sabnzbd: 'off' }), 'sabnzbd_missing')
})

test('a split season refuses Usenet for its own files whatever else stands in the way', () => {
  const split = { split_seasons: [1, 2] }
  const release = { ...publicRelease, whole_release: { seasons: [1, 2], held: [] } }
  const refused = (mode: DownloadMode, changes: Partial<Case> = {}) =>
    sendRoutes(serverSettings({ mode, release: 'public', ...changes })).send(split, release).usenet.refused
  assert.equal(refused('choose'), 'split_season')
  assert.equal(refused('usenet_only', { sabnzbd: 'off' }), 'split_season')
  assert.equal(refused('torrent_only'), null, 'the mode sends no Usenet')
  const routes = sendRoutes(serverSettings({ mode: 'choose', release: 'public' }))
  assert.equal(routes.send({}, release).usenet.refused, null, 'a season TVDB does not split')
  assert.equal(routes.sendWhole(split, release)?.usenet.refused, null)
  assert.equal(routes.sendWhole({}, release), null, 'only a split season offers a whole release')
  assert.equal(routes.sendWhole(split, publicRelease), null, 'a release that covers this season only')
})

test('Usenet is looked up for a public hash with a hash indexer, and for a private release Prowlarr can search', () => {
  const blocked = (c: Omit<Case, 'release'>, release: Release) =>
    sendRoutes(serverSettings({ ...c, release: 'public' }), PROWLARR[c.prowlarr || 'off'].coverage).usenetLookupBlocked(
      release,
    )
  assert.equal(blocked({ mode: 'choose' }, publicRelease), null)
  assert.equal(blocked({ mode: 'choose', hashIndexers: 'amenzb' }, publicRelease), null)
  assert.equal(
    blocked({ mode: 'choose', hashIndexers: 'off', prowlarr: 'both' }, publicRelease),
    'hash_indexer_missing',
  )
  assert.equal(blocked({ mode: 'choose', prowlarr: 'usenet' }, privateRelease), null)
  assert.equal(blocked({ mode: 'choose', prowlarr: 'tracker' }, privateRelease), 'prowlarr_usenet_missing')
  assert.equal(blocked({ mode: 'choose', prowlarr: 'unanswered' }, privateRelease), null, 'not known to lack one')
  assert.equal(
    blocked({ mode: 'choose', prowlarr: 'usenet', trackerMode: 'public' }, privateRelease),
    'private_trackers_off',
  )
  assert.equal(
    blocked({ mode: 'choose', prowlarr: 'usenet' }, { ...privateRelease, private_sources: [] }),
    'no_usenet_source',
  )
  assert.equal(blocked({ mode: 'torrent_only' }, publicRelease), 'torrent_only_mode')
  assert.equal(blocked({ mode: 'usenet_only', sabnzbd: 'off' }, publicRelease), 'sabnzbd_missing')
  assert.equal(blocked({ mode: 'choose' }, RELEASES.misfit), 'episode_order')
})

test('background Usenet lookups run only where the mode allows Usenet and SABnzbd is set up', () => {
  const ready = (mode: DownloadMode, sabnzbd: keyof typeof SABNZBD) =>
    sendRoutes(serverSettings({ mode, sabnzbd, release: 'public' })).usenetReady
  assert.equal(ready('choose', 'on'), true)
  assert.equal(ready('usenet_only', 'on'), true)
  assert.equal(ready('torrent_only', 'on'), false)
  assert.equal(ready('choose', 'off'), false)
  assert.equal(ready('choose', 'keyless'), false)
  assert.equal(sendRoutes(null).usenetReady, false, 'nothing is looked up before the settings load')
  assert.equal(sendRoutes(null).usenetAllowed, false)
  assert.equal(sendRoutes(serverSettings({ mode: 'choose', sabnzbd: 'off', release: 'public' })).usenetAllowed, true)
})

test('a tracker is matched by name, ignoring case and surrounding spaces, and a missing name is never covered', () => {
  const covered = trackerCoverage(['AnimeBytes', ' BeyondHD '])
  assert.equal(covered('animebytes'), true)
  assert.equal(covered('  ANIMEBYTES'), true)
  assert.equal(covered('beyondhd'), true)
  assert.equal(covered('Nyaa'), false)
  assert.equal(covered(''), false)
  assert.equal(covered(undefined), false)
  assert.equal(trackerCoverage(['', '  '])(''), false)
})

test('a chosen NZB goes only over Usenet', () => {
  assert.equal(chosenNzbBlocked('usenet'), null)
  assert.equal(chosenNzbBlocked('torrent'), 'chosen_nzb')
})
