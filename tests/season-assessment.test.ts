// The season scope at the season assessment: what a Sonarr season, part or split season lists and takes of the
// releases SeaDex lists, now that each file is looked up among Sonarr's episodes. The test wrapper holds every result
// to the listing rules.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { seriesEpisodes } from '../server/library.js'
import type { ChainEntry, LocalItem, LocalSeason, ReleaseCandidate, SeaDexEntry } from '../server/types.js'
import type { Release, ResultItem } from '../shared/contracts.js'
import { episodeRangeLabel } from '../shared/releases.js'
import { assessSeason } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'

let created = 0
const nextHash = () => '0123456789abcdef'[created++ % 16].repeat(40)

/** A release of the given file names, on one public torrent. */
function release(group: string, names: string[]): ReleaseCandidate {
  const files = names.map((name, index) => ({ name, length: 1_000_000 + index }))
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

/**
 * Sonarr's episode resources of a series of `seasons` (season → episode count), numbered absolutely unless
 * `absolute` is false, with `specials` as season 0.
 */
function sonarrEpisodes(
  seasons: Record<number, number>,
  { absolute = true, specials = [] as { episodeNumber: number; title: string; airDate?: string }[] } = {},
) {
  let place = 0
  return [
    ...specials.map(special => ({ seasonNumber: 0, ...special })),
    ...Object.entries(seasons).flatMap(([season, count]) =>
      range(1, count).map(episodeNumber => ({
        seasonNumber: Number(season),
        episodeNumber,
        ...(absolute ? { absoluteEpisodeNumber: ++place } : {}),
      })),
    ),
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
  return assessSeason({
    item,
    season: options.season,
    local: seasons[options.season],
    chain: options.chain,
    best: options.best,
    libraryKey: 'Sonarr:item1',
    arrUrl: null,
  })
}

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

/** Babylonia's case: a season of 21 labelled `S01E00`–`S01E21`, its episode 0 titled like a special of the series. */
const leadingBatch = () =>
  release('Leading', [
    '[Leading] Anime - S01E00 - Initium Iter.mkv',
    ...labelled('Leading', 1, range(1, 21)),
    '[Leading] Anime - NCOP.mkv',
  ])

test("an episode 0 labelled in the season is taken with it when it is a special's title, and the finale is kept", () => {
  const batch = leadingBatch()
  const result = assess({
    seasons: { 1: 21 },
    season: 1,
    chain: [entry(1, 100, 21)],
    best: new Map([[100, seadexEntry([batch])]]),
    episodes: sonarrEpisodes(
      { 1: 21 },
      { specials: [{ episodeNumber: 5, title: 'Episode 0 Initium Iter', airDate: '2019-10-05' }] },
    ),
  })
  const listed = row(result, 'Leading')
  assert.equal(listed.target, true)
  assert.deepEqual(
    listed.selected_files,
    batch.source_files!.slice(0, 22).map(file => file.name),
  )
  assert.ok(listed.selected_files?.includes('[Leading] Anime - S01E21.mkv'), 'the finale is kept')
})

test('an episode 0 labelled in the season with no special to be is left out, and the finale is kept', () => {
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

test('a cour-sized upload both cours list is listed only for the cour whose episodes it has', () => {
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
  assert.deepEqual(result.unavailable_parts, [{ label: 'Cour 2', reason: 'No release candidates available' }])
})

test("an entry whose torrents label two seasons, neither of them Sonarr's, lists the releases holding the season's episodes", () => {
  // Sonarr's third season is one group's second half of Season 2 and the other's episodes 25–36 of Season 1.
  const second = release('Second', labelled('Second', 2, range(13, 24)))
  const first = release('First', labelled('First', 1, range(25, 36)))
  const result = assess({
    seasons: { 1: 12, 2: 12, 3: 12 },
    season: 3,
    chain: [entry(1, 100, 12), entry(2, 200, 12), entry(3, 300, 12)],
    best: new Map([[300, seadexEntry({ 2: [second], 1: [first] })]]),
  })
  assert.deepEqual(result.unavailable_parts, [])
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
    best: new Map([[100, seadexEntry({ 1: [season], 0: [specials] })]]),
  })
  assert.deepEqual(
    result.releases.map(listed => listed.releaseGroup),
    ['Season'],
  )
})

test("a torrent of several movies listed for a Radarr movie gives it the first movie's file", () => {
  const movies = release('Movies', ['Movie.S01E01.mkv', 'Movie.S01E02.mkv', 'Movie.S01E03.mkv'])
  const item: LocalItem = { arr: 'Radarr', id: 1, title: 'Movie', seasons: { 0: { groups: [], size: 0 } } }
  const result = assessSeason({
    item,
    season: 0,
    local: item.seasons[0],
    chain: [entry(0, 100, 1)],
    best: new Map([[100, seadexEntry([movies])]]),
    libraryKey: 'Radarr:item1',
    arrUrl: null,
  })
  const listed = row(result, 'Movies')
  assert.equal(listed.excluded_by, undefined)
  assert.deepEqual(listed.selected_files, ['Movie.S01E01.mkv'])
  assert.equal(listed.size, 1_000_000)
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
