import assert from 'node:assert/strict'
import { test } from 'node:test'
import { downloadClients } from '../server/download-clients.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { usenetPrefetchEligible, usenetSearchSweepEligible } from '../server/usenet-prefetch.js'
import type { DownloadMode, DownloadSelection } from '../shared/download-contracts.js'
import type { Config, Release, ResultItem } from '../server/types.js'
import { sendRouteSentence } from '../shared/send-routes.js'
import {
  animetoshoMatch,
  baseConfig,
  installRouter,
  releaseFixture,
  resultFixture,
} from './support/download-fixtures.js'

const NZB = '7-0123456789abcdef0123'

const splitSeason = () =>
  resultFixture(
    [
      releaseFixture({
        part: undefined,
        selected_files: ['Show - 01.mkv'],
        whole_release: { seasons: [1, 2], held: [] },
      }),
    ],
    { split_seasons: [1, 2] },
  )

async function blocked(
  config: Config,
  selection: Omit<DownloadSelection, 'key' | 'release'>,
  results: unknown[] = [resultFixture([releaseFixture()])],
): Promise<[string, string][]> {
  const cleanup = installRouter({ calls: [], animetosho: () => animetoshoMatch() })
  try {
    const { review } = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, ...selection }], {
      kind: 'single',
      results: results as ResultItem[],
      clients: downloadClients(config),
    })
    return review.blocked.map(row => [row.code, row.reason])
  } finally {
    cleanup()
  }
}

test('a protocol the download mode does not send by is a mode conflict', async () => {
  const conflict = [['mode_conflict', 'The saved download mode does not allow this protocol.']]
  assert.deepEqual(await blocked(baseConfig({ download_mode: 'torrent_only' }), { protocol: 'usenet' }), conflict)
  assert.deepEqual(await blocked(baseConfig({ download_mode: 'usenet_only' }), { protocol: 'torrent' }), conflict)
})

test('choose mode needs a protocol named', async () => {
  assert.deepEqual(await blocked(baseConfig({ download_mode: 'choose' }), {}), [
    ['protocol_required', 'Choose a protocol for this release.'],
  ])
})

test('a Usenet send without SABnzbd is unconfigured, and says SABnzbd is what is missing', async () => {
  assert.deepEqual(await blocked(baseConfig({ sabnzbd_key: '' }), { protocol: 'usenet' }), [
    ['usenet_unconfigured', sendRouteSentence('sabnzbd_missing')],
  ])
  assert.deepEqual(await blocked(baseConfig({ download_mode: 'usenet_only', sabnzbd_url: '' }), {}), [
    ['usenet_unconfigured', sendRouteSentence('sabnzbd_missing')],
  ])
})

test('a public release with no hash indexer is unconfigured for Usenet, and says a hash indexer is missing', async () => {
  assert.deepEqual(await blocked(baseConfig({ animetosho_enabled: false }), { protocol: 'usenet' }), [
    ['usenet_unconfigured', sendRouteSentence('hash_indexer_missing')],
  ])
})

test("a split season's own files are refused over Usenet but go by torrent or as the whole release", async () => {
  const config = baseConfig()
  assert.deepEqual(await blocked(config, { protocol: 'usenet' }, [splitSeason()]), [
    ['split_season', sendRouteSentence('split_season')],
  ])
  assert.deepEqual(await blocked(config, { protocol: 'torrent' }, [splitSeason()]), [])
  assert.deepEqual(await blocked(config, { protocol: 'usenet', whole_release: true }, [splitSeason()]), [])
})

test('an inseparable selection is blocked over either protocol, and points to the whole release only where one is offered', async () => {
  const inseparable = (changes: Partial<Release> = {}) =>
    releaseFixture({
      episode_selection: { covered: [1, 2], held: [1], target: [], wanted: [2], scope: 'inseparable' },
      ...changes,
    })
  const split = { split_seasons: [1, 2] }
  const offered = 'The files cannot be separated safely. Use Download whole release to include all episodes.'
  const notOffered = 'The files cannot be separated safely, so this release cannot be downloaded for these episodes.'
  const cases: [unknown, string][] = [
    [resultFixture([inseparable()]), offered],
    [resultFixture([inseparable({ whole_release: { seasons: [1, 2], held: [] } })], split), offered],
    [resultFixture([inseparable()], split), notOffered],
  ]
  for (const [result, reason] of cases)
    for (const protocol of ['torrent', 'usenet'] as const)
      assert.deepEqual(await blocked(baseConfig({ download_mode: 'choose' }), { protocol }, [result]), [
        ['invalid', reason],
      ])
})

test('a chosen NZB is never sent by torrent', async () => {
  const sent = { protocol: 'torrent' as const, nzb: NZB }
  assert.deepEqual(await blocked(baseConfig({ download_mode: 'choose' }), sent), [
    ['invalid', sendRouteSentence('chosen_nzb')],
  ])
  assert.deepEqual(await blocked(baseConfig({ download_mode: 'torrent_only' }), { nzb: NZB }), [
    ['invalid', sendRouteSentence('chosen_nzb')],
  ])
})

test('background Usenet lookups run only in a mode that sends over Usenet, with SABnzbd set up', () => {
  const everything = (download_mode: DownloadMode, changes: Partial<Config> = {}) =>
    baseConfig({
      download_mode,
      prowlarr_enabled: true,
      prowlarr_url: 'http://prowlarr.test:9696',
      prowlarr_key: 'key',
      prowlarr_background_search: true,
      ...changes,
    })
  const gates = (config: Config) => [usenetPrefetchEligible(config), usenetSearchSweepEligible(config)]
  assert.deepEqual(gates(everything('torrent_only')), [false, false])
  assert.deepEqual(gates(everything('usenet_only')), [true, true])
  assert.deepEqual(gates(everything('choose')), [true, true])
  assert.deepEqual(gates(everything('choose', { sabnzbd_url: '' })), [false, false])
  assert.deepEqual(gates(everything('choose', { animetosho_enabled: false })), [false, true])
  assert.deepEqual(gates(everything('choose', { prowlarr_enabled: false })), [true, false])
  assert.deepEqual(gates(everything('choose', { prowlarr_background_search: false })), [true, false])
})
