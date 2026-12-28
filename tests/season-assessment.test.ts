import assert from 'node:assert/strict'
import { test } from 'node:test'
import { seriesEpisodes } from '../server/library.js'
import { applyUserRulesToResults } from '../server/user-rules.js'
import type { ChainEntry, LocalItem, LocalSeason, ReleaseCandidate, SeaDexEntry } from '../server/types.js'
import type { Release, ReleasePreferences, ResultItem, TrackerMode } from '../shared/contracts.js'
import { episodeRangeLabel } from '../shared/releases.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import { assessTitle, assessedSeason, DEFAULT_ASSESSMENT } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'
import { replayTitle } from './support/seadex-replay.js'

let created = 0
const nextHash = () => '0123456789abcdef'[created++ % 16].repeat(40)

function release(group: string, names: string[], length = 1_000_000): ReleaseCandidate {
  const files = names.map((name, index) => ({ name, length: length + index }))
  const hash = nextHash()
  return {
    releaseGroup: group,
    tracker: 'Nyaa',
    quality: '1080p',
    tags: [],
    size: files.reduce((sum, file) => sum + file.length, 0),
    file_count: files.length,
    info_hashes: [hash],
    is_best: true,
    source_files: files,
    torrent_files: [{ hash, files }],
  }
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)
const pad = (number: number) => String(number).padStart(2, '0')
const labelled = (group: string, season: number, episodes: number[]) =>
  episodes.map(episode => `[${group}] Anime - S${pad(season)}E${pad(episode)}.mkv`)
const unlabelled = (group: string, episodes: number[]) =>
  episodes.map(episode => `[${group}] Anime - ${pad(episode)}.mkv`)

interface Special {
  episodeNumber: number
  title: string
  airDate?: string
  absoluteEpisodeNumber?: number
}

function sonarrEpisodes(
  seasons: Record<number, number>,
  {
    absolute = true,
    specials = [],
    absoluteFrom = {},
  }: { absolute?: boolean; specials?: Special[]; absoluteFrom?: Record<number, number> } = {},
) {
  let place = 0
  return [
    ...specials.map(special => ({ seasonNumber: 0, ...special })),
    ...Object.entries(seasons).flatMap(([season, count]) => {
      const from = absoluteFrom[Number(season)]
      if (from) place = from - 1
      return range(1, count).map(episodeNumber => ({
        seasonNumber: Number(season),
        episodeNumber,
        ...(absolute ? { absoluteEpisodeNumber: ++place } : {}),
      }))
    }),
  ]
}

const localSeason = (count: number, holding?: string): LocalSeason => ({
  groups: holding ? [holding] : [],
  size: 0,
  ...(holding ? { groups_by_episode: { [holding]: range(1, count) } } : {}),
})

const entry = (season: number, id: number, ...partCounts: (number | null)[]): ChainEntry => ({
  season,
  id,
  ids: partCounts.map((_, index) => id + index),
  episodeCount: partCounts.includes(null) ? null : partCounts.reduce<number>((sum, count) => sum + (count ?? 0), 0),
  parts: partCounts.map((count, index) => ({ id: id + index, episodeCount: count })),
})

function assess(options: {
  seasons: Record<number, number>
  season: number
  chain: ChainEntry[]
  best: Map<number, SeaDexEntry>
  episodes?: ReturnType<typeof sonarrEpisodes>
  episodeOrder?: string
  holding?: string
  preferences?: Partial<ReleasePreferences>
  trackers?: TrackerMode
}): ResultItem {
  const seasons = Object.fromEntries(
    Object.entries(options.seasons).map(([season, count]) => [season, localSeason(count, options.holding)]),
  )
  const item: LocalItem = {
    arr: 'Sonarr',
    id: 1,
    title: 'Anime',
    episodes: seriesEpisodes(options.episodes || sonarrEpisodes(options.seasons)),
    ...(options.episodeOrder ? { episode_order: options.episodeOrder } : {}),
    seasons,
  }
  return assessedSeason(
    assessTitle({
      item,
      chain: options.chain,
      catalog: options.best,
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      settings: {
        ...DEFAULT_ASSESSMENT,
        preferences: { ...DEFAULT_RELEASE_PREFERENCES, ...options.preferences },
        ...(options.trackers ? { trackers: options.trackers } : {}),
      },
    }),
    options.season,
  )
}

const outcomes = (result: ResultItem) => result.parts?.map(part => [part.label, part.outcome])

const row = (result: ResultItem, group: string, part?: string): Release => {
  const found = result.releases.find(
    candidate => candidate.releaseGroup === group && (part === undefined || candidate.part === part),
  )
  assert.ok(found, `${group} is listed${part ? ` in ${part}` : ''}`)
  return found
}

const takes = (listed: Release) =>
  listed.selected_files?.length ? episodeRangeLabel(listed.selected_files) : 'whole torrent'

const leadingBatch = () =>
  release('Leading', [
    '[Leading] Anime - S01E00 - Initium Iter.mkv',
    ...labelled('Leading', 1, range(1, 21)),
    '[Leading] Anime - NCOP.mkv',
  ])

const initiumIter = (seasonEpisodes: number) =>
  sonarrEpisodes(
    { 1: seasonEpisodes },
    {
      specials: [
        { episodeNumber: 5, title: 'Episode 0 Initium Iter', airDate: '2019-10-05', absoluteEpisodeNumber: 4 },
      ],
      absoluteFrom: { 1: 5 },
    },
  )

test('a file labelled 0 in the season is taken with it when Sonarr numbers a leading special before it, and the finale is kept', () => {
  const batch = leadingBatch()
  const result = assess({
    seasons: { 1: 21 },
    season: 1,
    chain: [entry(1, 100, 22)],
    best: new Map([[100, seadexEntry([batch])]]),
    episodes: initiumIter(21),
  })
  const listed = row(result, 'Leading')
  assert.equal(listed.target, true)
  assert.deepEqual(
    listed.selected_files,
    batch.source_files!.slice(0, 22).map(file => file.name),
  )
  assert.ok(listed.selected_files?.includes('[Leading] Anime - S01E21.mkv'), 'the finale is kept')
})

test('a file labelled 0 in the season is left out when AniList counts no more episodes than Sonarr, whatever special shares its title', () => {
  const batch = leadingBatch()
  const result = assess({
    seasons: { 1: 21 },
    season: 1,
    chain: [entry(1, 100, 21)],
    best: new Map([[100, seadexEntry([batch])]]),
    episodes: initiumIter(21),
  })
  assert.deepEqual(
    row(result, 'Leading').selected_files,
    batch.source_files!.slice(1, 22).map(file => file.name),
  )
})

test('High School D×D Hero takes the file of the special directly before its season, not the OVA before that', () => {
  const batch = release('Hero', [
    '[Hero] Anime - S00E01 - OVA.mkv',
    '[Hero] Anime - S00E02 - Holiness Behind the Gym.mkv',
    ...labelled('Hero', 2, range(1, 12)),
  ])
  const result = assess({
    seasons: { 1: 12, 2: 12 },
    season: 2,
    chain: [entry(1, 100, 12), entry(2, 200, 13)],
    best: new Map([[200, seadexEntry([batch])]]),
    episodes: sonarrEpisodes(
      { 1: 12, 2: 12 },
      {
        specials: [
          { episodeNumber: 1, title: 'OVA', absoluteEpisodeNumber: 13 },
          { episodeNumber: 2, title: 'Holiness Behind the Gym', absoluteEpisodeNumber: 14 },
        ],
        absoluteFrom: { 2: 15 },
      },
    ),
  })
  const listed = row(result, 'Hero')
  assert.deepEqual(listed.bundled_specials, [{ episode: 1, title: 'OVA', file: '[Hero] Anime - S00E01 - OVA.mkv' }])
  assert.equal(takes(listed), 'whole torrent')
})

test('a file labelled 0 in the season with no special to be is left out, and the finale is kept', () => {
  const batch = leadingBatch()
  const result = assess({
    seasons: { 1: 21 },
    season: 1,
    chain: [entry(1, 100, 21)],
    best: new Map([[100, seadexEntry([batch])]]),
  })
  assert.deepEqual(
    row(result, 'Leading').selected_files,
    batch.source_files!.slice(1, 22).map(file => file.name),
  )
})

test('a multi-season batch labelled S01E01–S01E24 gives each of two seasons its own episodes when both entries list it', () => {
  const batch = release('Batch', labelled('Batch', 1, range(1, 24)))
  const best = new Map([
    [100, seadexEntry([batch])],
    [200, seadexEntry([batch])],
  ])
  const chain = [entry(1, 100, 12), entry(2, 200, 12)]
  const first = row(assess({ seasons: { 1: 12, 2: 12 }, season: 1, chain, best }), 'Batch')
  const second = row(assess({ seasons: { 1: 12, 2: 12 }, season: 2, chain, best }), 'Batch')
  assert.equal(first.excluded_by, undefined)
  assert.equal(takes(first), 'Eps 1–12')
  assert.equal(second.excluded_by, undefined)
  assert.equal(takes(second), 'Eps 13–24')
})

test('a batch labelled S01E01–S01E24 that only the first season lists does not fit a season of 12, and names both counts', () => {
  const batch = release('Batch', labelled('Batch', 1, range(1, 24)))
  const result = assess({
    seasons: { 1: 12, 2: 12 },
    season: 1,
    chain: [entry(1, 100, 12), entry(2, 200, 12)],
    best: new Map([[100, seadexEntry([batch])]]),
  })
  const listed = row(result, 'Batch')
  assert.equal(listed.excluded_kind, 'episode_order')
  assert.equal(listed.target, undefined)
  assert.equal(listed.selected_files, undefined)
  assert.deepEqual(listed.episode_misfit, { release_episodes: 24, series_episodes: 12 })
})

test("a release labelled past the series' end is excluded, with both counts in the reason", () => {
  const segments = release('Segments', labelled('Segments', 1, range(1, 30)))
  const fitting = release('Fitting', labelled('Fitting', 1, range(1, 13)))
  const result = assess({
    seasons: { 1: 13 },
    season: 1,
    chain: [entry(1, 100, 13)],
    best: new Map([[100, seadexEntry([segments, fitting])]]),
  })
  const listed = row(result, 'Segments')
  assert.equal(listed.excluded_kind, 'episode_order')
  assert.equal(listed.selected_files, undefined)
  assert.match(listed.excluded_by || '', /numbers Season 1 as 30 episodes, but your series has 13/)
  assert.equal(row(result, 'Fitting').target, true)
})

test('a release numbered past every episode the series has is taken whole, at its own size', () => {
  const batch = release('Beyond', unlabelled('Beyond', range(25, 36)))
  const result = assess({
    seasons: { 1: 12, 2: 12 },
    season: 2,
    chain: [entry(1, 100, 12), entry(2, 200, 12)],
    best: new Map([[200, seadexEntry([batch])]]),
  })
  const listed = row(result, 'Beyond')
  assert.equal(listed.excluded_by, undefined)
  assert.equal(takes(listed), 'whole torrent')
  assert.equal(listed.size, batch.size)
})

test('a series Sonarr numbers without absolute numbers gives an unlabelled batch its episodes counted in order', () => {
  const batch = release('Run', unlabelled('Run', range(1, 24)))
  const best = new Map([
    [100, seadexEntry([batch])],
    [200, seadexEntry([batch])],
  ])
  const episodes = sonarrEpisodes({ 1: 12, 2: 12 }, { absolute: false })
  const second = assess({
    seasons: { 1: 12, 2: 12 },
    season: 2,
    chain: [entry(1, 100, 12), entry(2, 200, 12)],
    best,
    episodes,
  })
  assert.equal(takes(row(second, 'Run')), 'Eps 13–24')
})

test('a series under DVD order measures a release against the DVD seasons and names the order when it does not fit', () => {
  const aired = release('Aired', labelled('Aired', 1, range(1, 26)))
  const dvd = release('Dvd', labelled('Dvd', 1, range(1, 13)))
  const result = assess({
    seasons: { 1: 13, 2: 13 },
    season: 1,
    chain: [entry(1, 100, 13), entry(2, 200, 13)],
    best: new Map([[100, seadexEntry([aired, dvd])]]),
    episodeOrder: 'dvd',
  })
  const misfit = row(result, 'Aired')
  assert.equal(misfit.excluded_kind, 'episode_order')
  assert.deepEqual(misfit.episode_misfit, { release_episodes: 26, series_episodes: 13, episode_order: 'dvd' })
  assert.match(misfit.excluded_by || '', /your series uses DVD order, which has 13/)
  assert.equal(row(result, 'Dvd').target, true)
  assert.equal(takes(row(result, 'Dvd')), 'whole torrent')
})

test('a part-sized upload both parts list is listed only for the part whose episodes it has', () => {
  const upload = release('Upload', unlabelled('Upload', range(1, 12)))
  const result = assess({
    seasons: { 1: 24 },
    season: 1,
    chain: [entry(1, 10, 12, 12)],
    best: new Map([
      [10, seadexEntry([upload])],
      [11, seadexEntry([upload])],
    ]),
  })
  assert.deepEqual(
    result.releases.map(listed => [listed.part, takes(listed)]),
    [['Cour 1', 'whole torrent']],
  )
  assert.deepEqual(outcomes(result), [
    ['Cour 1', 'listed'],
    ['Cour 2', 'none_in_scope'],
  ])
})

test("a part whose entry lists no releases is told apart from one whose entry's releases hold none of its episodes", () => {
  const upload = release('Upload', unlabelled('Upload', range(1, 12)))
  const result = assess({
    seasons: { 1: 24 },
    season: 1,
    chain: [entry(1, 10, 12, 12)],
    best: new Map([
      [10, seadexEntry([upload], { url: 'https://releases.moe/10/' })],
      [11, seadexEntry([], { url: 'https://releases.moe/11/' })],
    ]),
  })
  assert.deepEqual(outcomes(result), [
    ['Cour 1', 'listed'],
    ['Cour 2', 'no_releases'],
  ])
  assert.deepEqual(
    result.parts?.map(part => [part.label, part.anilist_id, part.url]),
    [
      ['Cour 1', 10, 'https://releases.moe/10/'],
      ['Cour 2', 11, 'https://releases.moe/11/'],
    ],
  )
})

test("a season's part records hold each part's outcome, link and notes", () => {
  const upload = release('Upload', unlabelled('Upload', range(1, 12)))
  const result = assess({
    seasons: { 1: 24 },
    season: 1,
    chain: [entry(1, 10, 12, 12)],
    best: new Map([[10, seadexEntry([upload], { url: 'https://releases.moe/10/', notes: 'One' })]]),
  })
  assert.deepEqual(
    result.parts?.map(part => [part.label, part.outcome, part.notes]),
    [
      ['Cour 1', 'listed', 'One'],
      ['Cour 2', 'not_listed', undefined],
    ],
  )
  assert.deepEqual([result.url, result.notes], ['https://releases.moe/10/', 'One'])
})

test("an entry whose torrents label two seasons, neither of them Sonarr's, lists the releases holding the season's episodes", () => {
  const second = release('Second', labelled('Second', 2, range(13, 24)))
  const first = release('First', labelled('First', 1, range(25, 36)))
  const result = assess({
    seasons: { 1: 12, 2: 12, 3: 12 },
    season: 3,
    chain: [entry(1, 100, 12), entry(2, 200, 12), entry(3, 300, 12)],
    best: new Map([[300, seadexEntry([first, second])]]),
  })
  assert.deepEqual(
    result.parts?.map(part => part.outcome),
    ['listed'],
  )
  assert.deepEqual(
    result.releases
      .map(listed => [listed.releaseGroup, takes(listed), listed.excluded_by ?? null])
      .sort(([left], [right]) => String(left).localeCompare(String(right))),
    [
      ['First', 'whole torrent', null],
      ['Second', 'whole torrent', null],
    ],
  )
})

test("a batch of two seasons whose labels run past the second season's end is not excluded for the first", () => {
  const batch = release('Batch', [...labelled('Batch', 1, range(1, 12)), ...labelled('Batch', 2, range(1, 16))])
  const best = new Map([
    [100, seadexEntry([batch])],
    [200, seadexEntry([batch])],
  ])
  const options = { seasons: { 1: 12, 2: 12 }, chain: [entry(1, 100, 12), entry(2, 200, 12)], best }
  const first = row(assess({ ...options, season: 1 }), 'Batch')
  assert.equal(first.excluded_by, undefined)
  assert.equal(first.target, true)
  assert.equal(takes(first), 'Eps 1–12')
  const second = row(assess({ ...options, season: 2 }), 'Batch')
  assert.equal(second.excluded_kind, 'episode_order')
  assert.deepEqual(second.episode_misfit, { release_episodes: 16, series_episodes: 12 })
})

test('a torrent of only specials, extras and creditless videos beside the season is not listed for the season', () => {
  const season = release('Season', labelled('Season', 1, range(1, 12)))
  const specials = release('Specials', [
    ...labelled('Specials', 0, range(1, 2)),
    '[Specials] Anime - NCOP.mkv',
    'Extras/[Specials] Anime - 03.mkv',
  ])
  const result = assess({
    seasons: { 1: 12 },
    season: 1,
    chain: [entry(1, 100, 12)],
    best: new Map([[100, seadexEntry([specials, season])]]),
  })
  assert.deepEqual(
    result.releases.map(listed => listed.releaseGroup),
    ['Season'],
  )
})

test('a Radarr movie lists every release of its entry, whatever seasons their file names label', () => {
  const first = release('First', ['[First] Movie - S01E01.mkv'])
  const second = release('Second', ['[Second] Movie - S02E01.mkv'])
  const item: LocalItem = { arr: 'Radarr', id: 1, title: 'Movie', seasons: { 0: { groups: [], size: 0 } } }
  const result = assessedSeason(
    assessTitle({
      item,
      chain: [entry(0, 100, 1)],
      catalog: new Map([[100, seadexEntry([first, second])]]),
      libraryKey: 'Radarr:item1',
      arrUrl: null,
    }),
    0,
  )
  assert.deepEqual(
    result.parts?.map(part => part.outcome),
    ['listed'],
  )
  assert.deepEqual(result.releases.map(listed => [listed.releaseGroup, takes(listed)]).sort(), [
    ['First', 'whole torrent'],
    ['Second', 'whole torrent'],
  ])
})

const GB = 1024 ** 3

function batchOrUpload(
  batch: number,
  upload: number,
  preferences: Partial<ReleasePreferences> = {},
  { trackers, beside = [] }: { trackers?: TrackerMode; beside?: ReleaseCandidate[] } = {},
) {
  const releases = [
    ...beside,
    release('Batch', labelled('Batch', 1, range(1, 24)), batch),
    release('Upload', labelled('Upload', 1, range(1, 12)), upload),
  ]
  const result = assess({
    seasons: { 1: 24 },
    season: 1,
    chain: [entry(1, 10, 12, 12)],
    best: new Map([
      [10, seadexEntry(releases)],
      [11, seadexEntry(releases)],
    ]),
    preferences,
    ...(trackers ? { trackers } : {}),
  })
  return result.releases.find(listed => listed.part === 'Cour 1' && listed.target)?.releaseGroup
}

test("a batch of the whole season and a part-sized upload compete for the part on the part's own files, preferring the largest", () => {
  assert.equal(batchOrUpload(2 * GB, 1.5 * GB), 'Batch')
  assert.equal(batchOrUpload(1 * GB, 1.5 * GB), 'Upload')
})

test("a batch of the whole season and a part-sized upload compete for the part on the part's own files, preferring the smallest", () => {
  assert.equal(batchOrUpload(1 * GB, 1.5 * GB, { size: 'smallest' }), 'Batch')
  assert.equal(batchOrUpload(2 * GB, 1.5 * GB, { size: 'smallest' }), 'Upload')
})

const seasonTarget = (releases: ReleaseCandidate[], preferences: Partial<ReleasePreferences> = {}) =>
  assess({
    seasons: { 1: 12 },
    season: 1,
    chain: [entry(1, 100, 12)],
    best: new Map([[100, seadexEntry(releases)]]),
    preferences,
  }).releases.find(listed => listed.target)?.releaseGroup

test('a partial upload of the season loses to a complete one, however much larger it is', () => {
  const complete = release('Complete', labelled('Complete', 1, range(1, 12)), 1 * GB)
  const partial = release('Partial', labelled('Partial', 1, range(1, 11)), 3 * GB)
  assert.equal(seasonTarget([partial, complete]), 'Complete')
})

test('a release with one numbered file more than the season competes equally with one holding exactly its episodes', () => {
  const extra = (length: number) => release('Extra', labelled('Extra', 1, range(1, 13)), length)
  const exact = (length: number) => release('Exact', labelled('Exact', 1, range(1, 12)), length)
  assert.equal(seasonTarget([exact(1 * GB), extra(1.2 * GB)]), 'Extra')
  assert.equal(seasonTarget([exact(1.2 * GB), extra(1 * GB)]), 'Exact')
})

test('a release that numbers the leading episode competes equally with one that does not', () => {
  const numbered = (length: number) =>
    release(
      'Numbered',
      [
        '[Numbered] Anime - S01E00 - Initium Iter.mkv',
        ...labelled('Numbered', 1, range(1, 12)),
        '[Numbered] Anime - NCOP.mkv',
      ],
      length,
    )
  const without = (length: number) =>
    release('Without', [...labelled('Without', 1, range(1, 12)), '[Without] Anime - NCOP.mkv'], length)
  const target = (releases: ReleaseCandidate[]) => {
    const result = assess({
      seasons: { 1: 12 },
      season: 1,
      chain: [entry(1, 100, 13)],
      best: new Map([[100, seadexEntry(releases)]]),
      episodes: sonarrEpisodes(
        { 1: 12 },
        { specials: [{ episodeNumber: 1, title: 'Initium Iter', absoluteEpisodeNumber: 1 }], absoluteFrom: { 1: 2 } },
      ),
    })
    assert.equal(takes(row(result, 'Numbered')), 'Eps 0–12', 'the leading episode is taken with the season')
    return result.releases.find(listed => listed.target)?.releaseGroup
  }
  assert.equal(target([numbered(1 * GB), without(1.2 * GB)]), 'Without')
  assert.equal(target([numbered(1.2 * GB), without(1 * GB)]), 'Numbered')
})

test("the per-episode limit judges a batch of the whole season on each part's own files", () => {
  const names = labelled('Batch', 1, range(1, 24))
  const files = names.map((name, index) => ({ name, length: (index < 12 ? 1 : 4) * GB }))
  const hash = nextHash()
  const batch: ReleaseCandidate = {
    ...release('Batch', []),
    size: files.reduce((sum, file) => sum + file.length, 0),
    file_count: files.length,
    info_hashes: [hash],
    source_files: files,
    torrent_files: [{ hash, files }],
  }
  const result = assess({
    seasons: { 1: 24 },
    season: 1,
    chain: [entry(1, 10, 12, 12)],
    best: new Map([
      [10, seadexEntry([batch])],
      [11, seadexEntry([batch])],
    ]),
    preferences: { max_episode_gb: 2 },
  })
  assert.equal(row(result, 'Batch', 'Cour 1').target, true)
  assert.equal(row(result, 'Batch', 'Cour 1').excluded_by, undefined)
  assert.equal(row(result, 'Batch', 'Cour 2').excluded_by, 'Over 2 GB per episode')
})

test("in reachable-tracker mode, the release replacing a target Prowlarr cannot fetch is compared on the part's own files", () => {
  const unreachable: ReleaseCandidate = {
    ...release('Private', labelled('Private', 1, range(1, 12)), 3 * GB),
    tracker: 'AB',
    info_hashes: [],
    torrent_files: [],
  }
  const options = { trackers: 'reachable' as const, beside: [unreachable] }
  assert.equal(batchOrUpload(2 * GB, 1.5 * GB, {}, options), 'Batch')
  assert.equal(batchOrUpload(1 * GB, 1.5 * GB, {}, options), 'Upload')
})

const seasonWithSpecial = (absolute: number, title: string) =>
  sonarrEpisodes({ 1: 23 }, { specials: [{ episodeNumber: 1, title, absoluteEpisodeNumber: absolute }] }).map(
    episode =>
      episode.seasonNumber === 1 && Number(episode.absoluteEpisodeNumber) >= absolute
        ? { ...episode, absoluteEpisodeNumber: Number(episode.absoluteEpisodeNumber) + 1 }
        : episode,
  )

const erisSeries = () => seasonWithSpecial(17, 'Eris the Goblin Slayer')

const ERIS = '[Thighs] Anime - 17.5 (S00E01).mkv'

const thighs = (length = 1_000_000) =>
  release('Thighs', [...unlabelled('Thighs', range(1, 17)), ERIS, ...unlabelled('Thighs', range(18, 23))], length)

const erisSeason = (releases: ReleaseCandidate[], preferences: Partial<ReleasePreferences> = {}) =>
  assess({
    seasons: { 1: 23 },
    season: 1,
    chain: [entry(1, 100, 11, 12)],
    best: new Map([
      [100, seadexEntry(releases)],
      [101, seadexEntry(releases)],
    ]),
    episodes: erisSeries(),
    preferences,
  })

const sizeOf = (listed: ReleaseCandidate, names: string[]) =>
  listed.source_files!.filter(file => names.includes(file.name)).reduce((sum, file) => sum + file.length, 0)

test("a special a release labels S00E01 goes with the part whose stretch of Sonarr's absolute numbering holds it", () => {
  const batch = thighs()
  const result = erisSeason([batch])
  const first = row(result, 'Thighs', 'Cour 1')
  const second = row(result, 'Thighs', 'Cour 2')
  assert.equal(first.selected_files?.includes(ERIS), false, 'the first part leaves Eris out')
  assert.equal(first.bundled_specials, undefined)
  assert.equal(second.selected_files?.includes(ERIS), true, 'the second part takes Eris')
  assert.deepEqual(second.bundled_specials, [{ episode: 1, title: 'Eris the Goblin Slayer', file: ERIS }])
  assert.equal(second.size, sizeOf(batch, [...unlabelled('Thighs', range(12, 23)), ERIS]), 'its size counts Eris')
})

function resized(listed: ReleaseCandidate, name: string, length: number): ReleaseCandidate {
  const files = listed.source_files!.map(file => (file.name === name ? { ...file, length } : file))
  return {
    ...listed,
    size: files.reduce((sum, file) => sum + file.length, 0),
    source_files: files,
    torrent_files: listed.torrent_files!.map(torrent => ({ ...torrent, files })),
  }
}

test('a bundled special plays no part in the pick, the per-episode limit or missing episodes', () => {
  const batch = resized(thighs(GB), ERIS, 20 * GB)
  const plain = release('Plain', unlabelled('Plain', range(1, 23)), 1.5 * GB)
  const result = erisSeason([batch, plain], { max_episode_gb: 2 })
  const second = row(result, 'Thighs', 'Cour 2')
  assert.equal(row(result, 'Plain', 'Cour 2').target, true, 'the larger episodes win the part')
  assert.equal(second.excluded_by, undefined, 'Eris does not tip Thighs over the limit')
  assert.ok(second.bundled_specials?.length, 'Thighs still takes Eris')
  assert.ok(second.size > 20 * GB, "Thighs's size counts Eris")
  assert.equal(result.status, 'upgrade')
})

test('a library holding the season but not its bundled special holds the season', () => {
  const batch = thighs()
  const episodes = batch.source_files!.filter(file => file.name !== ERIS)
  const local: LocalSeason = {
    ...localSeason(23),
    groups: ['Thighs'],
    groups_by_episode: { Thighs: range(1, 23) },
    files: episodes.map((file, index) => ({ size: file.length, episodes: [index + 1], group: 'Thighs' })),
  }
  const result = assessedSeason(
    assessTitle({
      item: { arr: 'Sonarr', id: 1, title: 'Anime', episodes: seriesEpisodes(erisSeries()), seasons: { 1: local } },
      chain: [entry(1, 100, 11, 12)],
      catalog: new Map([
        [100, seadexEntry([batch])],
        [101, seadexEntry([batch])],
      ]),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    1,
  )
  assert.equal(result.status, 'best')
  assert.deepEqual(
    result.parts?.filter(part => part.settled).map(part => part.label),
    ['Cour 1', 'Cour 2'],
  )
  assert.equal(row(result, 'Thighs', 'Cour 2').ownership, 'verified')
})

const twoSeasonsWithSpecials = (secondSeason = 12) => {
  const firstSeason = [...range(1, 5), ...range(7, 13)]
  return [
    { seasonNumber: 0, episodeNumber: 1, title: 'Inside', absoluteEpisodeNumber: 6 },
    { seasonNumber: 0, episodeNumber: 2, title: 'Between', absoluteEpisodeNumber: 14 },
    { seasonNumber: 0, episodeNumber: 3, title: 'Unnumbered' },
    ...range(1, 12).map(episodeNumber => ({
      seasonNumber: 1,
      episodeNumber,
      absoluteEpisodeNumber: firstSeason[episodeNumber - 1],
    })),
    ...range(1, secondSeason).map(episodeNumber => ({
      seasonNumber: 2,
      episodeNumber,
      absoluteEpisodeNumber: 14 + episodeNumber,
    })),
  ]
}

const SPECIALS = [1, 2, 3].map(episode => `[Batch] Anime - S00E0${episode}.mkv`)

function bundledBySeason(listedBy: number[]) {
  const batch = release('Batch', [
    ...labelled('Batch', 1, range(1, 12)),
    ...SPECIALS,
    ...labelled('Batch', 2, range(1, 12)),
  ])
  return [1, 2].map(season => {
    const result = assess({
      seasons: { 1: 12, 2: 12 },
      season,
      chain: [entry(1, 100, 12), entry(2, 200, 12)],
      best: new Map(listedBy.map(listing => [listing * 100, seadexEntry([batch])])),
      episodes: twoSeasonsWithSpecials(),
    })
    const listed = result.releases.find(found => found.releaseGroup === 'Batch')
    return listed ? (listed.bundled_specials || []).map(special => special.episode) : null
  })
}

test("a multi-season batch's specials go with the season whose stretch holds them, else the last, never twice", () => {
  assert.deepEqual(bundledBySeason([1, 2]), [[1], [2, 3]])
})

test('a special without an absolute number goes with the last part listing the release', () => {
  const batch = thighs()
  const result = assess({
    seasons: { 1: 23 },
    season: 1,
    chain: [entry(1, 100, 11, 12)],
    best: new Map([
      [100, seadexEntry([batch])],
      [101, seadexEntry([batch])],
    ]),
    episodes: sonarrEpisodes({ 1: 23 }, { specials: [{ episodeNumber: 1, title: 'Eris the Goblin Slayer' }] }),
  })
  assert.equal(row(result, 'Thighs', 'Cour 1').bundled_specials, undefined)
  assert.deepEqual(
    row(result, 'Thighs', 'Cour 2').bundled_specials?.map(special => special.file),
    [ERIS],
  )
})

test('a file named only by number or by title is never a bundled special', () => {
  const named = ['[Thighs] Anime - 17.5.mkv', '[Thighs] Anime - Eris the Goblin Slayer.mkv']
  const batch = release('Thighs', [...unlabelled('Thighs', range(1, 23)), ...named])
  const result = erisSeason([batch])
  for (const part of ['Cour 1', 'Cour 2']) {
    const listed = row(result, 'Thighs', part)
    assert.equal(listed.bundled_specials, undefined, `${part} bundles no special`)
    assert.deepEqual(
      listed.selected_files?.filter(file => named.includes(file)),
      [],
      `${part} selects neither file`,
    )
  }
})

test('an ignored cour stays ignored while the cour after it is only announced, and once Sonarr lists it', () => {
  const rules = { mappings: {}, exclusions: ['Sonarr:item1:1:Cour 1'] }
  const cours = (episodes: number, secondCour: number | null) => {
    const results = assessTitle({
      item: {
        arr: 'Sonarr',
        id: 1,
        title: 'Anime',
        episodes: seriesEpisodes(sonarrEpisodes({ 1: episodes })),
        seasons: { 1: localSeason(episodes) },
      },
      chain: [entry(1, 100, 12, secondCour)],
      catalog: new Map([[100, seadexEntry([release('Best', labelled('Best', 1, range(1, 12)))])]]),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    })
    const [season] = applyUserRulesToResults(results, rules)
    return [season.later_part_announced, season.parts?.map(part => [part.label, part.ignored])]
  }
  assert.deepEqual(cours(11, null), [true, [['Cour 1', true]]])
  assert.deepEqual(cours(24, 12), [
    undefined,
    [
      ['Cour 1', true],
      ['Cour 2', false],
    ],
  ])
})

test("a split season's special goes with the split season whose stretch holds it, else the last", () => {
  const batch = release('Batch', [
    ...labelled('Batch', 1, range(1, 12)),
    ...SPECIALS,
    ...labelled('Batch', 2, range(1, 12)),
  ])
  const results = assessTitle({
    item: {
      arr: 'Sonarr',
      id: 1,
      title: 'Anime',
      episodes: seriesEpisodes(twoSeasonsWithSpecials()),
      seasons: { 1: localSeason(12), 2: localSeason(12) },
    },
    chain: [entry(1, 100, 24)],
    catalog: new Map([[100, seadexEntry([batch])]]),
    libraryKey: 'Sonarr:item1',
    arrUrl: null,
  })
  const bundled = (season: number) =>
    (row(assessedSeason(results, season), 'Batch').bundled_specials || []).map(special => special.episode)
  assert.deepEqual(assessedSeason(results, 2).split_seasons, [1, 2])
  assert.deepEqual([bundled(1), bundled(2)], [[1], [2, 3]])
})

test('a special Sonarr numbers among a season that does not list the release goes with the season that does', () => {
  assert.deepEqual(bundledBySeason([1]), [[1, 2, 3], null])
  assert.deepEqual(bundledBySeason([2]), [null, [1, 2, 3]])
})

test('a special goes with a season that takes the release, never one whose SeaDex entry lists it but takes none of it', () => {
  const batch = release('Batch', [
    ...labelled('Batch', 1, range(1, 12)),
    ...SPECIALS,
    ...labelled('Batch', 2, range(1, 12)),
  ])
  const results = assessTitle({
    item: {
      arr: 'Sonarr',
      id: 1,
      title: 'Anime',
      episodes: seriesEpisodes(twoSeasonsWithSpecials(6)),
      seasons: { 1: localSeason(12), 2: localSeason(6) },
    },
    chain: [entry(1, 100, 12), entry(2, 200, 6)],
    catalog: new Map([
      [100, seadexEntry([batch])],
      [200, seadexEntry([batch])],
    ]),
    libraryKey: 'Sonarr:item1',
    arrUrl: null,
  })
  const second = row(assessedSeason(results, 2), 'Batch')
  assert.equal(second.excluded_kind, 'episode_order')
  assert.equal(second.bundled_specials, undefined)
  assert.deepEqual(
    row(assessedSeason(results, 1), 'Batch').bundled_specials?.map(special => special.episode),
    [1, 2, 3],
  )
})

function merged(...uploads: ReleaseCandidate[]): ReleaseCandidate {
  const files = uploads.flatMap(upload => upload.source_files || [])
  return {
    ...uploads[0],
    size: uploads.reduce((sum, upload) => sum + upload.size, 0),
    file_count: files.length,
    info_hashes: uploads.flatMap(upload => upload.info_hashes),
    source_files: files,
    torrent_files: uploads.flatMap(upload => upload.torrent_files || []),
  }
}

test("a special goes with a part whose copy of the release lists its file, though another part's stretch holds it", () => {
  const first = release('Split', unlabelled('Split', range(1, 11)))
  const second = release('Split', [...unlabelled('Split', range(12, 23)), '[Split] Anime - S00E01.mkv'])
  const result = assess({
    seasons: { 1: 23 },
    season: 1,
    chain: [entry(1, 100, 11, 12)],
    best: new Map([
      [100, seadexEntry([first])],
      [101, seadexEntry([merged(first, second)])],
    ]),
    episodes: seasonWithSpecial(6, 'Early'),
  })
  assert.equal(row(result, 'Split', 'Cour 1').bundled_specials, undefined)
  const taking = row(result, 'Split', 'Cour 2')
  assert.deepEqual(taking.bundled_specials, [{ episode: 1, title: 'Early', file: '[Split] Anime - S00E01.mkv' }])
  assert.equal(taking.selected_files?.includes('[Split] Anime - S00E01.mkv'), true)
})

test('a release taken whole, whose episodes cannot be read, names the bundled specials its download holds', () => {
  const names = ['Alpha', 'Beta', 'Gamma'].map(title => `[Whole] Anime - ${title}.mkv`)
  const batch = release('Whole', [...names, '[Whole] Anime - S00E01.mkv'])
  const result = assess({
    seasons: { 1: 3 },
    season: 1,
    chain: [entry(1, 100, 3)],
    best: new Map([[100, seadexEntry([batch])]]),
    episodes: sonarrEpisodes({ 1: 3 }, { specials: [{ episodeNumber: 1, title: 'Extra Day' }] }),
  })
  const listed = row(result, 'Whole')
  assert.equal(takes(listed), 'whole torrent')
  assert.equal(listed.size, batch.size, 'the size is counted once')
  assert.deepEqual(listed.bundled_specials, [{ episode: 1, title: 'Extra Day', file: '[Whole] Anime - S00E01.mkv' }])
})

async function replayRelease(title: string, group: string, names: string[], episodes: number, own: string[] = []) {
  const upload = {
    releaseGroup: group,
    tracker: 'Nyaa',
    isBest: true,
    dualAudio: false,
    tags: [],
    url: 'https://nyaa.si/view/1',
    infoHash: nextHash(),
    files: names.map(name => ({ name, length: 300 * 1024 ** 2 })),
  }
  const { results } = await replayTitle([{ alID: 100, notes: '', updated: '', expand: { trs: [upload] } }], {
    chain: [[{ alid: 100, episodes, title }]],
    sonarrEpisodes: range(1, episodes).map(episodeNumber => ({
      seasonNumber: 1,
      episodeNumber,
      airDate: '2020-01-01',
    })),
    title,
    own,
  })
  return results[0]
}

test('a season takes the one episode whose label lacks its E, as Twin Spica episode 7 labelled S0107', async () => {
  const names = range(1, 20).map(
    number => `[Crow] Futatsu no Spica - ${number === 7 ? 'S0107' : `S01E${pad(number)}`} [DVD 848x480 AC3].mkv`,
  )
  const season = await replayRelease('Twin Spica', 'Crow', names, 20)
  assert.deepEqual(season.parts?.[0].uncovered_episodes ?? [], [])
  assert.equal(season.status, 'upgrade')
  assert.ok((season.releases[0].selected_files ?? names).includes(names[6]))
})

test('a release labelled S0101 to S0112 is cut to the episodes a library lacks', async () => {
  const names = range(1, 12).map(number => `SANDA.S01${pad(number)}.1080p.Blu-ray.Opus.2.0.x265-Izumi067.mkv`)
  const season = await replayRelease('SANDA', 'Izumi067', names, 12, ['Izumi067:1-6'])
  assert.deepEqual(season.releases[0].selected_files, names.slice(6))
})

test('a release labelled 01E01 to 01E13 is cut to the episodes a library lacks, without its creditless videos', async () => {
  const names = range(1, 13).map(
    number => `[Starbez] Tomo-chan is a Girl - 01E${pad(number)} [BD 1080p x265 10bit FLAC].mkv`,
  )
  const extras = ['[Starbez] NCED01.mkv', '[Starbez] NCED02.mkv', '[Starbez] NCOP.mkv']
  const season = await replayRelease('Tomo-chan Is a Girl!', 'Starbez', [...names, ...extras], 13, ['Starbez:1-6'])
  assert.deepEqual(season.releases[0].selected_files, names.slice(6))
})

test('an announced season whose placeholder episode has no absolute number leaves the finished seasons as they were', () => {
  const batch = release(
    'DIY',
    range(26, 37).map(number => `[DIY] Anime - ${number}.mkv`),
  )
  const bungo = (...announced: { seasonNumber: number; episodeNumber: number }[]) =>
    assess({
      seasons: { 1: 24, 2: 12 },
      season: 2,
      chain: [entry(1, 100, 12, 12), entry(2, 200, 12)],
      best: new Map([[200, seadexEntry([batch])]]),
      episodes: [
        ...sonarrEpisodes(
          { 1: 24, 2: 12 },
          {
            specials: [{ episodeNumber: 1, title: 'Walking Alone', absoluteEpisodeNumber: 25 }],
            absoluteFrom: { 2: 26 },
          },
        ),
        ...announced,
      ],
      holding: 'DIY',
    })
  const announced = bungo({ seasonNumber: 3, episodeNumber: 1 })
  assert.equal(announced.status, 'best')
  assert.equal(takes(row(announced, 'DIY')), 'whole torrent')
  assert.deepEqual(announced.parts, bungo().parts)
})

test('a season held whole reads Best owned while its next part is only announced', () => {
  const batch = release('MTBB', unlabelled('MTBB', range(1, 13)))
  const result = assess({
    seasons: { 1: 12 },
    season: 1,
    chain: [entry(1, 100, 13, null)],
    best: new Map([[100, seadexEntry([batch])]]),
    holding: 'MTBB',
  })
  assert.deepEqual([result.status, outcomes(result)], ['best', [['Cour 1', 'listed']]])
})

test('a part that is only the leading episode before the season lists the release labelled as that special', () => {
  const special = release('Prologue', ['[Prologue] Anime - S00E02 - Inbound.mkv'])
  const bonus = release('Bonus', ['[Bonus] Anime - S00E03 - Interview.mkv'])
  const result = assess({
    seasons: { 1: 12 },
    season: 1,
    chain: [entry(1, 100, 1, 12)],
    best: new Map([
      [100, seadexEntry([special, bonus])],
      [101, seadexEntry([release('Batch', labelled('Batch', 1, range(1, 12)))])],
    ]),
    episodes: sonarrEpisodes(
      { 1: 12 },
      { specials: [{ episodeNumber: 2, title: 'Inbound', absoluteEpisodeNumber: 1 }], absoluteFrom: { 1: 2 } },
    ),
  })
  assert.deepEqual(
    result.releases.map(listed => [listed.part, listed.releaseGroup]),
    [
      ['Cour 1', 'Prologue'],
      ['Cour 2', 'Batch'],
    ],
  )
})

test('a release that does not fit never takes the place of its fitting copy on a private tracker', () => {
  const segments = release('Group', labelled('Group', 1, range(1, 26)))
  const fitting = release('Group', labelled('Group', 1, range(1, 13)))
  const copy: ReleaseCandidate = {
    ...fitting,
    tracker: 'AB',
    info_hashes: [],
    torrent_files: [],
    private_sources: [{ id: `files:${'a'.repeat(40)}`, files: fitting.source_files! }],
  }
  const result = assess({
    seasons: { 1: 13 },
    season: 1,
    chain: [entry(1, 100, 13)],
    best: new Map([[100, seadexEntry([segments, copy])]]),
  })
  assert.deepEqual(
    result.releases.map(listed => [listed.tracker, listed.target, listed.excluded_kind]),
    [['AB', true, undefined]],
  )
  assert.equal(result.status, 'upgrade')
})

test('specials, extras and NC files are not counted as episodes of the season', () => {
  const bonus = release('Bonus', [
    ...labelled('Bonus', 1, range(1, 13)),
    ...labelled('Bonus', 0, range(1, 6)),
    ...labelled('Bonus', 1, range(31, 38)).map(name => `Extras/${name}`),
    'Bonus.NCOP.S01E40.mkv',
  ])
  const result = assess({
    seasons: { 1: 13 },
    season: 1,
    chain: [entry(1, 100, 13)],
    best: new Map([[100, seadexEntry([bonus])]]),
  })
  assert.equal(row(result, 'Bonus').excluded_by, undefined)
})

test('a fitting alternative becomes the target when SeaDex’s best does not fit', () => {
  const segments = release('Segments', labelled('Segments', 1, range(1, 26)))
  const combined = { ...release('Combined', labelled('Combined', 1, range(1, 13))), is_best: false }
  const result = assess({
    seasons: { 1: 13 },
    season: 1,
    chain: [entry(1, 100, 13)],
    best: new Map([[100, seadexEntry([segments, combined])]]),
    preferences: { accept_alternatives: true },
  })
  assert.equal(row(result, 'Segments').excluded_kind, 'episode_order')
  assert.equal(row(result, 'Segments').target, undefined)
  assert.equal(row(result, 'Combined').target, true)
  assert.equal(result.best_group, 'Combined')
})

test('a release the preferences exclude keeps its preference reason and is not taken for an episode-order misfit', () => {
  const listed = ['Ignored', 'Other'].map(group => release(group, labelled(group, 1, range(1, 13))))
  const result = assess({
    seasons: { 1: 13 },
    season: 1,
    chain: [entry(1, 100, 13)],
    best: new Map([[100, seadexEntry(listed)]]),
    preferences: { ignored_groups: ['Ignored'] },
  })
  const ignored = row(result, 'Ignored')
  assert.equal(ignored.excluded_by, 'Ignored release group')
  assert.equal(ignored.excluded_kind, 'preferences')
  assert.equal(ignored.episode_misfit, undefined)
  assert.equal(row(result, 'Other').target, true)
})

test('a movie is never judged by episode order', () => {
  const movie = release(
    'Film',
    range(1, 30).map(part => `Movie.S01E${pad(part)}.mkv`),
  )
  const result = assessedSeason(
    assessTitle({
      item: { arr: 'Radarr', id: 1, title: 'Movie', seasons: { 0: { groups: [], size: 0 } } },
      chain: [entry(0, 100, 1)],
      catalog: new Map([[100, seadexEntry([movie])]]),
      libraryKey: 'Radarr:item1',
      arrUrl: null,
    }),
    0,
  )
  assert.equal(row(result, 'Film').excluded_by, undefined)
})

test('one file of several specials names each of them and is sized once', () => {
  const special = '[Batch] Anime - S00E01-E02.mkv'
  const extra = '[Batch] Anime - Menu.mkv'
  const batch = release('Batch', [...labelled('Batch', 1, range(1, 12)), special, extra])
  const result = assess({
    seasons: { 1: 12 },
    season: 1,
    chain: [entry(1, 100, 12)],
    best: new Map([[100, seadexEntry([batch])]]),
    episodes: sonarrEpisodes(
      { 1: 12 },
      {
        specials: [
          { episodeNumber: 1, title: 'One' },
          { episodeNumber: 2, title: 'Two' },
        ],
      },
    ),
  })
  const listed = row(result, 'Batch')
  assert.deepEqual(listed.bundled_specials, [
    { episode: 1, title: 'One', file: special },
    { episode: 2, title: 'Two', file: special },
  ])
  const taken = batch.source_files!.slice(0, 13)
  assert.deepEqual(
    listed.selected_files,
    taken.map(file => file.name),
  )
  assert.equal(
    listed.size,
    taken.reduce((sum, file) => sum + file.length, 0),
  )
})

test('of a file name listed twice in one torrent, the largest file is the episode', () => {
  const names = labelled('Twice', 1, range(1, 12))
  const twice = release('Twice', [...names, 'Menu.mkv'])
  const files = [{ name: names[4], length: 5_000_000 }, ...twice.source_files!]
  const result = assess({
    seasons: { 1: 12 },
    season: 1,
    chain: [entry(1, 100, 12)],
    best: new Map([
      [100, seadexEntry([{ ...twice, source_files: files, torrent_files: [{ hash: twice.info_hashes[0], files }] }])],
    ]),
  })
  const others = files.slice(1, 13).reduce((sum, file) => sum + file.length, 0) - files[5].length
  assert.equal(row(result, 'Twice').size, others + 5_000_000)
})
