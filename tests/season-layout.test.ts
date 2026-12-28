import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { seriesEpisodes } from '../server/library.js'
import { layoutSeasons, type SeasonLayout, type SeasonMatch } from '../server/season-layout.js'
import type { ChainEntry, LocalItem, LocalSeason, SonarrEpisode } from '../server/types.js'

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)

type Run =
  | { season: number; episodes: number; year?: number }
  | { special: number; title: string; numbered?: boolean; aired?: string }

function series(...runs: Run[]): SonarrEpisode[] {
  let absolute = 0
  const episodes: SonarrEpisode[] = []
  for (const run of runs) {
    if ('special' in run) {
      const numbered = run.numbered === false ? {} : { absolute: ++absolute }
      const aired = run.aired ? { air_date: run.aired } : {}
      episodes.push({ season: 0, episode: run.special, title: run.title, ...numbered, ...aired })
      continue
    }
    const aired = run.year ? { air_date: `${run.year}-10-02` } : {}
    for (const episode of range(1, run.episodes))
      episodes.push({ season: run.season, episode, absolute: ++absolute, ...aired })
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
      seasons.map((season): [number, LocalSeason] => [season, { groups: [], size: 0, ...library[season] }]),
    ),
  }
}

function entry(season: number, id: number, ...counts: (number | null)[]): ChainEntry {
  return {
    season,
    id,
    ids: counts.map((_, index) => id + index),
    episodeCount: counts.includes(null) ? null : counts.reduce<number>((sum, count) => sum + (count ?? 0), 0),
    parts: counts.map((count, index) => ({ id: id + index, episodeCount: count, titles: [`Part ${index + 1}`] })),
  }
}

const ofYear = (year: number | undefined, entry: ChainEntry): ChainEntry => ({
  ...entry,
  parts: entry.parts.map(part => ({ ...part, ...(year ? { year } : {}) })),
})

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
  for (const episodes of [24, 26]) {
    const { seasons } = layoutSeasons({ item: title(series({ season: 1, episodes })), chain: [entry(1, 1, 12, 13)] })
    assert.deepEqual(parts(season(seasons, 1)), [
      ['Cour 1', 1, '1–12', []],
      ['Cour 2', 2, `13–${episodes}`, []],
    ])
  }
})

const aligned = (layout: SeasonLayout[]) => layout.map(laid => laid.parts.map(part => part.id))

const alignedWith = (counts: (number | { episodes: number; year: number })[], ...chain: ChainEntry[]) => {
  const runs = counts.map((count, index) => ({
    season: index + 1,
    ...(typeof count === 'number' ? { episodes: count } : count),
  }))
  return layoutSeasons({ item: title(series(...runs)), chain }).seasons
}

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

test('a short entry of half a season or more takes no season that aired years after it', () => {
  const monogatari = (year?: number) =>
    aligned(
      alignedWith(
        [15, 11, 23, 12, { episodes: 7, year: 2017 }, { episodes: 14, year: 2024 }],
        entry(1, 100, 15),
        entry(2, 200, 11),
        entry(3, 300, 26),
        entry(4, 400, 12),
        ofYear(year, entry(5, 500, 4)),
        entry(6, 600, 7),
        entry(7, 700, 5),
        entry(8, 800, 14),
      ),
    )
  assert.deepEqual(monogatari(2014), [[100], [200], [300], [400], [600], [800]])
  for (const year of [2016, undefined]) assert.deepEqual(monogatari(year), [[100], [200], [300], [400], [500], [600]])
  // Yuuki Yuuna is a Hero: TVDB's Season 2 of 12 holds AniList's six episodes and six it files elsewhere.
  const yuuna = [entry(1, 100, 12), ofYear(2017, entry(2, 200, 6)), ofYear(2021, entry(3, 300, 12)), entry(4, 400, 12)]
  const seasons = [12, { episodes: 12, year: 2017 }, { episodes: 12, year: 2021 }, 1]
  assert.deepEqual(aligned(alignedWith(seasons, ...yuuna)), [[100], [200], [300], [400]])
})

test('a season still airing takes its own entry, not a short one of an earlier year TVDB files as specials', () => {
  // The Seven Deadly Sins: "Signs of Holy War" (2016) comes before the Season 2 of 2018.
  const chain = [ofYear(2014, entry(1, 100, 24)), ofYear(2016, entry(2, 200, 4)), ofYear(2018, entry(3, 300, 24))]
  for (const listed of [1, 4, 6, 10, 21, 24])
    assert.deepEqual(
      aligned(
        alignedWith(
          [
            { episodes: 24, year: 2014 },
            { episodes: listed, year: 2018 },
          ],
          ...chain,
        ),
      ),
      [[100], [300]],
      `${listed} listed`,
    )
})

test('separate entries that add up to a season share it only when they aired by the time it did', () => {
  const [first, second] = [ofYear(2010, entry(1, 100, 13)), ofYear(2025, entry(2, 200, 13))]
  const original = { episodes: 26, year: 2010 }
  assert.deepEqual(aligned(alignedWith([original, { episodes: 30, year: 2025 }], first, second)), [[100], [200]])
  assert.deepEqual(aligned(alignedWith([original], first, second)), [[100]])
  assert.deepEqual(aligned(alignedWith([26], first, second)), [[100, 200]])
  assert.deepEqual(aligned(alignedWith([original], first, entry(2, 200, 13))), [[100, 200]])
  const nextCour = ofYear(2011, entry(2, 200, 13))
  assert.deepEqual(aligned(alignedWith([original, { episodes: 1, year: 2027 }], first, nextCour)), [[100, 200], []])
})

test('a one-episode entry Sonarr files as the special before a season is no part of that season', () => {
  const dropkick = series(
    { season: 1, episodes: 11 },
    { special: 2, title: 'Episode 12' },
    { season: 2, episodes: 11 },
    { season: 3, episodes: 12 },
  )
  const { seasons } = layoutSeasons({
    item: title(dropkick),
    chain: [entry(1, 100, 11), entry(2, 200, 1), entry(3, 300, 11), entry(4, 400, 12)],
  })
  assert.deepEqual(aligned(seasons), [[100], [300], [400]])
  assert.deepEqual(parts(season(seasons, 2)), [[null, 300, '1–11', []]])
})

test('a new season with one episode listed does not split the entry the season before it nearly fills', () => {
  const [stampede, stargaze] = [entry(1, 100, 12), entry(2, 200, 12)]
  const premiered = alignedWith([11, 1], stampede, stargaze)
  assert.deepEqual(aligned(premiered), [[100], [200]])
  assert.deepEqual(
    premiered.map(laid => laid.split),
    [undefined, undefined],
  )
  assert.deepEqual(season(alignedWith([11, 1], stampede), 2).split, { seasons: [1, 2], spanEpisodes: 12 })
  assert.deepEqual(season(alignedWith([7, 5, 12], stampede, stargaze), 2).split, { seasons: [1, 2], spanEpisodes: 12 })
})

test('the first episode of a new season does not move the finished seasons before it to other entries', () => {
  // Lupin III: the 24 episodes of Season 5 and the first of Season 6 are as many as the 25 of Part 6.
  const later = entry(2, 200, 24, 24, 25)
  const lupin = (listed: number) =>
    aligned(
      alignedWith(
        [
          { episodes: 23, year: 1971 },
          { episodes: 26, year: 2015 },
          { episodes: 24, year: 2018 },
          { episodes: listed, year: 2021 },
        ],
        ofYear(1971, entry(1, 100, 23)),
        { ...later, parts: later.parts.map((part, index) => ({ ...part, year: [2015, 2018, 2021][index] })) },
      ),
    )
  for (const listed of [1, 2, 24]) assert.deepEqual(lupin(listed), [[100], [200], [201], [202]], `${listed} listed`)
})

test('new episodes belong to the first part AniList gives no count for, not to a part announced after it', () => {
  const slime = alignedWith([27], entry(1, 100, 24, null, null))
  assert.deepEqual(parts(season(slime, 1)), [
    ['Cour 1', 100, '1–24', []],
    ['Cour 2', 101, '25–27', []],
  ])
  assert.deepEqual(parts(season(alignedWith([5], entry(1, 100, null, null)), 1)), [['Cour 1', 100, '1–5', []]])
})

test('an announced part is no part of the season until Sonarr lists episodes of it, and the others keep their names', () => {
  const mushoku = (episodes: number, ...counts: (number | null)[]) => {
    const listed = series({ season: 1, episodes: 23 }, { special: 2, title: 'Guardian Fitz' }, { season: 2, episodes })
    return layoutSeasons({ item: title(listed), chain: [entry(1, 100, 11, 12), entry(2, 200, ...counts)] }).seasons
  }
  assert.deepEqual(parts(season(mushoku(12, 13, null), 2)), [['Cour 1', 200, '1–12', ['S00E2']]])
  assert.deepEqual(parts(season(mushoku(12, 13, 12), 2)), [['Cour 1', 200, '1–12', ['S00E2']]])
  assert.deepEqual(parts(season(mushoku(5, 13, 12), 2)), [['Cour 1', 200, '1–5', []]])
  assert.deepEqual(parts(season(mushoku(14, 13, null), 2)), [
    ['Cour 1', 200, '1–13', []],
    ['Cour 2', 201, '14–14', []],
  ])
  assert.equal(season(mushoku(12, 13, null), 2).laterPartAnnounced, true)
  assert.equal(season(mushoku(13, 13, null), 2).laterPartAnnounced, true)
  assert.equal(season(mushoku(14, 13, null), 2).laterPartAnnounced, undefined)
  const seasons = alignedWith([12, 5], entry(1, 100, 12, null))
  assert.deepEqual(aligned(seasons), [[100], [101]])
  assert.deepEqual(
    seasons.map(laid => laid.laterPartAnnounced),
    [undefined, undefined],
    'Sonarr lists the second part as a season of its own',
  )
  const chosen = entry(1, 100, 12, 12)
  const matched = layoutSeasons({
    item: title(series({ season: 1, episodes: 12 })),
    chain: [entry(1, 100, 12)],
    matches: new Map([[1, { entry: chosen, ids: chosen.ids }]]),
  })
  assert.deepEqual(aligned(matched.seasons), [[100, 101]])
})

test('the first part keeps its name and its episodes at every episode count Sonarr goes through', () => {
  for (const announced of [null, 12])
    for (const episodes of range(1, 25)) {
      const laid = season(alignedWith([episodes], entry(1, 100, 13, announced)), 1)
      assert.deepEqual(
        parts(laid),
        episodes <= 13
          ? [['Cour 1', 100, `1–${episodes}`, []]]
          : [
              ['Cour 1', 100, '1–13', []],
              ['Cour 2', 101, `14–${episodes}`, []],
            ],
      )
    }
  const listed = series({ season: 1, episodes: 13 }, { season: 2, episodes: 1 })
  const { seasons } = layoutSeasons({ item: title(listed, { shown: [1] }), chain: [entry(1, 100, 13, 13)] })
  assert.deepEqual(parts(season(seasons, 1)), [[null, 100, '1–13', []]], 'Sonarr lists a later season')
})

test('a season reaches into the next part only until four weeks after its last episode', () => {
  const chain = [entry(1, 100, 12, 12)]
  const airedAgo = (days: number) => {
    const air_date = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
    const episodes = series({ season: 1, episodes: 13 }).map(episode => ({ ...episode, air_date }))
    return parts(season(layoutSeasons({ item: title(episodes), chain }).seasons, 1)).map(([, id, own]) => [id, own])
  }
  assert.deepEqual(airedAgo(3), [
    [100, '1–12'],
    [101, '13–13'],
  ])
  assert.deepEqual(airedAgo(60), [[100, '1–13']])
})

test('a season with a season after it does not reach into the part that season is', () => {
  const chain = [entry(1, 100, 12, 12), entry(3, 300, 12)]
  const twoOfThree = (episodes: number[], shown?: number[]) =>
    aligned(
      layoutSeasons({
        item: title(series(...episodes.map((count, index) => ({ season: index + 1, episodes: count }))), { shown }),
        chain,
      }).seasons,
    )
  for (const second of [1, 3, 6, 11, 12, 13, 14, 15])
    assert.deepEqual(twoOfThree([13, second]), [[100], [101]], `${second} episodes in season 2`)
  assert.deepEqual(twoOfThree([13, 1], [1]), [[100]], 'Season 2 is listed but not shown yet')
  assert.deepEqual(aligned(alignedWith([13, 11], entry(1, 100, 11, 12), entry(3, 300, 13))), [[100], [101]])
  assert.deepEqual(aligned(alignedWith([25, 12], entry(1, 100, 25), entry(2, 200, 10, 14))), [[100], [200, 201]])
  assert.deepEqual(twoOfThree([13]), [[100, 101]], 'Season 1 is the last one Sonarr lists')
  const finished = series({ season: 1, episodes: 13 }).map(episode => ({ ...episode, finale: episode.episode === 13 }))
  assert.deepEqual(aligned(layoutSeasons({ item: title(finished), chain }).seasons), [[100]], 'Season 1 is finished')
})

test('entries the chain groups as parts of one season are separate seasons where TVDB counts them so', () => {
  const revengers = alignedWith([24, 13, 13], entry(1, 100, 24), entry(2, 200, 13, 13))
  assert.deepEqual(aligned(revengers), [[100], [200], [201]])
  assert.deepEqual(
    revengers.map(laid => laid.parts.map(part => part.label)),
    [[null], [null], [null]],
  )
  assert.deepEqual(aligned(alignedWith([24, 26], entry(1, 100, 24), entry(2, 200, 13, 13))), [[100], [200, 201]])
  assert.deepEqual(aligned(alignedWith([293], entry(1, 100, 293, null))), [[100]])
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

describe('a special without an absolute number that aired in the week before the season', () => {
  const day = (weeks: number) => new Date(Date.parse('2014-10-12') + weeks * 7 * 86_400_000).toISOString().slice(0, 10)
  const special = (number: number, aired = '2014-10-05'): SonarrEpisode => ({
    season: 0,
    episode: number,
    title: `Special ${number}`,
    air_date: aired,
  })
  interface Airing {
    episodes: number
    breaks?: number[]
    finale?: boolean
    specials?: SonarrEpisode[]
  }
  const weekly = ({ episodes, breaks = [], finale = false, specials = [special(1)] }: Airing) => [
    ...specials,
    ...range(1, episodes).map(episode => ({
      season: 1,
      episode,
      absolute: episode,
      air_date: day(episode - 1 + 13 * breaks.filter(last => last < episode).length),
      ...(finale && episode === episodes ? { finale } : {}),
    })),
  ]
  const laid = (airing: Airing, ...chain: ChainEntry[]) =>
    parts(season(layoutSeasons({ item: title(weekly(airing)), chain }).seasons, 1))

  test('is a leading episode of several parts when the season breaks where it puts them', () => {
    const halves = [
      ['Cour 1', 100, '1–12', ['S00E1']],
      ['Cour 2', 200, '13–25', []],
    ]
    const separate = [entry(1, 100, 13), entry(2, 200, 13)]
    assert.deepEqual(laid({ episodes: 25, breaks: [12] }, ...separate), halves)
    const later = [special(1), special(2, '2015-10-07')]
    assert.deepEqual(laid({ episodes: 25, breaks: [12], specials: later }, ...separate), halves)
    const thirds = laid({ episodes: 37, breaks: [12, 25] }, entry(1, 100, 13, 13, 12))
    assert.deepEqual(
      thirds.map(part => part[2]),
      ['1–12', '13–25', '26–37'],
    )
    const firstAlone = [[null, 100, '1–25', []]]
    for (const [reason, specials] of Object.entries({
      'more than a week before the season': [special(1, '2014-10-04')],
      'on the day the season began': [special(1, '2014-10-12')],
      'two specials for one missing episode': [special(1), special(2, '2014-10-09')],
    }))
      assert.deepEqual(laid({ episodes: 25, breaks: [12], specials }, ...separate), firstAlone, reason)
  })

  test('is a preview when the season breaks after the episodes AniList counts, or nowhere', () => {
    const plain = [
      ['Cour 1', 100, '1–12', []],
      ['Cour 2', 101, '13–24', []],
    ]
    for (const breaks of [[12], [], [11, 12], [6]])
      for (const finale of [false, true])
        assert.deepEqual(
          laid({ episodes: 24, breaks, finale }, entry(1, 100, 12, 13)),
          plain,
          `breaks after ${breaks.join(' and ') || 'nothing'}`,
        )
    const oneBreak = laid({ episodes: 36, breaks: [11] }, entry(1, 100, 12, 12, 13))
    assert.deepEqual(oneBreak[0], ['Cour 1', 100, '1–12', []], 'the second break is not where it puts it')
  })

  test('is judged by the finale of a season, not by one before a break in the middle of it', () => {
    const listed = [
      { seasonNumber: 1, episodeNumber: 11 },
      { seasonNumber: 1, episodeNumber: 12, finaleType: 'midseason' },
      { seasonNumber: 1, episodeNumber: 13, finaleType: 'season' },
    ]
    assert.deepEqual(
      seriesEpisodes(listed).map(episode => episode.finale ?? false),
      [false, false, true],
    )
  })

  test('is a leading episode of a single part once Sonarr lists the finale of the season', () => {
    const alone = (finale: boolean) => laid({ episodes: 12, finale }, entry(1, 100, 13))
    assert.deepEqual(alone(true), [[null, 100, '1–12', ['S00E1']]])
    assert.deepEqual(alone(false), [[null, 100, '1–12', []]])
  })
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
