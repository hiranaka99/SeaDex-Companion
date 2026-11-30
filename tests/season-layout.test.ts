// The season layout of a title, built from its AniList entries and Sonarr's episodes alone: how each Sonarr season
// divides into parts, which Sonarr episodes each part holds, and what the library holds of them. No release is read.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { layoutSeasons, type SeasonLayout, type SeasonMatch } from '../server/season-layout.js'
import type { ChainEntry, LocalItem, LocalSeason, SonarrEpisode } from '../server/types.js'

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)

/** A run of a Sonarr series in absolute order: a regular season's episodes, or one special in season 0. */
type Run =
  | { season: number; episodes: number }
  /** A special; `numbered` false gives it no absolute number, as Sonarr leaves most specials. */
  | { special: number; title: string; numbered?: boolean }

/** Sonarr's episodes of a series, numbered absolutely in the order of `runs`. */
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

/**
 * A Sonarr title with `episodes`, showing `shown` of its seasons (default: every regular season), each holding the
 * library data `library` gives it.
 */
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

/** An AniList entry for Sonarr season `season`, of one part per count in `counts`, IDs from `id` on. */
function entry(season: number, id: number, ...counts: number[]): ChainEntry {
  return {
    season,
    id,
    ids: counts.map((_, index) => id + index),
    episodeCount: counts.reduce((sum, count) => sum + count, 0),
    parts: counts.map((count, index) => ({ id: id + index, episodeCount: count, title: `Part ${index + 1}` })),
  }
}

/** One season of a layout. */
function season(layout: SeasonLayout[], number: number): SeasonLayout {
  const found = layout.find(laid => laid.season === number)
  assert.ok(found, `season ${number} is laid out`)
  return found
}

/** Each part of a season as it reads: label, AniList ID, first and last Sonarr episode, leading specials. */
const parts = (laid: SeasonLayout) =>
  laid.parts.map(part => [
    part.label,
    part.id,
    part.episodeNumbers ? `${part.episodeNumbers[0]}–${part.episodeNumbers.at(-1)}` : null,
    (part.anchor.leading || []).map(special => `S00E${special.episode}`),
  ])

test('Mushoku Tensei Season 2 holds its leading episode on the first of its two parts', () => {
  // AniList counts 13 + 12 episodes, Sonarr's season has 24, and Guardian Fitz sits directly before it at absolute 25.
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
  // A season SeaDex does not split holds its leading episode too.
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
  // AniList counts 13 episodes and Sonarr's season 12. Absolute 40 is the 2015 OVA AniList does not count, 41 is
  // "Holiness Behind the Gym", and the season starts at 42.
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
  // A split season is anchored at the first split season's first episode, and compared with the entry's whole count.
  assert.deepEqual(second.parts[0].anchor, { season: 2, episodes: range(1, 21), entryStart: 1 })
  assert.equal(second.parts[0].anilistEpisodes, 366)
  assert.deepEqual(parts(season(seasons, 17)), [
    ['Cour 1', 116674, '1–13', []],
    ['Cour 2', 159322, '14–26', []],
    ['Cour 3', 1, '27–39', []],
    ['Cour 4', 2, '40–52', []],
  ])
  // A multi-season batch is recognised in the other seasons' SeaDex entries, which leave out the season's own.
  assert.deepEqual(
    season(seasons, 17).otherSeasons.map(other => [other.season, other.ids]),
    range(1, 16).map(number => [number, [269]]),
  )
  assert.deepEqual(second.otherSeasons.at(-1), { season: 17, ids: [116674, 159322, 1, 2] })
  assert.deepEqual(second.otherSeasons.at(0), { season: 1, ids: [] })
})

test('several AniList entries share a Sonarr season only when their episodes add up to it', () => {
  const layout = (counts: number[], ...chain: ChainEntry[]) =>
    layoutSeasons({ item: title(series(...counts.map((episodes, index) => ({ season: index + 1, episodes })))), chain })
      .seasons
  assert.deepEqual(parts(season(layout([26], entry(1, 100, 13), entry(2, 101, 13)), 1)), [
    ['Cour 1', 100, '1–13', []],
    ['Cour 2', 101, '14–26', []],
  ])
  // 13 + 12 episodes cannot cover a season of 26.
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
  // Season 2 is missing, so season 3 cannot be told to follow the continuous entry.
  assert.equal(season(layout({ 1: 20, 3: 22 }, ...continuous), 3).entry, null)
  // Seasons 1–3 hold 67 episodes, four more than the continuous entry, which a sequel cannot take.
  assert.equal(season(layout({ 1: 20, 2: 21, 3: 26 }, ...continuous), 3).entry, null)
  // Two seasons of 6 hold fewer episodes than the first entry's 13.
  assert.equal(season(layout({ 1: 6, 2: 6 }, entry(1, 100, 13), entry(2, 101, 12)), 2).entry, null)
  // Season 3 lists no episode after the continuous entry was aligned.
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
  // One continuous entry matched to every season keeps each split season's own stretch.
  const split = matched([same, same, same])
  assert.deepEqual(season(split, 2).split, { seasons: [1, 2, 3], spanEpisodes: 63 })
  assert.deepEqual(season(split, 2).parts[0].anchor.entryStart, 1)
  assert.ok(season(split, 2).match)
  // Unrelated entries never form a split season.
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
  // A match AniList gave no entry for leaves the season unmatched.
  assert.equal(layout({ entry: null, ids: [900] }).entry, null)
})

test('the last part takes the Sonarr episodes the earlier parts leave', () => {
  const { seasons } = layoutSeasons({ item: title(series({ season: 1, episodes: 24 })), chain: [entry(1, 1, 12, 13)] })
  assert.deepEqual(parts(season(seasons, 1)), [
    ['Cour 1', 1, '1–12', []],
    ['Cour 2', 2, '13–24', []],
  ])
})

test('each part is owned by the release groups holding its own episodes', () => {
  const sizes = Object.fromEntries(range(1, 25).map(episode => [episode, 10]))
  const groups = { ABdex: range(1, 12), LostYears: range(13, 25), NAN0: [13, 14, 15] }
  const item = title(series({ season: 1, episodes: 25 }), {
    library: { 1: { groups: Object.keys(groups), groups_by_episode: groups, sizes_by_episode: sizes } },
  })
  const laid = season(layoutSeasons({ item, chain: [entry(1, 1, 12, 13)] }).seasons, 1)
  assert.equal(laid.preciseOwnership, true)
  assert.deepEqual(
    laid.parts.map(part => part.ownership),
    [
      { have: ['ABdex'], owned: ['ABdex'], size: 120 },
      { have: ['LostYears', 'NAN0'], owned: ['LostYears'], size: 130 },
    ],
  )
})

test("a part's size is its share of the season's when the library gives no size per episode", () => {
  const item: LocalItem = { arr: 'Sonarr', id: 1, title: 'Anime', seasons: { 1: { groups: ['Group'], size: 2500 } } }
  const laid = season(layoutSeasons({ item, chain: [entry(1, 1, 12, 13)] }).seasons, 1)
  assert.equal(laid.preciseOwnership, false)
  assert.deepEqual(
    laid.parts.map(part => [part.episodeCount, part.ownership]),
    [
      [12, { have: ['Group'], owned: ['Group'], size: 1200 }],
      [13, { have: ['Group'], owned: ['Group'], size: 1300 }],
    ],
  )
})

/** The AniList IDs each season of a layout is aligned with. */
const aligned = (layout: SeasonLayout[]) => layout.map(laid => laid.parts.map(part => part.id))

/** The layout of a title whose regular seasons hold `counts` episodes, aligned with `chain`. */
const alignedWith = (counts: number[], ...chain: ChainEntry[]) =>
  layoutSeasons({ item: title(series(...counts.map((episodes, index) => ({ season: index + 1, episodes })))), chain })
    .seasons

test('a short entry TVDB files as specials takes no season, so the seasons after it keep their own entries', () => {
  // The Seven Deadly Sins: "Signs of Holy War", 4 episodes, sits between the first and second seasons on AniList and
  // among the specials on TVDB. It took season 2, and every later season the entry before its own.
  const sins = alignedWith(
    [24, 24, 24, 24],
    entry(1, 100, 24),
    entry(2, 200, 4),
    entry(3, 300, 24),
    entry(4, 400, 24),
    entry(5, 500, 24),
  )
  assert.deepEqual(aligned(sins), [[100], [300], [400], [500]])
  // An entry near the season's length is the season, however the next one counts.
  assert.deepEqual(aligned(alignedWith([12, 12], entry(1, 100, 12), entry(2, 200, 11), entry(3, 300, 12))), [
    [100],
    [200],
  ])
})

test('entries the chain groups as parts of one season are separate seasons where TVDB counts them so', () => {
  // Tokyo Revengers: AniList's English titles call the third entry "Season 2 Part 2", so the chain groups it with
  // the second, while TVDB gives each a season of 13.
  const revengers = alignedWith([24, 13, 13], entry(1, 100, 24), entry(2, 200, 13, 13))
  assert.deepEqual(aligned(revengers), [[100], [200], [201]])
  assert.deepEqual(
    revengers.map(laid => laid.parts.map(part => part.label)),
    [[null], [null], [null]],
  )
  // Where TVDB keeps them in one season, they stay its parts.
  assert.deepEqual(aligned(alignedWith([24, 26], entry(1, 100, 24), entry(2, 200, 13, 13))), [[100], [200, 201]])
  // A second part AniList has no episode count for yet leaves the season to the first.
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
  // Full Metal Panic!: TVDB's season 2 is Fumoffu, a side story the chain of sequels does not hold. Season 3 took
  // Invisible Victory, and season 4 nothing.
  const panic = alignedWith([24, 12, 13, 12], entry(1, 100, 24), entry(2, 200, 13), entry(3, 300, 12))
  assert.deepEqual(aligned(panic), [[100], [], [200], [300]])
  assert.equal(season(panic, 2).entry, null)
  // With entries to spare, no season is skipped: Lupin III's seasons take Part IV to Part 6 in turn, though the
  // counts of two differ by an episode or two.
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
  // Tales of Zestiria the X: AniList counts 13 + 13, TVDB one season of 25 with the prologue as a special directly
  // before it. The season took the first entry alone, and the second was never listed.
  const zestiria = series({ special: 2, title: 'Prologue: The Age of Chaos' }, { season: 1, episodes: 25 })
  const { seasons } = layoutSeasons({ item: title(zestiria), chain: [entry(1, 100, 13), entry(2, 200, 13)] })
  assert.deepEqual(parts(season(seasons, 1)), [
    ['Cour 1', 100, '1–12', ['S00E2']],
    ['Cour 2', 200, '13–25', []],
  ])
  // Without the special's absolute number nothing shows the season is one episode short of both.
  const unnumbered = series({ special: 2, title: 'Prologue', numbered: false }, { season: 1, episodes: 25 })
  const alone = layoutSeasons({ item: title(unnumbered), chain: [entry(1, 100, 13), entry(2, 200, 13)] })
  assert.deepEqual(aligned(alone.seasons), [[100]])
})
