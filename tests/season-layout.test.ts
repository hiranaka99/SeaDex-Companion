import assert from 'node:assert/strict'
import { test } from 'node:test'
import { layoutSeasons, type SeasonLayout, type SeasonMatch } from '../server/season-layout.js'
import type { ChainEntry, LocalItem, LocalSeason, SonarrEpisode } from '../server/types.js'

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)

type Run = { season: number; episodes: number } | { special: number; title: string; numbered?: boolean }

function series(...runs: Run[]): SonarrEpisode[] {
  let absolute = 0
  const episodes: SonarrEpisode[] = []
  for (const run of runs) {
    if ('special' in run) {
      const numbered = run.numbered === false ? {} : { absolute: ++absolute }
      episodes.push({ season: 0, episode: run.special, title: run.title, ...numbered })
      continue
    }
    for (const episode of range(1, run.episodes)) episodes.push({ season: run.season, episode, absolute: ++absolute })
  }
  return episodes.sort((left, right) => left.season - right.season || left.episode - right.episode)
}

function title(
  episodes: SonarrEpisode[],
  { shown, library = {} }: { shown?: number[]; library?: Record<number, Partial<LocalSeason>> } = {},
): LocalItem {
  const seasons = shown ?? [...new Set(episodes.filter(episode => episode.season > 0).map(episode => episode.season))]
  return {
    arr: 'Sonarr',
    id: 1,
    title: 'Anime',
    episodes,
    seasons: Object.fromEntries(
      seasons.map(season => {
        const numbers = episodes.filter(episode => episode.season === season).map(episode => episode.episode)
        const local: LocalSeason = {
          groups: [],
          size: 0,
          episode_count: numbers.length,
          episode_numbers: numbers,
          ...library[season],
        }
        return [season, local]
      }),
    ),
  }
}

function entry(season: number, id: number, ...counts: number[]): ChainEntry {
  return {
    season,
    id,
    ids: counts.map((_, index) => id + index),
    episodeCount: counts.reduce((sum, count) => sum + count, 0),
    parts: counts.map((count, index) => ({ id: id + index, episodeCount: count, title: `Part ${index + 1}` })),
  }
}

function season(layout: SeasonLayout[], number: number): SeasonLayout {
  const found = layout.find(laid => laid.season === number)
  assert.ok(found, `season ${number} is laid out`)
  return found
}

const parts = (laid: SeasonLayout) =>
  laid.parts.map(part => [
    part.label,
    part.id,
    part.episodeNumbers ? `${part.episodeNumbers[0]}–${part.episodeNumbers.at(-1)}` : null,
    (part.anchor.leading || []).map(special => `S00E${special.episode}`),
  ])

test('Mushoku Tensei Season 2 holds its leading episode on the first of its two parts', () => {
  const mushoku = series(
    { season: 1, episodes: 24 },
    { special: 2, title: 'Guardian Fitz' },
    { season: 2, episodes: 24 },
  )
  const { seasons } = layoutSeasons({
    item: title(mushoku),
    chain: [entry(1, 108465, 11, 12), entry(2, 146065, 13, 12)],
  })
  assert.deepEqual(parts(season(seasons, 2)), [
    ['Cour 1', 146065, '1–12', ['S00E2']],
    ['Cour 2', 146066, '13–24', []],
  ])
  assert.deepEqual(
    season(seasons, 2).parts.map(part => part.absoluteStretch),
    [
      { first: 25, last: 37 },
      { first: 38, last: 49 },
    ],
  )
  const whole = layoutSeasons({ item: title(mushoku), chain: [entry(1, 108465, 23), entry(2, 146065, 25)] })
  assert.deepEqual(parts(season(whole.seasons, 2)), [[null, 146065, '1–24', ['S00E2']]])
  assert.equal(season(whole.seasons, 2).parts[0].episodeCount, 24)
})

test('a season Sonarr numbers as many episodes as AniList counts has no leading episode', () => {
  const mushoku = series(
    { season: 1, episodes: 24 },
    { special: 2, title: 'Guardian Fitz' },
    { season: 2, episodes: 25 },
  )
  const { seasons } = layoutSeasons({
    item: title(mushoku),
    chain: [entry(1, 108465, 11, 13), entry(2, 146065, 13, 12)],
  })
  assert.deepEqual(parts(season(seasons, 2)), [
    ['Cour 1', 146065, '1–13', []],
    ['Cour 2', 146066, '14–25', []],
  ])
})

test('a season whose specials have no absolute numbers has no leading episode, and its last part is the short one', () => {
  const mushoku = series(
    { season: 1, episodes: 24 },
    { special: 2, title: 'Guardian Fitz', numbered: false },
    { season: 2, episodes: 24 },
  )
  const { seasons } = layoutSeasons({
    item: title(mushoku),
    chain: [entry(1, 108465, 11, 12), entry(2, 146065, 13, 12)],
  })
  assert.deepEqual(parts(season(seasons, 2)), [
    ['Cour 1', 146065, '1–13', []],
    ['Cour 2', 146066, '14–24', []],
  ])
})

test('High School D×D Hero takes the special directly before it as its leading episode, not the OVA before that', () => {
  const dxd = series(
    { season: 1, episodes: 13 },
    { season: 2, episodes: 13 },
    { season: 3, episodes: 13 },
    { special: 5, title: 'OVA' },
    { special: 6, title: 'Holiness Behind the Gym' },
    { season: 4, episodes: 12 },
  )
  const { seasons } = layoutSeasons({ item: title(dxd, { shown: [4] }), chain: [entry(4, 97767, 13)] })
  assert.deepEqual(parts(season(seasons, 4)), [[null, 97767, '1–12', ['S00E6']]])
  assert.deepEqual(season(seasons, 4).parts[0].absoluteStretch, { first: 41, last: 53 })
})

test("Bleach's 16 split seasons share one entry before its sequel's four entries share one season", () => {
  const counts = [20, 21, 22, 28, 18, 22, 20, 16, 22, 16, 7, 17, 36, 51, 26, 24]
  const bleach = series(...[...counts, 52].map((episodes, index) => ({ season: index + 1, episodes })))
  const chain = [entry(1, 269, 366), entry(2, 116674, 13), entry(3, 159322, 13), entry(4, 1, 13), entry(5, 2, 13)]
  const { seasons } = layoutSeasons({ item: title(bleach), chain })
  for (const number of range(1, 16)) {
    assert.equal(season(seasons, number).entry?.id, 269)
    assert.deepEqual(season(seasons, number).split, { seasons: range(1, 16), spanEpisodes: 366 })
  }
  const second = season(seasons, 2)
  assert.deepEqual(parts(second), [[null, 269, '1–21', []]])
  assert.deepEqual(second.parts[0].anchor, { season: 2, episodes: range(1, 21), entryStart: 1 })
  assert.equal(second.parts[0].anilistEpisodes, 366)
  assert.deepEqual(parts(season(seasons, 17)), [
    ['Cour 1', 116674, '1–13', []],
    ['Cour 2', 159322, '14–26', []],
    ['Cour 3', 1, '27–39', []],
    ['Cour 4', 2, '40–52', []],
  ])
  assert.deepEqual(
    season(seasons, 17).otherSeasons.map(other => [other.season, other.ids]),
    range(1, 16).map(number => [number, [269]]),
  )
  assert.deepEqual(second.otherSeasons.at(-1), {
    season: 17,
    ids: [116674, 159322, 1, 2],
    titles: ['Part 1'],
  })
  assert.deepEqual(second.otherSeasons.at(0), { season: 1, ids: [], titles: [] })
})

test('several AniList entries share a Sonarr season only when their episodes add up to it', () => {
  const layout = (counts: number[], ...chain: ChainEntry[]) =>
    layoutSeasons({ item: title(series(...counts.map((episodes, index) => ({ season: index + 1, episodes })))), chain })
      .seasons
  assert.deepEqual(parts(season(layout([26], entry(1, 100, 13), entry(2, 101, 13)), 1)), [
    ['Cour 1', 100, '1–13', []],
    ['Cour 2', 101, '14–26', []],
  ])
  assert.deepEqual(
    season(layout([26, 12], entry(1, 100, 13), entry(2, 101, 12), entry(3, 102, 12)), 1).entry?.ids,
    [100],
  )
})

test('a season the chain cannot be aligned with is left without an entry', () => {
  const layout = (shown: Record<number, number>, ...chain: ChainEntry[]) => {
    const seasons = Object.keys(shown).map(Number)
    const episodes = series(...seasons.map(number => ({ season: number, episodes: shown[number] })))
    return layoutSeasons({ item: title(episodes, { shown: seasons }), chain }).seasons
  }
  const continuous = [entry(1, 100, 63), entry(2, 101, 13), entry(3, 102, 13)]
  assert.equal(season(layout({ 1: 20, 3: 22 }, ...continuous), 3).entry, null)
  assert.equal(season(layout({ 1: 20, 2: 21, 3: 26 }, ...continuous), 3).entry, null)
  assert.equal(season(layout({ 1: 6, 2: 6 }, entry(1, 100, 13), entry(2, 101, 12)), 2).entry, null)
  assert.equal(season(layout({ 1: 20, 2: 21, 3: 0 }, ...continuous), 3).entry, null)
  const unmatched = season(layout({ 1: 20, 2: 21, 3: 0 }, ...continuous), 3)
  assert.deepEqual([unmatched.parts, unmatched.split], [[], undefined])
})

test('a title every season of which is matched manually is laid out from the matches', () => {
  const continuous = series({ season: 1, episodes: 20 }, { season: 2, episodes: 21 }, { season: 3, episodes: 22 })
  const same = entry(1, 100, 63)
  const matched = (entries: ChainEntry[]) =>
    layoutSeasons({
      item: title(continuous),
      chain: [],
      matches: new Map(
        entries.map((matchedEntry, index): [number, SeasonMatch] => [
          index + 1,
          { entry: matchedEntry, ids: matchedEntry.ids },
        ]),
      ),
    }).seasons
  const split = matched([same, same, same])
  assert.deepEqual(season(split, 2).split, { seasons: [1, 2, 3], spanEpisodes: 63 })
  assert.deepEqual(season(split, 2).parts[0].anchor.entryStart, 1)
  assert.ok(season(split, 2).match)
  const unrelated = matched([entry(1, 100, 20), entry(1, 200, 21), entry(1, 300, 22)])
  assert.deepEqual(
    unrelated.map(laid => [laid.entry?.id, laid.split]),
    [
      [100, undefined],
      [200, undefined],
      [300, undefined],
    ],
  )
})

test('a manual match agreeing with a split season keeps its stretch, and any other match replaces it', () => {
  const continuous = series({ season: 1, episodes: 20 }, { season: 2, episodes: 21 }, { season: 3, episodes: 22 })
  const chain = [entry(1, 100, 63)]
  const layout = (match: SeasonMatch) =>
    season(layoutSeasons({ item: title(continuous), chain, matches: new Map([[2, match]]) }).seasons, 2)
  const agreeing = layout({ entry: chain[0], ids: [100] })
  assert.deepEqual(agreeing.split, { seasons: [1, 2, 3], spanEpisodes: 63 })
  assert.deepEqual(agreeing.parts[0].anchor.entryStart, 1)
  const other = layout({ entry: entry(2, 900, 21), ids: [900] })
  assert.deepEqual([other.entry?.id, other.split, other.parts[0].anchor.entryStart], [900, undefined, undefined])
  assert.equal(layout({ entry: null, ids: [900] }).entry, null)
})

test('the last part takes the Sonarr episodes the earlier parts leave', () => {
  const { seasons } = layoutSeasons({ item: title(series({ season: 1, episodes: 24 })), chain: [entry(1, 1, 12, 13)] })
  assert.deepEqual(parts(season(seasons, 1)), [
    ['Cour 1', 1, '1–12', []],
    ['Cour 2', 2, '13–24', []],
  ])
})

const aligned = (layout: SeasonLayout[]) => layout.map(laid => laid.parts.map(part => part.id))

const alignedWith = (counts: number[], ...chain: ChainEntry[]) =>
  layoutSeasons({ item: title(series(...counts.map((episodes, index) => ({ season: index + 1, episodes })))), chain })
    .seasons

test('a short entry TVDB files as specials takes no season, so the seasons after it keep their own entries', () => {
  const sins = alignedWith(
    [24, 24, 24, 24],
    entry(1, 100, 24),
    entry(2, 200, 4),
    entry(3, 300, 24),
    entry(4, 400, 24),
    entry(5, 500, 24),
  )
  assert.deepEqual(aligned(sins), [[100], [300], [400], [500]])
  assert.deepEqual(aligned(alignedWith([12, 12], entry(1, 100, 12), entry(2, 200, 11), entry(3, 300, 12))), [
    [100],
    [200],
  ])
})

test('entries the chain groups as parts of one season are separate seasons where TVDB counts them so', () => {
  const revengers = alignedWith([24, 13, 13], entry(1, 100, 24), entry(2, 200, 13, 13))
  assert.deepEqual(aligned(revengers), [[100], [200], [201]])
  assert.deepEqual(
    revengers.map(laid => laid.parts.map(part => part.label)),
    [[null], [null], [null]],
  )
  assert.deepEqual(aligned(alignedWith([24, 26], entry(1, 100, 24), entry(2, 200, 13, 13))), [[100], [200, 201]])
  const airing: ChainEntry = {
    ...entry(1, 100, 293),
    ids: [100, 101],
    parts: [
      { id: 100, episodeCount: 293 },
      { id: 101, episodeCount: null },
    ],
  }
  assert.deepEqual(aligned(alignedWith([293], { ...airing, episodeCount: null })), [[100]])
})

test('a season the chain has no entry for is left without one, and the seasons after it keep theirs', () => {
  const panic = alignedWith([24, 12, 13, 12], entry(1, 100, 24), entry(2, 200, 13), entry(3, 300, 12))
  assert.deepEqual(aligned(panic), [[100], [], [200], [300]])
  assert.equal(season(panic, 2).entry, null)
  const lupin = alignedWith(
    [23, 26, 24, 24],
    entry(1, 100, 23),
    entry(2, 200, 24),
    entry(3, 300, 24),
    entry(4, 400, 25),
  )
  assert.deepEqual(aligned(lupin), [[100], [200], [300], [400]])
})

test('entries that add up to a season and its leading episode share the season', () => {
  const zestiria = series({ special: 2, title: 'Prologue: The Age of Chaos' }, { season: 1, episodes: 25 })
  const { seasons } = layoutSeasons({ item: title(zestiria), chain: [entry(1, 100, 13), entry(2, 200, 13)] })
  assert.deepEqual(parts(season(seasons, 1)), [
    ['Cour 1', 100, '1–12', ['S00E2']],
    ['Cour 2', 200, '13–25', []],
  ])
  const unnumbered = series({ special: 2, title: 'Prologue', numbered: false }, { season: 1, episodes: 25 })
  const alone = layoutSeasons({ item: title(unnumbered), chain: [entry(1, 100, 13), entry(2, 200, 13)] })
  assert.deepEqual(aligned(alone.seasons), [[100]])
})

test('a long-running title lays out every season against its chain promptly', () => {
  const counts = range(1, 60).map(number => 10 + (number % 4))
  const long = series(...counts.map((episodes, index) => ({ season: index + 1, episodes })))
  const chain = counts.map((episodes, index) => entry(index + 1, (index + 1) * 100, episodes - 5, 5))
  const started = performance.now()
  const { seasons } = layoutSeasons({ item: title(long), chain })
  const elapsed = performance.now() - started
  assert.deepEqual(
    aligned(seasons),
    range(1, 60).map(number => [number * 100, number * 100 + 1]),
  )
  assert.ok(elapsed < 1000, `60 seasons laid out in ${Math.round(elapsed)} ms`)
})
