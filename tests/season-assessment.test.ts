// The season scope at the title assessment: what a Sonarr season, part or split season lists and takes of the
// releases SeaDex lists, now that each file is looked up among Sonarr's episodes. The test wrapper holds every result
// to the listing rules.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { seriesEpisodes } from '../server/library.js'
import { DEFAULT_ASSESSMENT } from '../server/assessment.js'
import { normalizeResults } from '../server/result-model.js'
import type { ChainEntry, LocalItem, LocalSeason, ReleaseCandidate, SeaDexEntry } from '../server/types.js'
import type { Release, ReleasePreferences, ResultItem, TrackerMode } from '../shared/contracts.js'
import { episodeRangeLabel } from '../shared/releases.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import { assessTitle, assessedSeason } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'

let created = 0
const nextHash = () => '0123456789abcdef'[created++ % 16].repeat(40)

/** A release of the given file names, on one public torrent, each file about `length` bytes. */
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

/** A special as Sonarr lists it, with its absolute number when Sonarr numbers it among the regular episodes. */
interface Special {
  episodeNumber: number
  title: string
  airDate?: string
  absoluteEpisodeNumber?: number
}

/**
 * Sonarr's episode resources of a series of `seasons` (season → episode count), numbered absolutely in order unless
 * `absolute` is false, with `specials` as season 0. A season listed in `absoluteFrom` numbers its first episode from
 * there, so a special can sit between it and the season before.
 */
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

const localSeason = (count: number): LocalSeason => ({
  groups: [],
  size: 0,
  episode_count: count,
  episode_numbers: range(1, count),
})

const entry = (season: number, id: number, ...partCounts: number[]): ChainEntry => ({
  season,
  id,
  ids: partCounts.map((_, index) => id + index),
  episodeCount: partCounts.reduce((sum, count) => sum + count, 0),
  parts: partCounts.map((count, index) => ({ id: id + index, episodeCount: count })),
})

/** One season of a one-title Sonarr library whose seasons hold `seasons` episodes. */
function assess(options: {
  seasons: Record<number, number>
  season: number
  chain: ChainEntry[]
  best: Map<number, SeaDexEntry>
  episodes?: ReturnType<typeof sonarrEpisodes>
  episodeOrder?: string
  preferences?: Partial<ReleasePreferences>
  trackers?: TrackerMode
}): ResultItem {
  const seasons = Object.fromEntries(
    Object.entries(options.seasons).map(([season, count]) => [season, localSeason(count)]),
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

/** Each part's label and outcome, in layout order. */
const outcomes = (result: ResultItem) => result.parts?.map(part => [part.label, part.outcome])

const row = (result: ResultItem, group: string, part?: string): Release => {
  const found = result.releases.find(
    candidate => candidate.releaseGroup === group && (part === undefined || candidate.part === part),
  )
  assert.ok(found, `${group} is listed${part ? ` in ${part}` : ''}`)
  return found
}

/** What a listed release takes: the episodes its selected files name, or the whole torrent. */
const takes = (listed: Release) =>
  listed.selected_files?.length ? episodeRangeLabel(listed.selected_files) : 'whole torrent'

/** Babylonia's case: a season of 21 labelled `S01E00`–`S01E21`, its file numbered 0 titled like a special of the series. */
const leadingBatch = () =>
  release('Leading', [
    '[Leading] Anime - S01E00 - Initium Iter.mkv',
    ...labelled('Leading', 1, range(1, 21)),
    '[Leading] Anime - NCOP.mkv',
  ])

/** Babylonia's Sonarr series: Initium Iter is `S00E05` at absolute 4, directly before the season's first at 5. */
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
  // AniList counts 22 episodes, one more than Sonarr's season, and Initium Iter sits directly before its first.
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
  // Babylonia as AniList counts it: 21 episodes, as many as Sonarr's season, so Initium Iter is no leading episode.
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
  // Sonarr numbers the 2015 OVA absolute 13 and "Holiness Behind the Gym" 14, directly before the season's first
  // episode at 15. AniList counts one episode more than Sonarr's season, so only the special at 14 leads it.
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
  // The OVA, which no season counts, comes with the only season listing the release as a bundled special, so the
  // whole torrent is taken: Holiness as the season's leading episode, never as a bundled special.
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

test('a multi-season batch both seasons list never selects one file in both seasons', () => {
  const batches = [
    release('Labelled', labelled('Labelled', 1, range(1, 24))),
    release('Unlabelled', unlabelled('Unlabelled', range(1, 24))),
  ]
  const best = new Map([
    [100, seadexEntry(batches)],
    [200, seadexEntry(batches)],
  ])
  const chain = [entry(1, 100, 12), entry(2, 200, 12)]
  const selected = (season: number, group: string) =>
    row(assess({ seasons: { 1: 12, 2: 12 }, season, chain, best }), group).selected_files || []
  for (const { releaseGroup } of batches) {
    const first = selected(1, releaseGroup)
    const second = selected(2, releaseGroup)
    assert.equal(first.length, 12, `${releaseGroup} selects Season 1's episodes`)
    assert.equal(second.length, 12, `${releaseGroup} selects Season 2's episodes`)
    assert.deepEqual(
      first.filter(file => second.includes(file)),
      [],
      `${releaseGroup} selects no file in both seasons`,
    )
  }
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
  // Unlabelled 25–36 for Season 2 of a series of two seasons of 12: no file is any episode Sonarr has.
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
  // DVD order keeps 13 episodes in each season, where the aired order has 26 in one.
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

test('a season result records its parts only in its part records', () => {
  const upload = release('Upload', unlabelled('Upload', range(1, 12)))
  const result = assess({
    seasons: { 1: 24 },
    season: 1,
    chain: [entry(1, 10, 12, 12)],
    best: new Map([[10, seadexEntry([upload], { url: 'https://releases.moe/10/', notes: 'One' })]]),
  })
  const perPart = [
    'have_by_part',
    'owned_by_part',
    'settled_parts',
    'local_size_by_part',
    'notes_by_part',
    'urls',
    'unavailable_parts',
    'excluded_parts',
    'preference_blocked',
    'private_only',
    'anilist_ids',
  ]
  assert.deepEqual(
    perPart.filter(field => field in result),
    [],
  )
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
  // Sonarr's third season is one group's second half of Season 2 and the other's episodes 25–36 of Season 1.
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

test("a torrent of several movies listed for a Radarr movie gives it the first movie's file", () => {
  const movies = release('Movies', ['Movie.S01E01.mkv', 'Movie.S01E02.mkv', 'Movie.S01E03.mkv'])
  const item: LocalItem = { arr: 'Radarr', id: 1, title: 'Movie', seasons: { 0: { groups: [], size: 0 } } }
  const result = assessedSeason(
    assessTitle({
      item,
      chain: [entry(0, 100, 1)],
      catalog: new Map([[100, seadexEntry([movies])]]),
      libraryKey: 'Radarr:item1',
      arrUrl: null,
    }),
    0,
  )
  const listed = row(result, 'Movies')
  assert.equal(listed.excluded_by, undefined)
  assert.deepEqual(listed.selected_files, ['Movie.S01E01.mkv'])
  assert.equal(listed.size, 1_000_000)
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

test("Sonarr's specials season takes a specials batch whole, however many specials it holds", () => {
  const specials = release('Specials', labelled('Specials', 0, range(1, 5)))
  const result = assess({
    seasons: { 0: 2, 1: 12 },
    season: 0,
    chain: [entry(1, 100, 12)],
    best: new Map([[100, seadexEntry([specials])]]),
  })
  const listed = row(result, 'Specials')
  assert.equal(listed.excluded_by, undefined)
  assert.equal(takes(listed), 'whole torrent')
})

test("Sonarr's specials season takes as many episodes as it has of a release that numbers more", () => {
  const ovas = release('Ovas', unlabelled('Ovas', range(1, 3)))
  const result = assess({
    seasons: { 0: 2, 1: 12 },
    season: 0,
    chain: [entry(1, 100, 12)],
    best: new Map([[100, seadexEntry([ovas])]]),
  })
  assert.deepEqual(
    row(result, 'Ovas').selected_files,
    ovas.source_files!.slice(0, 2).map(file => file.name),
  )
})

const GB = 1024 ** 3

test("a Radarr movie's pick compares a release that labels one season by its labelled files, not its extras", () => {
  // Counted whole, the labelled release would have two files for the movie's one and lose to the smaller one.
  const labelledRelease = release(
    'Labelled',
    ['[Labelled] Movie - S01E01.mkv', '[Labelled] Movie - Interview.mkv'],
    4 * GB,
  )
  const plain = release('Plain', ['[Plain] Movie.mkv'], 3 * GB)
  const item: LocalItem = { arr: 'Radarr', id: 1, title: 'Movie', seasons: { 0: { groups: [], size: 0 } } }
  const result = assessedSeason(
    assessTitle({
      item,
      chain: [entry(0, 100, 1)],
      catalog: new Map([[100, seadexEntry([plain, labelledRelease])]]),
      libraryKey: 'Radarr:item1',
      arrUrl: null,
    }),
    0,
  )
  assert.equal(row(result, 'Labelled').target, true)
  assert.deepEqual(row(result, 'Labelled').selected_files, ['[Labelled] Movie - S01E01.mkv'])
})

/**
 * Cour 1's target where SeaDex lists, both flagged best, a batch of the whole season of 24 at `batch` bytes an
 * episode and a part-sized upload of Cour 1 at `upload` bytes an episode.
 */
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

/** The target of a season of 12 that SeaDex lists the releases of, all flagged best. */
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
  // AniList counts 13 episodes where Sonarr has 12 and files the leading episode as a special.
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
  // Cour 1's episodes are 1 GB each and Cour 2's 4 GB: 2.5 GB an episode over the whole batch.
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

/**
 * A season of 23 episodes in Sonarr with the special `S00E01`, `title`, at `absolute` among them, the season's episodes
 * numbered absolutely around it.
 */
const seasonWithSpecial = (absolute: number, title: string) =>
  sonarrEpisodes({ 1: 23 }, { specials: [{ episodeNumber: 1, title, absoluteEpisodeNumber: absolute }] }).map(
    episode =>
      episode.seasonNumber === 1 && Number(episode.absoluteEpisodeNumber) >= absolute
        ? { ...episode, absoluteEpisodeNumber: Number(episode.absoluteEpisodeNumber) + 1 }
        : episode,
  )

/**
 * Mushoku Tensei Season 1 in Sonarr: 23 episodes in two parts of 11 and 12, numbered absolutely 1–16 and 18–24, with
 * Eris the Goblin Slayer, `S00E01`, at absolute 17 between its 16th and 17th episodes.
 */
const erisSeries = () => seasonWithSpecial(17, 'Eris the Goblin Slayer')

const ERIS = '[Thighs] Anime - 17.5 (S00E01).mkv'

/** Thighs's Mushoku Tensei Season 1 batch: episodes 01–23 without season labels, and Eris labelled `17.5 (S00E01)`. */
const thighs = (length = 1_000_000) =>
  release('Thighs', [...unlabelled('Thighs', range(1, 17)), ERIS, ...unlabelled('Thighs', range(18, 23))], length)

/** Mushoku Tensei Season 1, both of whose parts list `releases`. */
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

/** The size of a release's files of the given names. */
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

/** A release whose file `name` is `length` bytes, its size following. */
function resized(listed: ReleaseCandidate, name: string, length: number): ReleaseCandidate {
  const files = listed.source_files!.map(file => (file.name === name ? { ...file, length } : file))
  return {
    ...listed,
    size: files.reduce((sum, file) => sum + file.length, 0),
    source_files: files,
    torrent_files: listed.torrent_files!.map(torrent => ({ ...torrent, files })),
  }
}

test('saved results keep the bundled specials each release is downloaded with', () => {
  const [saved] = normalizeResults(JSON.parse(JSON.stringify([erisSeason([thighs()])])))
  assert.deepEqual(row(saved, 'Thighs', 'Cour 2').bundled_specials, [
    { episode: 1, title: 'Eris the Goblin Slayer', file: ERIS },
  ])
  assert.equal(row(saved, 'Thighs', 'Cour 1').bundled_specials, undefined)
})

test('a bundled special plays no part in the pick, the per-episode limit or missing episodes', () => {
  // Thighs's episodes are 1 GB and Eris 20 GB; Plain's episodes are 1.5 GB, with no special.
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

/**
 * Two seasons in Sonarr, of 12 unless `secondSeason` says otherwise: Season 1 numbered absolutely 1–5 and 7–13 around
 * the special `S00E01` at 6, then the special `S00E02` at 14, then Season 2 from 15, and `S00E03` with no absolute
 * number.
 */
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

/** Each season's bundled specials, by number, of a release of both seasons and `SPECIALS` that `listedBy` list. */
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
  // S00E01 sits inside Season 1; S00E02 between the seasons and S00E03 without a number go with Season 2, the last.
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
  // Sonarr's Season 2 has 6 episodes, so the batch's twelve labelled S02 do not fit its episode order there, and Season
  // 2 takes none of its files. S00E02 and S00E03, which would go with Season 2 as the last season listing the batch,
  // go with Season 1, which takes it.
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

/** Complementary uploads of one group, as the catalog merges them into one release of all their torrents. */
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
  // Sonarr numbers the special at absolute 6, inside the first part. The first part's entry lists only the upload of
  // its episodes; the second part's lists both uploads merged, the second of which holds the special.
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
