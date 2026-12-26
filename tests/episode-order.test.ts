import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { replayCatalog } from './support/seadex-replay.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { downloadClients } from '../server/download-clients.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { prefetchPlan } from '../server/usenet-prefetch.js'
import { usenetAvailability } from '../server/usenet-copies.js'
import { releaseIdentity } from '../shared/releases.js'
import type { DownloadProtocol, ReviewKind } from '../shared/download-contracts.js'
import { normalizeResults } from '../server/result-model.js'
import type { Config } from '../server/types.js'

test('saved results keep an exclusion’s kind and counts, and older results without a kind still load', () => {
  const saved = (fields: Record<string, unknown>) => [
    {
      key: 'show',
      arr: 'Sonarr',
      title: 'Show',
      season: 2,
      status: 'upgrade',
      releases: [{ kind: 'best', releaseGroup: 'NAN0', tracker: 'Nyaa', info_hashes: ['a'.repeat(40)], ...fields }],
    },
  ]
  const [current] = normalizeResults(
    saved({
      excluded_by: 'Does not fit',
      excluded_kind: 'episode_order',
      episode_misfit: { release_episodes: 30, series_episodes: 13, episode_order: 'dvd' },
    }),
  )
  assert.equal(current.releases[0].excluded_kind, 'episode_order')
  assert.deepEqual(current.releases[0].episode_misfit, {
    release_episodes: 30,
    series_episodes: 13,
    episode_order: 'dvd',
  })
  const [older] = normalizeResults(saved({ excluded_by: 'Ignored tracker' }))
  assert.equal(older.releases[0].excluded_by, 'Ignored tracker')
  assert.equal(older.releases[0].excluded_kind, undefined)
  const [unknown] = normalizeResults(saved({ excluded_by: 'Something', excluded_kind: 'future-kind' }))
  assert.equal(unknown.releases[0].excluded_kind, undefined)
})

test('the download preflight rejects a release excluded for its episode order, alone or in a batch, by torrent or Usenet', async () => {
  const items = JSON.parse(
    readFileSync(new URL('../../tests/fixtures/seadex/panty-stocking-s2.json', import.meta.url), 'utf8'),
  ).items
  const { result } = await replayCatalog(items, {
    season: 2,
    seasons: [{ season: 2, episodes: 13, parts: [{ alid: 151799, episodes: 13 }] }],
    episodeOrder: 'dvd',
    own: ['GetItTwisted'],
  })
  const index = result.releases.findIndex(release => release.releaseGroup === 'NAN0')
  const reason =
    "Doesn't fit your episode order: NAN0 numbers Season 2 as 30 episodes, but your series uses DVD order, which has 13. Sonarr would import its files onto the wrong episodes."
  assert.equal(result.releases[index].excluded_by, reason)
  const config: Config = { ...DEFAULT_CONFIG, qbittorrent_url: '', download_mode: 'choose' }
  const pick = (key: string, protocol: DownloadProtocol = 'torrent') => ({
    key,
    release: index,
    identity: releaseIdentity(result.releases[index]),
    protocol,
  })
  const plan = async (kind: ReviewKind, selections: ReturnType<typeof pick>[]) => {
    const planned = await buildDownloadPlan(config, selections, {
      results: [
        { ...result, key: 'row' },
        { ...result, key: 'other' },
      ],
      clients: downloadClients(config),
      kind,
    })
    assert.ok('review' in planned)
    return planned.review.blocked.map(row => [row.key, row.code, row.reason])
  }
  assert.deepEqual(await plan('single', [pick('row')]), [['row', 'invalid', reason]])
  assert.deepEqual(await plan('single', [pick('row', 'usenet')]), [['row', 'invalid', reason]])
  assert.deepEqual(await plan('bulk', [pick('row'), pick('other')]), [
    ['row', 'invalid', reason],
    ['other', 'invalid', reason],
  ])
})

test('no Usenet lookup or search is started for a release excluded for its episode order', async () => {
  const items = JSON.parse(
    readFileSync(new URL('../../tests/fixtures/seadex/panty-stocking-s2.json', import.meta.url), 'utf8'),
  ).items
  const { result } = await replayCatalog(items, {
    season: 2,
    seasons: [{ season: 2, episodes: 13, parts: [{ alid: 151799, episodes: 13 }] }],
  })
  const index = result.releases.findIndex(release => release.releaseGroup === 'NAN0')
  const swept = prefetchPlan([result]).flatMap(entry => entry.releases.map(release => release.releaseGroup))
  assert.deepEqual(swept, ['GetItTwisted'])
  const config: Config = { ...DEFAULT_CONFIG, download_mode: 'choose', animetosho_enabled: true }
  const row = { key: result.key, release: index }
  const answered = await usenetAvailability(
    config,
    [{ ...row, identity: releaseIdentity(result.releases[index]) }],
    [result],
    {
      search: [row],
      verify: [row],
    },
  )
  assert.deepEqual(answered, [])
})
