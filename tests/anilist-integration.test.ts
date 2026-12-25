import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  createAniList,
  pickAniListSearchResult,
  type AniListOptions,
  type AniListTitleRequest,
  type MovieIdentity,
  type TitleKind,
} from '../server/anilist.js'
import { metadataPages, parseGraphQL } from './support/anilist.js'
import { assessTitle, assessedSeason } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { buildScanHistoryEntry } from '../server/history.js'
import { createScanService } from '../server/scan.js'
import { commitResults, currentResults } from '../server/current-results.js'
import { RELEASE_CHANGES_FILE, RESULTS_FILE } from '../server/paths.js'
import { loadReleaseChanges } from '../server/release-changes.js'
import { createScanCoordinator, scanCoordinator } from '../server/scan-coordinator.js'
import { seedResults } from './support/results.js'
import { resetRuntimeForTests } from './support/runtime.js'
import { planTorrents, wantedParts } from '../shared/download-plan.js'
import { seasonAnilistIds } from '../shared/season-parts.js'
import { normalizeReleasePreferences } from '../shared/settings.js'
import { groupResults } from '../frontend/src/utils.js'
import type { ChainEntry, JsonObject, LocalItem, LocalSeason, ReleaseCandidate, SeaDexEntry } from '../server/types.js'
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
  const resolved = await anilist.resolveTitle({ title: 'KissXSis', kind: 'series', requiredSeasons: [1] })
  assert.deepEqual(queries, ['KissXSis', 'Kiss X Sis'])
  assert.equal(resolved.groupId, 7593)
})

const recordedSearches: Record<string, JsonObject[]> = {
  'Fate/stay night: Unlimited Blade Works': [
    {
      id: 19603,
      format: 'TV',
      seasonYear: 2014,
      episodes: 13,
      title: {
        romaji: 'Fate/stay night: Unlimited Blade Works',
        english: 'Fate/stay night: Unlimited Blade Works',
        native: 'Fate/stay night [Unlimited Blade Works]',
      },
    },
    {
      id: 20792,
      format: 'TV',
      seasonYear: 2015,
      episodes: 13,
      title: {
        romaji: 'Fate/stay night: Unlimited Blade Works 2nd Season',
        english: 'Fate/stay night: Unlimited Blade Works 2nd Season',
        native: 'Fate/stay night [Unlimited Blade Works] 2ndシーズン',
      },
    },
    {
      id: 6922,
      format: 'MOVIE',
      seasonYear: 2010,
      episodes: 1,
      title: {
        romaji: 'Fate/stay night Movie: UNLIMITED BLADE WORKS',
        english: 'Fate/stay night: Unlimited Blade Works (Movie)',
        native: '劇場版 Fate/stay night UNLIMITED BLADE WORKS',
      },
    },
    {
      id: 21318,
      format: 'SPECIAL',
      seasonYear: 2015,
      episodes: 1,
      title: {
        romaji: 'Fate/stay night: Unlimited Blade Works 2nd Season - sunny day',
        english: 'Fate/stay night: Unlimited Blade Works 2nd Season - sunny day',
        native: 'Fate/stay night [Unlimited Blade Works] 2ndシーズン - sunny day',
      },
    },
  ],
  X: [
    { id: 155, format: 'MOVIE', seasonYear: 1996, episodes: 1, title: { romaji: 'X', native: 'X -エックス-' } },
    {
      id: 2729,
      format: 'MUSIC',
      seasonYear: null,
      episodes: 1,
      title: { romaji: 'X² double X', english: 'X²', native: 'X² ダブルエックス' },
    },
    {
      id: 156,
      format: 'TV',
      seasonYear: 2001,
      episodes: 24,
      title: { romaji: 'X (TV)', english: 'X (TV)', native: 'X−エックス− (TV)' },
    },
    {
      id: 9613,
      format: 'TV',
      seasonYear: 1964,
      episodes: 59,
      title: { romaji: 'Big X', english: 'Big X', native: 'ビッグX' },
    },
    { id: 595, format: 'OVA', seasonYear: 2001, episodes: 1, title: { romaji: 'X OVA', native: 'エックス' } },
  ],
}

function recordedAniList(options: AniListOptions = {}, answers = recordedSearches) {
  const searched: string[] = []
  const media = new Map(
    Object.values(answers)
      .flat()
      .map(entry => [entry.id as number, { ...entry, type: 'ANIME', relations: { edges: [] } }]),
  )
  const anilist = createAniList({
    now: () => 1_000_000,
    sleep: async () => {},
    ...options,
    fetch: async (_url, init) => {
      const { variables, pages } = parseGraphQL(init)
      if (variables.t === undefined) return Response.json({ data: metadataPages(pages, id => media.get(id)!) })
      searched.push(variables.t)
      return Response.json({ data: { Page: { media: answers[variables.t] ?? [] } } })
    },
  })
  return { anilist, searched }
}

test('a movie resolves to its own AniList entry when a series shares its title, and a series resolves as before', async () => {
  for (const [title, movie, series] of [
    ['Fate/stay night: Unlimited Blade Works', 6922, 19603],
    ['X', 155, 9613],
  ] as const) {
    const asked = async (kind: TitleKind) => {
      const { anilist } = recordedAniList()
      const { chain, groupId } = await anilist.resolveTitle({ title, kind, requiredSeasons: [0] })
      assert.equal(chain[0].id, groupId)
      return groupId
    }
    assert.equal(await asked('movie'), movie, `${title} as a movie`)
    assert.equal(await asked('series'), series, `${title} as a series`)
  }
})

test('among equally good titles a movie takes a Movie entry, then another single episode, then what a series would', async () => {
  const entry = (id: number, format: string, seasonYear: number, episodes: number, romaji = 'Show') => ({
    id,
    format,
    seasonYear,
    episodes,
    title: { romaji },
  })
  const picked = async (title: string, answer: JsonObject[]) =>
    (
      await recordedAniList({}, { [title]: answer }).anilist.resolveTitle({
        title,
        kind: 'movie',
        requiredSeasons: [0],
      })
    ).groupId
  const ova = entry(1, 'OVA', 2001, 3)
  const series = entry(2, 'TV', 2005, 12)
  const special = entry(3, 'SPECIAL', 2010, 1)
  const movie = entry(4, 'MOVIE', 2015, 1, 'Show Movie')
  assert.equal(await picked('Show', [ova, series, special, movie]), 4)
  assert.equal(await picked('Show', [ova, series, special]), 3)
  assert.equal(await picked('Show', [ova, series]), 2)
  const unrelated = entry(5, 'MOVIE', 1990, 1, 'Another')
  assert.equal(await picked('Show Movie', [unrelated, series, movie]), 4, 'A title that has the mark still matches')
})

test('a movie takes the film of its year, and Radarr’s other titles only lead to an entry that can be a film', () => {
  const entry = (id: number, format: string, seasonYear: number | null, episodes: number, title: JsonObject) => ({
    id,
    format,
    seasonYear,
    episodes,
    title,
  })
  const picked = (answer: JsonObject[], title: string, identity: MovieIdentity) =>
    pickAniListSearchResult(answer, title, 'movie', identity)?.id
  const remake = [
    entry(1, 'MOVIE', 1984, 1, { english: 'Show' }),
    entry(2, 'MOVIE', 2019, 1, { english: 'Show' }),
    entry(3, 'TV', 2021, 12, { english: 'Show' }),
  ]
  assert.equal(picked(remake, 'Show', { year: 2019 }), 2)
  assert.equal(picked(remake, 'Show', { year: 2020 }), 2, 'Radarr can date a film by a later release')
  assert.equal(picked(remake, 'Show', { year: 1984 }), 1)
  assert.equal(picked(remake, 'Show', { year: 2022 }), 1, 'No film of the year, so the title decides as without one')
  assert.equal(picked(remake, 'Show (2019)', {}), 2)
  assert.equal(
    picked([remake[0], entry(4, 'OVA', null, 1, { english: 'Show' })], 'Show', { year: 1999 }),
    4,
    'An entry without a year is not ruled out by it',
  )
  assert.equal(
    picked(
      [
        entry(5, 'TV', 2018, 12, { english: 'Another', native: '別' }),
        entry(6, 'MOVIE', 2018, 1, { english: 'Another: Reborn' }),
        entry(7, 'MOVIE', 2018, 1, { romaji: 'Betsu Movie' }),
      ],
      'Another - The Movie',
      { year: 2018, otherTitles: ['別', 'Betsu'] },
    ),
    7,
  )
})

test('a movie’s match cached by an earlier version is looked up again once, and a series’ is not', async t => {
  const title = 'Fate/stay night: Unlimited Blade Works'
  const dir = mkdtempSync(join(tmpdir(), 'seadex-movie-lookup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cacheFile = join(dir, 'anilist_cache.json')
  writeFileSync(
    cacheFile,
    JSON.stringify({
      [`lookup:v3:${title}`]: { id: 19603, format: 'TV' },
      [`movie-lookup:v1:${title}`]: { id: 19603, format: 'TV' },
    }),
  )

  const { anilist, searched } = recordedAniList({ cacheFile })
  const series = await anilist.resolveTitle({ title, kind: 'series', requiredSeasons: [1] })
  assert.equal(series.groupId, 19603)
  assert.deepEqual(searched, [])
  const movie = await anilist.resolveTitle({ title, kind: 'movie', requiredSeasons: [0] })
  assert.equal(movie.groupId, 6922)
  assert.deepEqual(searched, [title])
  anilist.flush()

  const restarted = recordedAniList({ cacheFile })
  const saved = await restarted.anilist.resolveTitle({ title, kind: 'movie', requiredSeasons: [0] })
  assert.equal(saved.groupId, 6922)
  assert.deepEqual(restarted.searched, [])
})

test('a movie and a series with the same title in one library each keep their own match', async () => {
  const title = 'Fate/stay night: Unlimited Blade Works'
  for (const kinds of [
    ['series', 'movie'],
    ['movie', 'series'],
  ] as const) {
    const { anilist, searched } = recordedAniList()
    const requests = kinds.map((kind): AniListTitleRequest => ({
      title,
      kind,
      requiredSeasons: [kind === 'movie' ? 0 : 1],
    }))
    const looked: string[] = []
    await anilist.warm(requests, name => looked.push(name))
    assert.deepEqual(looked, [title, title])
    const matches = Object.fromEntries(
      await Promise.all(
        requests.map(async request => [request.kind, (await anilist.resolveTitle(request)).chain[0].id]),
      ),
    )
    assert.deepEqual(matches, { movie: 6922, series: 19603 })
    assert.equal(searched.length, 2, 'Resolving the titles asks for nothing warming already found')
  }
})

test('the first scan after the update matches movies again, keeps every other match, and announces nothing', async t => {
  const title = 'Fate/stay night: Unlimited Blade Works'
  const dir = mkdtempSync(join(tmpdir(), 'seadex-movie-scan-'))
  const saved = [RESULTS_FILE, RELEASE_CHANGES_FILE].map(
    file => [file, existsSync(file) ? readFileSync(file) : null] as const,
  )
  t.after(() => {
    for (const [file, content] of saved) {
      if (content) writeFileSync(file, content)
      else rmSync(file, { force: true })
    }
    rmSync(dir, { recursive: true, force: true })
    resetRuntimeForTests()
  })
  resetRuntimeForTests()
  rmSync(RELEASE_CHANGES_FILE, { force: true })

  const movie: LocalItem = { arr: 'Radarr', id: 7, title, seasons: { 0: { groups: [], size: 0 } } }
  const series: LocalItem = { arr: 'Sonarr', id: 3, title, seasons: { 1: local(13) } }
  const matchedByHand: LocalItem = { arr: 'Radarr', id: 8, title: 'X', seasons: { 0: { groups: [], size: 0 } } }
  const listing = (id: number, episodes: number): [number, SeaDexEntry] => {
    const hash = id.toString(16).padStart(40, '0')
    const candidate = release(numbers(episodes))
    const torrents = [{ hash, files: candidate.source_files! }]
    return [id, seadexEntry([{ ...candidate, info_hashes: [hash], torrent_files: torrents }])]
  }
  const sources = new Map([listing(6922, 1), listing(19603, 13), listing(155, 1), listing(156, 24), listing(9613, 59)])
  const matchedBefore = (item: LocalItem, id: number, episodeCount: number) =>
    assessTitle({
      item,
      chain: [{ season: 1, id, ids: [id], episodeCount, parts: [{ id, episodeCount }] }],
      catalog: sources,
      libraryKey: `${item.arr}:item${item.id}`,
      arrUrl: null,
    })
  const preferences = JSON.stringify(normalizeReleasePreferences(DEFAULT_CONFIG.release_preferences))
  await commitResults(
    [...matchedBefore(movie, 19603, 13), ...matchedBefore(series, 19603, 13), ...matchedBefore(matchedByHand, 156, 24)],
    '2026-12-01T00:00:00.000Z',
    { assessment: `[${preferences},true,{"season_scope":9}]` },
  )
  const cacheFile = join(dir, 'anilist_cache.json')
  writeFileSync(cacheFile, JSON.stringify({ [`lookup:v3:${title}`]: { id: 19603, format: 'TV' } }))
  const { anilist, searched } = recordedAniList({ cacheFile })

  await createScanService({
    localItems: async () => [movie, series, matchedByHand],
    seadexBest: async () => sources,
    loadUserRules: () => ({ mappings: { 'Radarr:item8': 156 }, exclusions: [] }),
    anilist,
    onScanFinished: () => {},
    autoNotifyNew: async () => 0,
    recordScanHistory: async (comparison, at) => buildScanHistoryEntry(comparison, at),
  }).run(DEFAULT_CONFIG)

  assert.equal(scanCoordinator().statusFields().error, null)
  assert.deepEqual(
    Object.fromEntries(currentResults().results.map(result => [result.library_key, result.anilist_id])),
    { 'Radarr:item7': 6922, 'Sonarr:item3': 19603, 'Radarr:item8': 156 },
  )
  assert.deepEqual(searched, [title], 'Only the movie without a match set by hand is looked up')
  assert.deepEqual(loadReleaseChanges(), {})
})
