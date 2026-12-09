import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAniList, pickAniListSearchResult } from '../server/anilist.js'
import { assessTitle, assessedSeason } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { buildScanHistoryEntry } from '../server/history.js'
import { createScanService } from '../server/scan.js'
import { currentResults } from '../server/current-results.js'
import { createScanCoordinator, scanCoordinator } from '../server/scan-coordinator.js'
import { seedResults } from './support/results.js'
import { planTorrents, wantedParts } from '../shared/download-plan.js'
import { seasonAnilistIds } from '../shared/season-parts.js'
import { groupResults } from '../frontend/src/utils.js'
import type { ChainEntry, LocalItem, LocalSeason, ReleaseCandidate, SeaDexEntry } from '../server/types.js'
import { libraryResults } from '../server/results-view.js'

function chain(...counts: number[]): ChainEntry[] {
  return counts.map((count, index) => ({
    season: index + 1,
    id: 100 + index,
    ids: [100 + index],
    episodeCount: count,
    parts: [{ id: 100 + index, episodeCount: count }],
  }))
}

function local(count: number): LocalSeason {
  return {
    groups: ['Old'],
    size: 1,
    episode_count: count,
    episode_numbers: Array.from({ length: count }, (_, index) => index + 1),
  }
}

function show(seasons: Record<number, LocalSeason>): LocalItem {
  return { arr: 'Sonarr', id: 1, title: 'Continuous anime', seasons }
}

function release(episodes: number[], season?: number): ReleaseCandidate {
  const files = episodes.map(episode => ({
    name: season
      ? `Anime.S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}.mkv`
      : `Anime - ${String(episode).padStart(3, '0')}.mkv`,
    length: 10,
  }))
  return {
    releaseGroup: 'Best',
    tracker: 'Nyaa',
    quality: '1080p',
    tags: [],
    size: files.length * 10,
    file_count: files.length,
    info_hashes: ['a'.repeat(40)],
    is_best: true,
    source_files: files,
    torrent_files: [{ hash: 'a'.repeat(40), files }],
  }
}

function catalog(candidate: ReleaseCandidate): Map<number, SeaDexEntry> {
  return new Map([[100, seadexEntry([candidate], { url: 'https://seadex.moe/100' })]])
}

const numbers = (count: number, offset = 0) => Array.from({ length: count }, (_, index) => offset + index + 1)

test('continuous mappings accept a verified season-specific torrent without requiring preceding episodes', () => {
  const item = show({ 1: local(20), 2: local(21), 3: local(22) })
  const candidate = release(numbers(21), 2)
  const result = assessedSeason(
    assessTitle({
      item,
      chain: chain(63),
      catalog: catalog(candidate),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    2,
  )
  assert.equal(result.status, 'upgrade')
  // Its files are the split season's 21 episodes and nothing else, so the season takes the torrent whole.
  assert.equal(result.releases[0].selected_files, undefined)
  assert.equal(result.releases[0].target, true)
})

test('file counts do not prove absolute episode coverage when there are gaps', () => {
  const item = show({ 1: local(20), 2: local(21), 3: local(22) })
  const candidate = release([...numbers(20), ...numbers(21, 41)])
  const result = assessedSeason(
    assessTitle({
      item,
      chain: chain(63),
      catalog: catalog(candidate),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    2,
  )
  assert.equal(result.match_status, 'matched')
  assert.equal(result.status, 'uncovered')
  assert.deepEqual(result.releases, [])
})

test('partial absolute batches use episode numbers rather than positions within the file list', () => {
  const item = show({ 1: local(20), 2: local(21), 3: local(22) })
  const result = assessedSeason(
    assessTitle({
      item,
      chain: chain(63),
      catalog: catalog(release(numbers(71, 9))),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    2,
  )
  assert.equal(result.releases[0].selected_files?.[0], 'Anime - 021.mkv')
  assert.equal(result.releases[0].selected_files?.at(-1), 'Anime - 041.mkv')
  assert.equal(result.best_size, 210)
})

test('known Sonarr totals can align continuous seasons when explicit episode lists are unavailable', () => {
  const item = show({
    1: { groups: [], size: 0, episode_count: 20 },
    2: { groups: [], size: 0, episode_count: 21 },
    3: { groups: [], size: 0, episode_count: 22 },
  })
  const result = assessedSeason(
    assessTitle({
      item,
      chain: chain(63),
      catalog: catalog(release(numbers(63))),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    2,
  )
  assert.equal(result.releases[0].selected_files?.[0], 'Anime - 021.mkv')
  assert.equal(result.releases[0].selected_files?.length, 21)
})

test('continuous mappings do not offer unverified whole torrents based on file count alone', () => {
  const item = show({ 1: local(20), 2: local(21), 3: local(22) })
  const candidate = { ...release(numbers(63)), source_files: undefined, torrent_files: undefined }
  const result = assessedSeason(
    assessTitle({
      item,
      chain: chain(63),
      catalog: catalog(candidate),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    2,
  )
  assert.equal(result.status, 'uncovered')
  assert.deepEqual(result.releases, [])
})

test('confirming the same continuous AniList entry manually preserves its season episode offset', () => {
  const item = show({ 1: local(20), 2: local(21), 3: local(22) })
  const entries = chain(63)
  const result = assessedSeason(
    assessTitle({
      item,
      chain: entries,
      catalog: catalog(release(numbers(63))),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      matches: new Map([[2, { entry: entries[0], ids: [100] }]]),
    }),
    2,
  )
  assert.equal(result.season_mapping_override, true)
  assert.equal(result.releases[0].selected_files?.[0], 'Anime - 021.mkv')
  assert.equal(result.releases[0].selected_files?.at(-1), 'Anime - 041.mkv')
})

test('a manual match to a different anime does not inherit a continuous season offset', () => {
  const item = show({ 1: local(20), 2: local(21), 3: local(22) })
  const manual = { ...chain(21)[0], id: 900, ids: [900], parts: [{ id: 900, episodeCount: 21 }] }
  const sources = catalog(release(numbers(63)))
  sources.set(900, seadexEntry([release(numbers(21))], { url: 'https://seadex.moe/900' }))
  const result = assessedSeason(
    assessTitle({
      item,
      chain: chain(63),
      catalog: sources,
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      matches: new Map([[2, { entry: manual, ids: [900] }]]),
    }),
    2,
  )
  assert.equal(result.anilist_id, 900)
  assert.equal(result.status, 'upgrade')
  assert.equal(result.best_size, 210)
})

test('a full continuous-series scan resolves all seasons and publishes the correct deduplicated download scope', async () => {
  for (const groupCours of [false, true]) {
    const counts = [20, 21, 22, 28, 18, 22, 20, 16, 22, 16, 7, 17, 36, 51, 26, 24]
    const item = show(Object.fromEntries([...counts, 52].map((count, index) => [index + 1, local(count)])))
    let clock = 10_000
    const mediaNode = (id: number): Record<string, unknown> => ({
      id,
      type: 'ANIME',
      format: 'TV',
      title: { english: id === 100 ? 'Original series' : groupCours ? `Sequel Part ${id - 100}` : `Sequel ${id}` },
      episodes: id === 100 ? 366 : 13,
      relations: { edges: id < 104 ? [{ relationType: 'SEQUEL', node: { id: id + 1, type: 'ANIME' } }] : [] },
    })
    const anilist = createAniList({
      now: () => clock,
      sleep: async delay => {
        clock += delay
      },
      fetch: async (_url, init) => {
        const { variables } = JSON.parse(String(init?.body || '{}')) as { variables: { t?: string; ids?: number[] } }
        if (variables.t) return Response.json({ data: { Page: { media: [mediaNode(100)] } } })
        const ids = variables.ids ?? []
        return Response.json({ data: { Page: { media: ids.map(mediaNode) } } })
      },
    })
    const sources = new Map<number, SeaDexEntry>()
    for (const id of [100, 101, 102, 103, 104]) {
      const hash = id.toString(16).padStart(40, '0')
      const candidate = release(numbers(id === 100 ? 366 : 13))
      candidate.info_hashes = [hash]
      candidate.torrent_files = [{ hash, files: candidate.source_files! }]
      sources.set(id, seadexEntry([candidate], { url: `https://seadex.moe/${id}` }))
    }
    createScanCoordinator()
    await seedResults([])
    await createScanService({
      localItems: async () => [item],
      seadexBest: async () => sources,
      loadUserRules: () => ({ mappings: {}, season_mappings: { 'Sonarr:item1:2': [100] }, exclusions: [] }),
      anilist,
      recordReleaseChanges: async () => {},
      autoNotifyNew: async () => 0,
      recordScanHistory: async (comparison, at) => buildScanHistoryEntry(comparison, at),
    }).run(DEFAULT_CONFIG)
    const results = currentResults().results
    assert.equal(scanCoordinator().statusFields().error, null)
    assert.equal(results.length, 17)
    assert.equal(groupResults(libraryResults(results)).length, 1)
    assert.ok(results.every(result => result.match_status === 'matched' && result.status === 'upgrade'))
    assert.deepEqual(seasonAnilistIds(results[16]), [101, 102, 103, 104])
    assert.equal(results[1].releases[0].selected_files?.[0], 'Anime - 021.mkv')
    assert.equal(results[15].releases[0].selected_files?.at(-1), 'Anime - 366.mkv')
    const parts = results.flatMap(result => wantedParts(result).map(part => ({ result, part })))
    const plan = planTorrents(
      parts.map(({ result, part }) => ({ release: result.releases[part.options[0].index], category: 'anime' })),
    )
    assert.equal(
      plan.length,
      5,
      'Sixteen original seasons share one torrent; four sequel cours keep their own torrents',
    )
    assert.equal(
      plan.find(torrent => torrent.hash === (100).toString(16).padStart(40, '0'))?.selectedFiles?.length,
      366,
    )
  }
})

test('year-aware title picking replaces non-year defaults and prefers literal matches', async () => {
  const queries: string[] = []
  const anilist = createAniList({
    now: () => 10_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body || '{}')) as { variables: { t?: string; ids?: number[] } }
      if (variables.t) {
        queries.push(String(variables.t))
        return Response.json({
          data: {
            Page: {
              media: [
                { id: 5760, format: 'TV', seasonYear: 1969, title: { english: 'Dororo' } },
                { id: 101347, format: 'TV', seasonYear: 2019, title: { english: 'Dororo' } },
              ],
            },
          },
        })
      }
      return Response.json({
        data: {
          Page: {
            media: (variables.ids || []).map(id => ({
              id,
              type: 'ANIME',
              format: 'TV',
              episodes: 24,
              title: { english: 'Dororo' },
              relations: { edges: [] },
            })),
          },
        },
      })
    },
  })
  const resolved = await anilist.resolveTitle({ title: 'Dororo (2019)', requiredSeasons: [1] })
  assert.equal(resolved.groupId, 101347)
  assert.equal(queries[0], 'Dororo')
})

test('literal title matches outrank approximate long-vowel romanization matches', () => {
  const match = pickAniListSearchResult(
    [
      { id: 1, format: 'TV', seasonYear: 2010, title: { english: 'Toko' } },
      { id: 2, format: 'TV', seasonYear: 2020, title: { english: 'Touko' } },
    ],
    'Touko',
  )
  assert.equal(match?.id, 2)
})

const kissXSisCandidates = [
  { id: 5042, format: 'OVA', seasonYear: 2009, title: { romaji: 'kiss×sis', english: 'Kiss x Sis' } },
  { id: 7593, format: 'TV', seasonYear: 2010, title: { romaji: 'kiss×sis (TV)', native: 'kiss×sis (TV)' } },
]

test('a TV series disambiguated with "(TV)" outranks its same-named OVA', async () => {
  assert.equal(pickAniListSearchResult(kissXSisCandidates, 'KissXSis')?.id, 7593)
  const queries: string[] = []
  const anilist = createAniList({
    now: () => 10_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body || '{}')) as { variables: { t?: string; ids?: number[] } }
      if (variables.t) {
        queries.push(String(variables.t))
        return Response.json({ data: { Page: { media: variables.t === 'Kiss X Sis' ? kissXSisCandidates : [] } } })
      }
      return Response.json({
        data: {
          Page: {
            media: (variables.ids || []).map(id => ({
              id,
              type: 'ANIME',
              format: 'TV',
              episodes: 12,
              title: { romaji: 'kiss×sis (TV)' },
              relations: { edges: [] },
            })),
          },
        },
      })
    },
  })
  const resolved = await anilist.resolveTitle({ title: 'KissXSis', requiredSeasons: [1] })
  assert.deepEqual(queries, ['KissXSis', 'Kiss X Sis'])
  assert.equal(resolved.groupId, 7593)
})
