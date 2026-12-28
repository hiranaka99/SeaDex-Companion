import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mapEpisodes, type EpisodeAnchor, type EpisodeMapInput } from '../server/episode-map.js'
import type { SonarrEpisode } from '../server/types.js'
import { episodeRangeLabel } from '../shared/releases.js'

function series(lengths: number[], specials = 0): SonarrEpisode[] {
  let absolute = 0
  return [
    ...Array.from({ length: specials }, (_, index) => ({
      season: 0,
      episode: index + 1,
      title: `Special ${index + 1}`,
    })),
    ...lengths.flatMap((length, index) =>
      Array.from({ length }, (_, episode) => ({ season: index + 1, episode: episode + 1, absolute: ++absolute })),
    ),
  ]
}

const pad = (number: number, width = 2) => String(number).padStart(width, '0')
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)
const tag = (episode: { season: number; episode: number } | null) =>
  episode ? `S${pad(episode.season)}E${pad(episode.episode)}` : null

function map(
  names: string[],
  episodes: SonarrEpisode[],
  anchor: EpisodeAnchor,
  given: Partial<Omit<EpisodeMapInput, 'files' | 'episodes' | 'anchor'>> = {},
  sizes: Record<string, number> = {},
) {
  const files = names.map(name => ({ name, length: sizes[name] ?? 100 }))
  const result = mapEpisodes({ files, episodes, anchor, ...given })
  return {
    placed: Object.fromEntries(result.files.map(file => [file.file.name, tag(file.episode)])),
    taken: result.taken.map(file => file.name),
    whole: result.whole,
    misfit: result.misfit,
    missing: result.missing,
    cuts: Object.fromEntries(result.alternateCuts.map(file => [file.file.name, tag(file.episode)])),
  }
}

const unlabelled = (numbers: number[], show = 'Show', width = 2) =>
  numbers.map(number => `[Group] ${show} - ${pad(number, width)} [1080p].mkv`)
const labelled = (season: number, numbers: number[], show = 'Show') =>
  numbers.map(number => `${show}.S${pad(season)}E${pad(number)}.1080p.mkv`)

test('an unlabelled number is the absolute episode, so a batch 01-24 gives a second season of 12 its files 13-24', () => {
  const names = unlabelled(range(1, 24))
  const result = map(names, series([12, 12]), { season: 2, episodes: range(1, 12) })
  assert.equal(result.placed['[Group] Show - 13 [1080p].mkv'], 'S02E01')
  assert.equal(result.placed['[Group] Show - 05 [1080p].mkv'], 'S01E05')
  assert.deepEqual(result.taken, names.slice(12))
})

test('a second season numbered from 1 lands on that season', () => {
  const names = unlabelled(range(1, 12), 'Show S2')
  const result = map(names, series([12, 12]), { season: 2, episodes: range(1, 12) })
  assert.equal(result.placed['[Group] Show S2 - 01 [1080p].mkv'], 'S02E01')
  assert.equal(result.placed['[Group] Show S2 - 12 [1080p].mkv'], 'S02E12')
  assert.deepEqual(result.taken, names)
})

test("a later part numbered from 1 and one continuing the season's numbering land on the same episodes", () => {
  const episodes = series([12, 24])
  const anchor = { season: 2, episodes: range(13, 24) }
  const fromOne = map(unlabelled(range(1, 12), 'Show Part 2'), episodes, anchor)
  const continuing = map(unlabelled(range(13, 24), 'Show S2'), episodes, anchor)
  assert.deepEqual(Object.values(fromOne.placed), Object.values(continuing.placed))
  assert.deepEqual(
    Object.values(fromOne.placed),
    range(13, 24).map(episode => `S02E${episode}`),
  )
  assert.equal(fromOne.taken.length, 12)
  assert.equal(continuing.taken.length, 12)
})

test('a whole-season batch gives each part only its own episodes, so two parts never take one file', () => {
  const names = unlabelled(range(1, 24))
  const episodes = series([24, 12])
  const first = map(names, episodes, { season: 1, episodes: range(1, 12) })
  const second = map(names, episodes, { season: 1, episodes: range(13, 24) })
  assert.deepEqual(first.taken, names.slice(0, 12))
  assert.deepEqual(second.taken, names.slice(12))
  assert.equal(second.placed['[Group] Show - 13 [1080p].mkv'], 'S01E13')
})

test('a split season takes its own stretch of a whole-series encode and of an encode of the entry', () => {
  const episodes = series([50, 50, 67])
  const anchor = { season: 3, episodes: range(1, 67), entryStart: 51 }
  const wholeSeries = unlabelled(range(1, 167), 'Show', 3)
  assert.deepEqual(map(wholeSeries, episodes, anchor).taken, wholeSeries.slice(100))
  const ofTheEntry = unlabelled(range(1, 117), 'Show 2nd Season', 3)
  const entry = map(ofTheEntry, episodes, anchor)
  assert.deepEqual(entry.taken, ofTheEntry.slice(50))
  assert.equal(entry.placed['[Group] Show 2nd Season - 001 [1080p].mkv'], 'S02E01')
})

test("numberings that tie resolve as Sonarr's, then the season's, then the part's", () => {
  const batch = unlabelled(range(1, 24))
  assert.deepEqual(map(batch, series([12, 12, 12]), { season: 2, episodes: range(1, 12) }).taken, batch.slice(12))
  const entry = unlabelled(range(1, 18))
  assert.deepEqual(
    map(entry, series([12, 12, 12]), { season: 2, episodes: range(1, 12), entryStart: 7 }).taken,
    entry.slice(6),
  )
})

test('extras, creditless openings and endings, fractional episodes and S00 labels are never regular episodes', () => {
  const extras = [
    'Show/Extras/[Group] Show - 03 [1080p].mkv',
    '[Group] Show - NCOP01 [1080p].mkv',
    '[Group] Show - NCED 02 [1080p].mkv',
    '[Group] Show - 12.5 [1080p].mkv',
    '[Group] Show - S00E01 [1080p].mkv',
  ]
  const episodes = unlabelled(range(1, 12))
  const result = map([...episodes, ...extras], series([12], 1), { season: 1, episodes: range(1, 12) })
  for (const name of extras) assert.equal(result.placed[name], null, name)
  assert.deepEqual(result.taken, episodes)
})

test('explicitly labelled episodes win over unlabelled numbers', () => {
  const episodes = labelled(1, range(1, 12))
  const numberedLikeEpisodes = ['Show.Menu.01.1080p.mkv', 'Show.Preview.02.1080p.mkv']
  const result = map([...episodes, ...numberedLikeEpisodes], series([12]), { season: 1, episodes: range(1, 12) })
  for (const name of numberedLikeEpisodes) assert.equal(result.placed[name], null, name)
  assert.deepEqual(result.taken, episodes)
})

test('a release with no file to place but a video file it cannot read is taken whole', () => {
  const names = ['[Group] Show [BD 1080p].mkv', '[Group] Show [BD 1080p].ass']
  const result = map(names, series([1]), { season: 1, episodes: [1] })
  assert.equal(result.whole, true)
  assert.deepEqual(result.taken, names)
})

test('a release is not taken whole when its files place on the entry, or when it holds no video file it cannot read', () => {
  const placeable = [...unlabelled(range(1, 12)), '[Group] Show - Recap [1080p].mkv']
  const placed = map(placeable, series([12]), { season: 1, episodes: range(1, 12) })
  assert.equal(placed.whole, false)
  assert.deepEqual(placed.taken, placeable.slice(0, 12))
  const extrasOnly = map(['[Group] Show - NCOP01 [1080p].mkv'], series([12]), { season: 1, episodes: range(1, 12) })
  assert.equal(extrasOnly.whole, false)
  assert.deepEqual(extrasOnly.taken, [])
})

test('a second season labelled as its own first season lands on the second season', () => {
  const names = labelled(1, range(1, 12))
  const result = map(names, series([12, 12]), { season: 2, episodes: range(1, 12) })
  assert.equal(result.placed['Show.S01E01.1080p.mkv'], 'S02E01')
  assert.deepEqual(result.taken, names)
})

test("labels past a season's end run on into the next season only when its SeaDex entry lists the release", () => {
  const names = labelled(1, range(1, 24))
  const episodes = series([12, 12])
  const second = { season: 2, episodes: range(1, 12) }
  const evidenced = map(names, episodes, second, { alsoListedFor: [{ season: 1 }] })
  assert.equal(evidenced.placed['Show.S01E13.1080p.mkv'], 'S02E01')
  assert.deepEqual(evidenced.taken, names.slice(12))
  assert.equal(evidenced.misfit, undefined)
  const first = map(names, episodes, { season: 1, episodes: range(1, 12) }, { alsoListedFor: [{ season: 2 }] })
  assert.deepEqual(first.taken, names.slice(0, 12))
  assert.equal(first.misfit, undefined)
  const alone = map(names, episodes, second)
  assert.equal(alone.placed['Show.S01E13.1080p.mkv'], null)
  assert.notEqual(alone.misfit, undefined)
  assert.notEqual(map(names, episodes, { season: 1, episodes: range(1, 12) }).misfit, undefined)
})

test("a batch's fit is judged on the season it is read for: labels past another season's end never exclude it", () => {
  const names = [...labelled(1, range(1, 12)), ...labelled(2, range(1, 16))]
  const episodes = series([12, 12])
  const first = map(names, episodes, { season: 1, episodes: range(1, 12) })
  assert.equal(first.misfit, undefined)
  assert.deepEqual(first.taken, names.slice(0, 12))
  assert.deepEqual(map(names, episodes, { season: 2, episodes: range(1, 12) }).misfit, {
    release_episodes: 16,
    series_episodes: 12,
  })
})

test('a release labelling 30 segments for a season of 13 does not fit, and says both counts and the episode order', () => {
  const result = map(
    labelled(1, range(1, 30)),
    series([13]),
    { season: 1, episodes: range(1, 13) },
    { episodeOrder: 'dvd' },
  )
  assert.deepEqual(result.misfit, { release_episodes: 30, series_episodes: 13, episode_order: 'dvd' })
  assert.deepEqual(map(labelled(1, range(1, 30)), series([13]), { season: 1, episodes: range(1, 13) }).misfit, {
    release_episodes: 30,
    series_episodes: 13,
  })
})

test('13 files for a season Sonarr numbers as 26 do not fit when AniList counts 13, as each combines two', () => {
  const anchor = { season: 1, episodes: range(1, 26) }
  const combined = map(unlabelled(range(1, 13)), series([26]), anchor, { anilistEpisodes: 13 })
  assert.deepEqual(combined.misfit, { release_episodes: 13, series_episodes: 26 })
  assert.equal(map(unlabelled(range(1, 13)), series([26]), anchor, { anilistEpisodes: 26 }).misfit, undefined)
  assert.equal(map(unlabelled(range(1, 24)), series([26]), anchor, { anilistEpisodes: 24 }).misfit, undefined)
})

test("a release short of the season that numbers its files past AniList's count combines no episodes", () => {
  const names = unlabelled(range(5, 51))
  const result = map(names, series([51]), { season: 1, episodes: range(1, 51) }, { anilistEpisodes: 47 })
  assert.equal(result.misfit, undefined)
  assert.deepEqual(result.taken, names)
  assert.deepEqual(result.missing, range(1, 4))
})

test('files that combine episodes do not fit either when they number on from the season before', () => {
  const second = { season: 2, episodes: range(1, 26) }
  const result = map(unlabelled(range(14, 26)), series([13, 26]), second, { anilistEpisodes: 13 })
  assert.deepEqual(result.misfit, { release_episodes: 13, series_episodes: 26 })
})

test("a part-sized upload labelled from past the part's start to past the season's end does not fit", () => {
  const secondHalf = { season: 2, episodes: range(11, 20) }
  const shifted = map(labelled(2, range(13, 22)), series([26, 20]), secondHalf, { anilistEpisodes: 10 })
  assert.deepEqual(shifted.misfit, { release_episodes: 22, series_episodes: 20 })
  const withRecap = labelled(2, [...range(11, 12), ...range(14, 21)])
  assert.equal(map(withRecap, series([26, 20]), secondHalf, { anilistEpisodes: 10 }).misfit, undefined)
})

test("numbers past a labelled season's end are absolute when they lie in that season", () => {
  const second = { season: 2, episodes: range(1, 13) }
  const names = labelled(2, range(14, 26))
  const result = map(names, series([13, 13]), second)
  assert.equal(result.placed['Show.S02E14.1080p.mkv'], 'S02E01')
  assert.deepEqual([result.taken, result.missing, result.misfit], [names, [], undefined])
  const continuous = [...labelled(1, range(1, 13)), ...names]
  assert.deepEqual(map(continuous, series([13, 13]), second).taken, names)
})

test('a release that labels two seasons as one gives each its own episodes when both list it', () => {
  const names = labelled(2, range(1, 26))
  const own = (season: number, listed: number[]) =>
    map(
      names,
      series([13, 13]),
      { season, episodes: range(1, 13) },
      { alsoListedFor: listed.map(other => ({ season: other })) },
    )
  assert.deepEqual(own(1, [2]).taken, names.slice(0, 13))
  assert.deepEqual(own(2, [1]).taken, names.slice(13))
  assert.deepEqual(own(2, []).misfit, { release_episodes: 26, series_episodes: 13 })
})

test('labels past a season longer than the one before it are refused, as some of its files name other episodes', () => {
  for (const length of [13, 24]) {
    const result = map(
      labelled(2, range(1, 12 + length)),
      series([12, length]),
      { season: 2, episodes: range(1, length) },
      { alsoListedFor: [{ season: 1 }] },
    )
    assert.equal(result.placed['Show.S02E13.1080p.mkv'], 'S02E13')
    assert.deepEqual(result.misfit, { release_episodes: 12 + length, series_episodes: length })
  }
  const shorter = labelled(2, range(1, 23))
  const second = { season: 2, episodes: range(1, 11) }
  assert.deepEqual(map(shorter, series([12, 11]), second, { alsoListedFor: [{ season: 1 }] }).taken, shorter.slice(12))
})

test('a season labelled twice as long as it is stays refused when an early file is absent', () => {
  const anchor = { season: 2, episodes: range(1, 12) }
  const names = labelled(
    2,
    range(1, 24).filter(number => number !== 3),
  )
  const refused = (files: string[], listed: number[]) => {
    const result = map(files, series([12, 12, 12]), anchor, {
      alsoListedFor: listed.map(season => ({ season })),
    })
    assert.deepEqual(result.misfit, { release_episodes: 24, series_episodes: 12 })
    assert.equal(result.placed['Show.S02E13.1080p.mkv'], null)
  }
  refused(names, [])
  refused([...labelled(1, range(1, 12)), ...names], [1])
})

test('labels that may only count a special, or that run on into a listed season, are not read as absolute', () => {
  const beside = labelled(2, range(5, 14))
  const fitting = map(beside, series([4, 12]), { season: 2, episodes: range(1, 12) })
  assert.deepEqual(fitting.taken, beside.slice(0, 8))
  assert.equal(fitting.placed['Show.S02E05.1080p.mkv'], 'S02E05')
  const third = labelled(2, range(13, 24))
  assert.deepEqual(map(third, series([12, 12, 12]), { season: 3, episodes: range(1, 12) }).taken, third)
  const listed = map(
    third,
    series([12, 12, 12]),
    { season: 2, episodes: range(1, 12) },
    { alsoListedFor: [{ season: 3 }] },
  )
  assert.deepEqual(listed.taken, [])
})

test("a refused release says how far its numbers run, never the season's own count", () => {
  const { misfit } = map(labelled(7, range(14, 20)), series([12, 7, 1, 1, 1, 1, 1]), {
    season: 2,
    episodes: range(1, 7),
  })
  assert.deepEqual(misfit, { release_episodes: 20, series_episodes: 7 })
})

test('an unlabelled batch longer than the series is never excluded for it', () => {
  const result = map(unlabelled(range(1, 30)), series([13]), { season: 1, episodes: range(1, 13) })
  assert.equal(result.misfit, undefined)
  assert.deepEqual(result.taken, unlabelled(range(1, 13)))
})

test("a multi-series release gives a season only its own series' files where numbers collide", () => {
  const first = unlabelled(range(1, 26), 'To LOVE-Ru')
  const motto = unlabelled(range(1, 12), 'Motto To LOVE-Ru')
  const darkness = unlabelled(range(1, 12), 'To LOVE-Ru Darkness')
  const names = [...first, ...motto, ...darkness]
  const episodes = series([26, 12, 12])
  const anchor = { season: 3, episodes: range(1, 12) }
  const own = map(names, episodes, anchor, { titles: ['To LOVE-Ru: Darkness', 'To Love Ru Darkness'] })
  assert.deepEqual(own.taken, darkness)
  assert.equal(own.placed['[Group] To LOVE-Ru Darkness - 03 [1080p].mkv'], 'S03E03')
  assert.equal(own.placed['[Group] Motto To LOVE-Ru - 03 [1080p].mkv'], null)
  const unnamed = map(names, episodes, anchor, { titles: ['Something Else'] })
  assert.deepEqual(unnamed.taken, [...first.slice(0, 12), ...motto, ...darkness])
})

function airedSeason(length: number, firstAired: string, specials: { title: string; air_date?: string }[]) {
  return [
    ...specials.map((special, index) => ({ season: 0, episode: index + 1, ...special })),
    ...range(1, length).map(episode => ({
      season: 1,
      episode,
      absolute: episode,
      ...(episode === 1 ? { air_date: firstAired } : {}),
    })),
  ]
}

test('a release labelled S01E00-S01E21 for a season of 21 takes episodes 1-21, the finale among them', () => {
  const names = labelled(1, range(0, 21))
  const result = map(names, airedSeason(21, '2019-10-05', []), { season: 1, episodes: range(1, 21) })
  assert.deepEqual(result.taken, names.slice(1))
  assert.equal(result.placed['Show.S01E00.1080p.mkv'], null)
  assert.equal(result.misfit, undefined)
})

test("the file an entry numbers 0 is placed on the leading special directly before the season, which the first part's anchor gives", () => {
  const leading = 'Show.S01E00.Holiness.Behind.the.Gym.1080p.mkv'
  const names = [leading, ...labelled(1, range(1, 21))]
  const episodes = airedSeason(21, '2018-04-10', [{ title: 'OVA' }, { title: 'Holiness Behind the Gym' }])
  const first = map(names, episodes, { season: 1, episodes: range(1, 11), leading: [{ season: 0, episode: 2 }] })
  assert.equal(first.placed[leading], 'S00E02')
  assert.deepEqual(first.taken, names.slice(0, 12))
  assert.deepEqual(map(names, episodes, { season: 1, episodes: range(12, 21) }).taken, names.slice(12))
})

test('a file labelled as the leading special is placed on it, and one labelled as another special is not', () => {
  const names = ['Show.S00E01.OVA.mkv', 'Show.S00E02.Holiness.Behind.the.Gym.mkv', ...labelled(1, range(1, 12))]
  const episodes = airedSeason(12, '2018-04-10', [{ title: 'OVA' }, { title: 'Holiness Behind the Gym' }])
  const result = map(names, episodes, { season: 1, episodes: range(1, 12), leading: [{ season: 0, episode: 2 }] })
  assert.equal(result.placed['Show.S00E01.OVA.mkv'], null)
  assert.equal(result.placed['Show.S00E02.Holiness.Behind.the.Gym.mkv'], 'S00E02')
  assert.deepEqual(result.taken, names.slice(1))
})

test("an entry's file numbered 0 neither fills nor misses an episode of the anchor", () => {
  const episodes = airedSeason(12, '2021-07-10', [{ title: 'Prologue' }])
  const anchor = { season: 1, episodes: range(1, 12), leading: [{ season: 0, episode: 1 }] }
  const whole = map(unlabelled(range(0, 12)), episodes, anchor)
  assert.equal(whole.placed['[Group] Show - 00 [1080p].mkv'], 'S00E01')
  assert.deepEqual(whole.missing, [])
  const short = map(unlabelled([0, ...range(2, 12)]), episodes, anchor)
  assert.equal(short.placed['[Group] Show - 00 [1080p].mkv'], 'S00E01')
  assert.deepEqual(short.missing, [1])
})

test('a file numbered 0 or labelled as a special is left out when the anchor gives no leading episodes', () => {
  const names = [...unlabelled(range(0, 12))]
  const episodes = airedSeason(12, '2021-07-10', [{ title: 'Prologue', air_date: '2021-07-03' }])
  const anchor = { season: 1, episodes: range(1, 12) }
  const numbered = map(names, episodes, anchor)
  assert.equal(numbered.placed['[Group] Show - 00 [1080p].mkv'], null)
  assert.deepEqual(numbered.taken, names.slice(1))
  const special = map(['Show.S00E01.Prologue.mkv', ...labelled(1, range(1, 12))], episodes, anchor)
  assert.equal(special.placed['Show.S00E01.Prologue.mkv'], null)
  assert.deepEqual(special.taken, labelled(1, range(1, 12)))
})

test("a number 0 ahead of another season's numbering is no leading episode of the entry", () => {
  const names = unlabelled(range(0, 24))
  const episodes = [{ season: 0, episode: 1, title: 'Prologue' }, ...series([12, 12])]
  const result = map(names, episodes, { season: 2, episodes: range(1, 12), leading: [{ season: 0, episode: 1 }] })
  assert.equal(result.placed['[Group] Show - 00 [1080p].mkv'], null)
  assert.deepEqual(result.taken, names.slice(13))
})

test('a split season takes the episodes a whole-series encode has of it, and says which it lacks', () => {
  const names = unlabelled(range(1, 167), 'Show', 3)
  const result = mapEpisodes({
    files: names.map(name => ({ name, length: 100 })),
    episodes: series([152, 18]),
    anchor: { season: 2, episodes: range(1, 18), entryStart: 1 },
  })
  assert.deepEqual(
    result.taken.map(file => file.name),
    names.slice(152),
  )
  assert.deepEqual(result.missing, [16, 17, 18])
  assert.deepEqual(map(unlabelled(range(1, 12)), series([12]), { season: 1, episodes: range(1, 12) }).missing, [])
})

test("labels that run past their season's end into the anchor's alone need no other season's listing", () => {
  const names = labelled(2, range(13, 24))
  const result = map(names, series([12, 12, 12]), { season: 3, episodes: range(1, 12) })
  assert.equal(result.placed['Show.S02E13.1080p.mkv'], 'S03E01')
  assert.deepEqual(result.taken, names)
  assert.equal(result.misfit, undefined)
})

test('a few labelled extras do not hide a batch numbered without labels: the most common way of numbering wins', () => {
  const episodes = unlabelled(range(1, 12))
  const extras = ['[Group] Show - Episode 05 Storyboard [1080p].mkv', '[Group] Show - Ep09 Audition Tape [1080p].mkv']
  const result = map([...episodes, ...extras], series([12]), { season: 1, episodes: range(1, 12) })
  for (const name of extras) assert.equal(result.placed[name], null, name)
  assert.deepEqual(result.taken, episodes)
  assert.deepEqual(result.missing, [])
  const scene = labelled(1, range(1, 12))
  const stray = map([...scene, 'Show.Storyboard.03.1080p.mkv'], series([12]), { season: 1, episodes: range(1, 12) })
  assert.equal(stray.placed['Show.Storyboard.03.1080p.mkv'], null)
  assert.deepEqual(stray.taken, scene)
})

test("a batch that tags each season with the group's own season number gives each season its files", () => {
  const tagged = (season: number, numbers: number[]) =>
    numbers.map(number => `[Group] Show S${season} - ${pad(number)} [BD 1080p].mkv`)
  const first = tagged(1, range(1, 12))
  const second = tagged(2, range(1, 12))
  const episodes = series([12, 12])
  assert.deepEqual(map([...first, ...second], episodes, { season: 1, episodes: range(1, 12) }).taken, first)
  assert.deepEqual(map([...first, ...second], episodes, { season: 2, episodes: range(1, 12) }).taken, second)
  const untagged = unlabelled(range(1, 12))
  assert.deepEqual(map([...untagged, ...second], episodes, { season: 1, episodes: range(1, 12) }).taken, untagged)
  assert.deepEqual(map([...untagged, ...second], episodes, { season: 2, episodes: range(1, 12) }).taken, second)
  const countedOn = tagged(2, range(13, 24))
  const result = map(countedOn, episodes, { season: 2, episodes: range(1, 12) })
  assert.equal(result.placed[countedOn[0]], 'S02E01')
  assert.deepEqual(result.taken, countedOn)
  assert.equal(result.misfit, undefined)
})

test("a season's sequel number is read as a numeral or a word of a series name", () => {
  const plain = unlabelled(range(1, 12), 'Show')
  const episodes = series([12, 12, 12])
  const third = { season: 3, episodes: range(1, 12) }
  for (const [second, own] of [
    ['Show II', 'Show III'],
    ['Show Two', 'Show Three'],
  ]) {
    const names = [...plain, ...unlabelled(range(1, 12), second), ...unlabelled(range(1, 12), own)]
    assert.deepEqual(map(names, episodes, third, { titles: ['Show. 3'] }).taken, unlabelled(range(1, 12), own))
  }
  const names = [...plain, ...unlabelled(range(1, 12), 'Show V')]
  assert.deepEqual(map(names, episodes, third, { titles: ['Show'] }).taken, plain, 'a single letter is a word')
})

test('"Second Season" is the second season of a batch that writes its season numbers in words', () => {
  const second = unlabelled(range(1, 12), 'Haikyuu!! Second Season')
  const third = unlabelled(range(1, 10), 'Haikyuu!! Third Season')
  const taken = (season: number, count: number, title: string) =>
    map([...second, ...third], series([25, 12, 10]), { season, episodes: range(1, count) }, { titles: [title] }).taken
  assert.deepEqual(taken(2, 12, 'Haikyuu!! 2nd Season'), second)
  assert.deepEqual(taken(3, 10, 'Haikyuu!! Season 3'), third)
})

test('a sequel number is read the same where a subtitle follows it in the title', () => {
  const fourth = { season: 4, episodes: range(1, 12) }
  for (const number of ['IV', 'Four']) {
    const own = unlabelled(range(1, 12), `Show ${number}`)
    const names = [...own, ...unlabelled(range(1, 2), `Show ${number} OVA`)]
    const { taken } = map(names, series([12, 12, 12, 12]), fourth, { titles: [`Show ${number}: Subtitle`] })
    assert.deepEqual(taken, own, number)
  }
})

test('a season never takes the series named as another season that lists the release', () => {
  const first = unlabelled(range(1, 12), 'Saekano')
  const flat = unlabelled(range(1, 12), 'Saekano Flat')
  const second = { season: 2, episodes: range(1, 12) }
  const given = { titles: ['Saekano ♭'], alsoListedFor: [{ season: 1, titles: ['Saekano'] }] }
  const result = map([...first, ...flat], series([12, 12]), second, given)
  assert.deepEqual(result.taken, flat)
  const short = map([...first, ...flat.slice(1)], series([12, 12]), second, given)
  assert.deepEqual(short.taken, flat.slice(1), 'not even where its own series lacks an episode')
})

test('a season keeps its files where one plain name covers every season beside a small extra series', () => {
  const second = { season: 2, episodes: range(1, 12) }
  const given = { titles: ['Show 2nd Season'], alsoListedFor: [{ season: 1, titles: ['Show'] }] }
  const taken = (names: string[]) => map(names, series([12, 12]), second, given).taken
  const extras = (show: string, count: number) => unlabelled(range(1, count), show)
  const batch = unlabelled(range(1, 24))
  assert.deepEqual(taken([...batch, ...extras('Show OVA', 2)]), batch.slice(12))
  assert.deepEqual(taken([...batch, ...extras('Show OVA', 12)]), batch.slice(12))
  const drama = 'Show.Picture.Drama.S02E01.1080p.mkv'
  const own = labelled(2, range(1, 12))
  assert.deepEqual(taken([...labelled(1, range(1, 12)), ...own, drama]), own)
  const tagged = unlabelled(range(1, 12), 'Show S2')
  assert.deepEqual(taken([...batch.slice(0, 12), ...tagged, ...extras('Show Specials', 3)]), tagged)
  const oneRun = labelled(1, range(1, 24))
  for (const count of [1, 2, 12]) {
    const names = [...oneRun, ...labelled(1, range(1, count), 'Show.OVA')]
    const result = map(names, series([12, 12]), second, given)
    assert.deepEqual(result.taken, oneRun.slice(12), `beside ${count} OVAs`)
    assert.equal(result.misfit, undefined)
  }
})

test("a season keeps the files under the group's own label for it beside a small extra series", () => {
  const third = { season: 3, episodes: range(1, 12) }
  const given = { titles: ['Show 3rd Season'], alsoListedFor: [{ season: 1, titles: ['Show'] }] }
  const own = labelled(2, range(1, 12))
  const names = [...labelled(1, range(1, 12)), ...own]
  assert.deepEqual(map(names, series([12, 12, 12]), third, given).taken, own)
  const withDrama = [...names, ...labelled(2, [1], 'Show.Picture.Drama')]
  assert.deepEqual(map(withDrama, series([12, 12, 12]), third, given).taken, own)
})

test("a group's labels one below Sonarr's give the later season the later label", () => {
  const first = labelled(1, range(1, 12))
  for (const count of [12, 13, 24]) {
    const own = labelled(2, range(1, count))
    const third = { season: 3, episodes: range(1, count) }
    assert.deepEqual(
      map([...first, ...own], series([12, 12, count]), third, { alsoListedFor: [{ season: 2 }] }).taken,
      own,
    )
  }
})

test('a few extras under a label of their own are not the later season of a batch labelled as one run', () => {
  const third = { season: 3, episodes: range(1, 12) }
  const given = { titles: ['Show 3rd Season'], alsoListedFor: [{ season: 2, titles: ['Show 2nd Season'] }] }
  const batch = labelled(2, range(1, 24))
  assert.deepEqual(map(batch, series([12, 12, 12]), third, given).taken, batch.slice(12))
  const withOvas = map([...batch, ...labelled(1, [1, 2], 'Show.OVA')], series([12, 12, 12]), third, given)
  assert.ok(withOvas.misfit)
})

test("a season keeps its own leading episode beside an extra series' special", () => {
  const second = { season: 2, episodes: range(1, 12), leading: [{ season: 0, episode: 1 }] }
  const given = { titles: ['Show 2nd Season'], alsoListedFor: [{ season: 1, titles: ['Show'] }] }
  const taken = (names: string[], anchor: EpisodeAnchor = second) =>
    map([...labelled(1, range(1, 12)), ...names], series([12, 12], 1), anchor, given).taken
  const numberedZero = labelled(2, range(0, 12))
  assert.deepEqual(taken([...numberedZero, ...labelled(0, [1], 'Show.Picture.Drama')]), numberedZero)
  const special = [...labelled(0, [1]), ...labelled(2, range(1, 12))]
  assert.deepEqual(taken([...special, ...labelled(0, [1], 'Show.OVA')]), special)
  const alone = { ...second, episodes: [] }
  assert.deepEqual(taken([...special, ...labelled(0, [1], 'Show.OVA')], alone), labelled(0, [1]))
})

test('series told apart only by punctuation, or by a word such as OVA, each keep their own files', () => {
  const first = unlabelled(range(1, 12), 'New Game!')
  const second = unlabelled(range(1, 12), 'New Game!!')
  const episodes = series([12, 12])
  const both = [...first, ...second]
  assert.deepEqual(map(both, episodes, { season: 1, episodes: range(1, 12) }, { titles: ['NEW GAME!'] }).taken, first)
  assert.deepEqual(map(both, episodes, { season: 2, episodes: range(1, 12) }, { titles: ['NEW GAME!!'] }).taken, second)
  const season = unlabelled(range(1, 12), 'Ichigo Mashimaro')
  const ova = unlabelled(range(1, 3), 'Ichigo Mashimaro OVA')
  const encore = unlabelled(range(1, 2), 'Ichigo Mashimaro Encore')
  const unnamed = map(
    [...ova, ...season, ...encore],
    series([12]),
    { season: 1, episodes: range(1, 12) },
    {
      titles: ['Strawberry Marshmallow', 'Ichigo Mashimaro'],
    },
  )
  assert.deepEqual(unnamed.taken, season)
})

test('an episode takes one file: the latest version of it, and its plain cut before a variant', () => {
  const episodes = unlabelled(range(1, 12))
  const extended = '[Group] Show - 12 (Extended) [1080p].mkv'
  const revised = '[Group] Show - 07v2 [1080p].mkv'
  const result = map([extended, ...episodes, revised], series([12]), { season: 1, episodes: range(1, 12) })
  assert.equal(result.placed[extended], null)
  assert.equal(result.placed[episodes[6]], null)
  assert.equal(result.placed[revised], 'S01E07')
  assert.deepEqual(result.taken, [...episodes.slice(0, 6), ...episodes.slice(7), revised])
  assert.deepEqual(result.missing, [])
})

test('an episode takes its latest version however the names write the version', () => {
  const episodes = series([3])
  const anchor = { season: 1, episodes: range(1, 3) }
  for (const [first, revised] of [
    ['02 [1080p]', '02 [1080p] [v2]'],
    ['02 [1080p]', '02 (v2) [1080p]'],
    ['02 Extended [1080p]', '02 Extended [1080p] [v2]'],
    ['02 (S01E02) [1080p]', '02v2 (S01E02) [1080p]'],
    ['036 (S01E02) [1080p]', '036v2 (S01E02) [1080p]'],
    ['02 (S01E02) [1080p]', '02 [v2] (S01E02) [1080p]'],
  ]) {
    const named = (number: string) => first.replace(/0\d(?=\)| )/g, number)
    const names = [named('01'), first, revised, named('03')].map(name => `[Group] Show - ${name}.mkv`)
    const { taken } = map(names, episodes, anchor, { titles: ['Show'] })
    assert.deepEqual(taken, [names[0], names[2], names[3]], revised)
  }
})

test('a revised variant does not replace the plain cut of its episode', () => {
  const plain = '[Group] Show - 02 [1080p].mkv'
  const extended = '[Group] Show - 02 (Extended) [1080p] [v2].mkv'
  const result = map([plain, extended], series([3]), { season: 1, episodes: range(1, 3) })
  assert.deepEqual(result.taken, [plain])
  assert.deepEqual(result.cuts, { [extended]: 'S01E02' })
})

test('a plain cut held in two versions is still taken before an extended cut or other content', () => {
  const revised = '[Group] Show - 02 [1080p][Dual Audio][v2].mkv'
  for (const other of ['[Group] Show - 02 (Extended) [1080p].mkv', '[Group] Show - 02 SP [1080p].mkv']) {
    const names = ['[Group] Show - 02 [1080p].mkv', other, revised]
    const result = map(names, series([3]), { season: 1, episodes: range(1, 3) })
    assert.deepEqual(result.taken, [revised], other)
  }
})

test('a bracketed version does not let other content of an episode number replace the episode', () => {
  const plain = '[Group] Show - 02 [1080p].mkv'
  const storyboard = '[Group] Show - 02 Storyboard Version [1080p] [v2].mkv'
  const result = map([plain, storyboard], series([3]), { season: 1, episodes: range(1, 3) })
  assert.deepEqual(result.taken, [plain])
  assert.deepEqual(result.cuts, {})
})

test('an episode takes its plain cut where the file names start with the number', () => {
  for (const [plain, cut] of [
    ['02.mkv', '02 - Extended.mkv'],
    ['02 [1080p].mkv', "02 - Director's Cut [1080p].mkv"],
    ['[Group] 02 [BD].mkv', '[Group] 02 - Extended Cut [BD].mkv'],
    ['[Group][02][BD].mkv', '[Group] 02 - Extended Cut [BD].mkv'],
  ]) {
    const names = [plain.replace('02', '01'), cut, plain, plain.replace('02', '03')]
    const result = map(names, series([3]), { season: 1, episodes: range(1, 3) })
    assert.deepEqual(result.taken, [names[0], plain, names[3]], cut)
    assert.deepEqual(result.cuts, { [cut]: 'S01E02' })
  }
})

test("an episode takes the file that sets its number apart, not one whose number belongs to another season's title", () => {
  const first = [
    '01 - My Classmates Are All Girls',
    '02 - Class Representative Cup!',
    '03 - The Transfer Student is the Second Childhood Friend',
  ].map(name => `[KH] Infinite Stratos - ${name}.mkv`)
  const others = [
    '[KH] Infinite Stratos - OVA - A Sextet Yearns to Be in Love.mkv',
    '[KH] Infinite Stratos 2 - OVA - World Purge Hen.mkv',
    '[KH] Infinite Stratos 2 - Drama.mkv',
  ]
  const { taken } = map(
    [...others, ...first],
    series([3]),
    { season: 1, episodes: range(1, 3) },
    { titles: ['Infinite Stratos', 'IS: Infinite Stratos'] },
  )
  assert.deepEqual(taken, first)
})

const cutsOf = (...names: string[]) =>
  map([...unlabelled(range(1, 12)), ...names], series([13]), { season: 1, episodes: range(1, 13) }).cuts

test('the latest version of each other cut of an episode is an alternate cut', () => {
  const plain = '[Group] Show - 13v2 [1080p].mkv'
  const cut = "[Group] Show - 13 Director's Cut [1080p].mkv"
  assert.deepEqual(cutsOf(plain, cut), { [cut]: 'S01E13' }, 'A revised plain cut does not supersede it')

  const extended = '[Group] Show - 13 (Extended) [1080p].mkv'
  const revised = '[Group] Show - 13 (Extended) v2 [1080p].mkv'
  assert.deepEqual(cutsOf('[Group] Show - 13 [1080p].mkv', extended, revised), { [revised]: 'S01E13' })

  const [first, second, third] = ['Broadcast', 'Deculture', 'Yack Deculture'].map(
    edition => `[Group] Show - 13 (${edition} Edition) [1080p].mkv`,
  )
  assert.deepEqual(cutsOf(first, second, third), { [second]: 'S01E13', [third]: 'S01E13' })
})

const FIRST_THREE = { season: 1, episodes: range(1, 3) }

test('both files of an episode split in "Part 1" and "Part 2" after its number are taken', () => {
  for (const [first, second] of [
    ['[Group] Show 02 Part 1 [DVD].mkv', '[Group] Show 02 Part 2 [DVD 10bit].mkv'],
    ['[Group] Show - 02 (Part 1) [DVD].mkv', '[Group] Show - 02 (Part 2) [DVD].mkv'],
    ['Show.S01E02.Part.1.DVD.mkv', 'Show.S01E02.Part.2.DVD.mkv'],
  ]) {
    const names = [first.replace(/ ?\(?.Part.1\)?/, '').replace('02', '01'), first, second]
    const result = map(names, series([2]), { season: 1, episodes: [1, 2] })
    assert.deepEqual([result.taken, result.missing, result.cuts], [names, [], {}], first)
  }
})

test('a split episode takes the latest version of each file, and none where the release also holds it whole', () => {
  const [first, second, revised] = ['02 Part 1', '02 Part 2', '02 Part 2 v2'].map(
    name => `[Group] Show ${name} [DVD].mkv`,
  )
  assert.deepEqual(map([first, second, revised], series([3]), FIRST_THREE).taken, [first, revised])
  const lettered = ['01', '02a', '02b', '02bv2', '03'].map(number => `[Group] Show ${number} [DVD].mkv`)
  const [one, a, b, bRevised, three] = lettered
  const halves = map(lettered, series([3]), FIRST_THREE, {}, { [a]: 50, [b]: 50, [bRevised]: 52 })
  assert.deepEqual(halves.taken, [one, a, bRevised, three])
  const cuts = map(lettered, series([3]), FIRST_THREE, {}, { [bRevised]: 103, [a]: 102 })
  assert.deepEqual([cuts.taken, cuts.cuts], [[one, bRevised, three], { [a]: 'S01E02' }])
  const whole = '[Group] Show 02 [DVD].mkv'
  const result = map([first, second, whole], series([3]), FIRST_THREE)
  assert.deepEqual([result.taken, result.cuts], [[whole], {}])
})

test('a whole episode is taken before its lettered or numbered pieces, however long its name', () => {
  const whole = range(1, 3).map(number => `[Group] Show - 0${number} - A Long Episode Title [BD 1080p].mkv`)
  for (const pieces of [['02b - Picnic'], ['02bv2'], ['02a', '02b'], ['02 Part 1', '02 Part 2']]) {
    const extras = pieces.map(piece => `[Group] Show - ${piece} [BD].mkv`)
    const sizes = Object.fromEntries(extras.map(name => [name, 50]))
    const result = map([...extras, ...whole], series([3]), FIRST_THREE, {}, sizes)
    assert.deepEqual([result.taken, result.cuts], [whole, {}], pieces[0])
  }
  const cuts = ['03a', '03b'].map(piece => `[Group] Show - ${piece} [BD].mkv`)
  const extra = '[Group] Show - 02b - Picnic [BD].mkv'
  const besideCuts = map([whole[0], whole[1], extra, ...cuts], series([3]), FIRST_THREE, {}, { [extra]: 20 })
  assert.deepEqual(besideCuts.taken, [whole[0], whole[1], cuts[1]])
  const extended = whole[1].replace(' [BD', ' (Extended) [BD')
  assert.deepEqual(map([extra, extended], series([3]), FIRST_THREE).taken, [extended])
})

test('"Part 1" in an episode title splits nothing', () => {
  const titled = ['Part 1', 'Part 2'].map(part => `[Group] Show - 02 - ${part} [1080p].mkv`)
  assert.deepEqual(map(titled, series([3]), FIRST_THREE).taken, [titled[0]])
  const numbered = range(1, 3).map(number => `Show.S01E0${number}.Part.${number}.1080p.mkv`)
  assert.deepEqual(map(numbered, series([3]), FIRST_THREE).taken, numbered)
})

test('files lettered 02a and 02b are the halves of an episode, and both are taken', () => {
  const names = ['01', '02a', '02b', '03'].map(number => `[Group] Show ${number} - Title [1080p].mkv`)
  const halves = { [names[1]]: 50, [names[2]]: 51 }
  const result = map(names, series([3]), FIRST_THREE, {}, halves)
  assert.deepEqual([result.taken, result.missing, result.cuts], [names, [], {}])
  const uneven = map(names, series([3]), FIRST_THREE, {}, { [names[1]]: 90, [names[2]]: 120 })
  assert.deepEqual(uneven.taken, names, 'a double-length episode in two files of different length')
  const labelled = ['S01E01', 'S01E02a', 'S01E02b', 'S01E03'].map(label => `Show.${label}.1080p.mkv`)
  assert.deepEqual(
    map(labelled, series([3]), FIRST_THREE, {}, { [labelled[1]]: 50, [labelled[2]]: 51 }).taken,
    labelled,
  )
})

test('files lettered 02a and 02b that are each a whole episode are two cuts of it, and the later letter is taken', () => {
  const names = ['01', '02a', '02b', '03'].map(number => `[Group] Show ${number} - Title [1080p].mkv`)
  const result = map(names, series([3]), FIRST_THREE, {}, { [names[1]]: 101, [names[2]]: 100 })
  assert.deepEqual(result.taken, [names[0], names[2], names[3]])
  assert.deepEqual([result.missing, result.cuts], [[], { [names[1]]: 'S01E02' }])
})

test('a release that letters two cuts of one episode and the halves of another takes every file', () => {
  const names = ['01', '02a', '02b', '03a', '03b'].map(number => `[Group] Show ${number} [1080p].mkv`)
  const result = map(names, series([3]), FIRST_THREE, {}, { [names[3]]: 50, [names[4]]: 50 })
  assert.deepEqual([result.taken, result.missing, result.cuts], [names, [], {}])
})

test('an episode 10 whose halves read like a bit depth counts as missing, not as its first half', () => {
  const names = ['09', '10a', '10b', '11a', '11b'].map(number => `Show.${number}.1080p.BluRay.x264-GRP.mkv`)
  const sizes = Object.fromEntries(names.slice(1).map(name => [name, 50]))
  const result = map(names, series([12]), { season: 1, episodes: range(9, 11) }, {}, sizes)
  assert.deepEqual([result.taken, result.missing], [[names[0], names[3], names[4]], [10]])
})

test('a bit depth written 10b is no episode', () => {
  for (const depth of ['BD 10b', '10b', 'Hi10P 10b', 'BDRemux 10b', 'FLAC 24b', 'FLAC 2.0 24b']) {
    const names = range(1, 12).map(number => `[Group] Show ${pad(number)} ${depth} [ABCD].mkv`)
    const { taken, missing } = map(names, series([12]), { season: 1, episodes: range(1, 12) })
    assert.deepEqual([taken, missing], [names, []], depth)
  }
  const names = range(9, 11).map(number => `[Group]_Show_${pad(number)}_DVDrip_x264_10b_AAC.mkv`)
  const result = map(names, series([12]), { season: 1, episodes: range(1, 12) })
  assert.deepEqual(Object.values(result.placed), ['S01E09', 'S01E10', 'S01E11'])
  for (const name of ['x264 10b', '10b HEVC', 'BD 10b', 'FLAC 2.0 24b'].map(tag => `[Group] Movie ${tag} [ABCD].mkv`))
    assert.deepEqual(map([name], series([12]), { season: 1, episodes: range(1, 12) }).whole, true, name)
})

test('a superseded version or other content of an episode number is no alternate cut', () => {
  const plain = '[Group] Show - 12 [1080p].mkv'
  assert.deepEqual(cutsOf('[Group] Show - 12v2 [1080p].mkv'), {})
  for (const other of ['12_5', '12 WEB Preview', '12 Storyboard Version', '12 - Another Episode'])
    assert.deepEqual(cutsOf(plain.replace('12', other)), {}, other)
})

test('a file of two episodes is placed on the first and fills both', () => {
  const single = labelled(1, [...range(1, 13), ...range(16, 24)])
  const double = 'Show.S01E14-E15.1080p.mkv'
  const result = map([...single, double], series([24]), { season: 1, episodes: range(1, 24) })
  assert.equal(result.placed[double], 'S01E14')
  assert.deepEqual(result.missing, [])
  assert.equal(result.taken.length, 23)
  const pairs = range(1, 6).map(pair => `[Group] Show - ${pad(pair * 2 - 1, 3)}&${pad(pair * 2, 3)} [BD].mkv`)
  const paired = map(pairs, series([12]), { season: 1, episodes: range(1, 12) })
  assert.deepEqual(paired.taken, pairs)
  assert.deepEqual(paired.missing, [])
  assert.equal(paired.whole, false)
})

test("a label past a season's end never takes an episode the release labels outright", () => {
  const first = labelled(1, range(1, 15))
  const second = labelled(2, range(1, 9))
  const result = map(
    [...first, ...second],
    series([12, 9]),
    { season: 2, episodes: range(1, 9) },
    { alsoListedFor: [{ season: 1 }] },
  )
  assert.deepEqual(result.taken, second)
  for (const name of first.slice(12)) assert.equal(result.placed[name], null, name)
})

test("a release that numbers a special as TVDB does keeps Sonarr's absolute numbers, and its files of other seasons say nothing against them", () => {
  const episodes: SonarrEpisode[] = [
    { season: 0, episode: 1, absolute: 7, title: 'Wolf and the Tail of Happiness' },
    ...range(1, 12).map(episode => ({ season: 1, episode, absolute: episode < 7 ? episode : episode + 1 })),
    ...range(1, 12).map(episode => ({ season: 2, episode, absolute: 13 + episode })),
  ]
  const names = unlabelled(range(1, 13))
  const result = map(names, episodes, { season: 1, episodes: range(1, 12) })
  assert.equal(result.placed[names[6]], null)
  assert.equal(result.placed[names[7]], 'S01E07')
  assert.equal(result.placed[names[12]], 'S01E12')
  assert.deepEqual(result.missing, [])
})

test("of two readings that fill the season, the one that puts a part's own upload on its episodes counts", () => {
  const episodes: SonarrEpisode[] = [
    { season: 0, episode: 1, absolute: 8, title: 'Petersburg Great Strategy' },
    ...range(1, 12).map(episode => ({ season: 1, episode, absolute: episode < 8 ? episode : episode + 1 })),
  ]
  const names = unlabelled(range(1, 13))
  const season = { season: 1, episodes: range(1, 12) }
  const uploads = (held: string[]) => ({ uploads: [{ files: new Set(held), episodes: range(1, 12) }] })
  assert.deepEqual(map(names, episodes, season).taken, [...names.slice(0, 7), ...names.slice(8)])
  const counted = map(names, episodes, season, uploads(names.slice(0, 12)))
  assert.deepEqual(counted.taken, names.slice(0, 12))
  assert.equal(counted.placed[names[7]], 'S01E08')
  const asTvdb = [...names.slice(0, 7), ...names.slice(8)]
  assert.deepEqual(map(names, episodes, season, uploads(asTvdb)).taken, asTvdb)
})

test('a release with a file more than the season cuts a double episode only where the titles and sizes say so', () => {
  const titled = (parts: (number | undefined)[]): SonarrEpisode[] =>
    parts.map((count, index) => ({
      season: 1,
      episode: index + 1,
      absolute: index + 1,
      ...(count ? { title_parts: count } : {}),
    }))
  const names = unlabelled(range(1, 6))
  const season = { season: 1, episodes: range(1, 5) }
  const placed = (parts: (number | undefined)[], files = names, sizes = {}, given = {}) =>
    Object.values(map(files, titled(parts), season, given, sizes).placed)
  const cut = ['S01E01', 'S01E01', 'S01E02', 'S01E03', 'S01E04', 'S01E05']
  const inOrder = ['S01E01', 'S01E02', 'S01E03', 'S01E04', 'S01E05', null]
  assert.deepEqual(placed([2, 1, 1, 1, 1]), cut)
  assert.deepEqual(placed([1, 1, 2, 1, 1]), ['S01E01', 'S01E02', 'S01E03', 'S01E03', 'S01E04', 'S01E05'])
  assert.deepEqual(placed([2, 1, 1, 1, 1], labelled(7, range(1, 6))), cut)

  assert.deepEqual(placed([1, 1, 1, 1, 1]), inOrder, 'no episode is titled as several parts')
  assert.deepEqual(placed([2, undefined, 1, 1, 1]), inOrder, 'the titles do not count every episode in parts')
  assert.deepEqual(placed([2, 2, 1, 1, 1]), inOrder, 'the titles count more parts than the release has files')
  assert.deepEqual(
    placed([2, 1, 1, 1, 1], names, { [names[0]]: 200 }),
    inOrder,
    'the first file is as long as two episodes, so the last one is an extra',
  )
  assert.deepEqual(
    placed([2, 1, 1, 1, 1], names, { [names[1]]: 60 }),
    inOrder,
    'the second file is short of an episode',
  )
  assert.deepEqual(placed([2, 1, 1, 1, 1], names, { [names[1]]: 0 }), inOrder, 'a size is unknown')
  const uploads = [{ files: new Set(names.slice(0, 5)), episodes: range(1, 5) }]
  assert.deepEqual(placed([2, 1, 1, 1, 1], names, {}, { uploads }), inOrder, 'another upload holds the season in five')
  assert.deepEqual(
    placed([2, 1, 1, 1, 1], names.slice(0, 5)),
    inOrder.slice(0, 5),
    'the release has a file per episode',
  )
  assert.deepEqual(
    placed([2, 1, 1, 1, 1, 1, 1]),
    [...inOrder.slice(0, 5), 'S01E06'],
    'the season goes on past the part, so the sixth file can be of the next one',
  )
  const gap = unlabelled([1, 2, 3, 4, 6, 7])
  assert.deepEqual(
    placed([2, 1, 1, 1, 1], gap),
    ['S01E01', 'S01E02', 'S01E03', 'S01E04', null, null],
    'a number is missing',
  )
  const fromZero = unlabelled(range(0, 5))
  assert.deepEqual(placed([2, 1, 1, 1, 1], fromZero), [null, ...inOrder.slice(0, 5)], 'the extra file is a prologue')
})

test('a file joining two numbers is one episode only where the files then add up to the season', () => {
  const named = (labels: string[]) => labels.map(label => `[Group] Show - ${label} [1080p].mkv`)
  const names = named(['01', '02', '03+04', '05', '06'])
  const five = { season: 1, episodes: range(1, 5) }
  type Given = Parameters<typeof map>[3]
  const read = (files: string[], lengths = [5], anchor: EpisodeAnchor = five, given: Given = {}, sizes = {}) =>
    Object.values(map(files, series(lengths), anchor, given, sizes).placed)
  const joined = ['S01E01', 'S01E02', 'S01E03', 'S01E04', 'S01E05']
  const both = ['S01E01', 'S01E02', 'S01E03', 'S01E05', null]
  assert.deepEqual(read(names), joined)
  assert.deepEqual(map(names, series([5]), five).missing, [])
  assert.deepEqual(read(['01', '02', '03-E04', '05', '06'].map(label => `Show.S01E${label}.1080p.mkv`)), joined)

  assert.deepEqual(
    read(names, [6], { season: 1, episodes: range(1, 6) }),
    ['S01E01', 'S01E02', 'S01E03', 'S01E05', 'S01E06'],
    'the season has both episodes',
  )
  assert.deepEqual(read(names.slice(0, 4)), both.slice(0, 4), 'the files are one short of the season')
  assert.deepEqual(read(named(['01', '02', '03+04', '05', '07'])), both, 'a number is missing')
  assert.deepEqual(read(names, [5], five, {}, { [names[2]]: 200 }), both, 'the file is as long as two episodes')
  assert.deepEqual(read(names, [5], five, {}, { [names[2]]: 0 }), both, 'its size is unknown')
  assert.deepEqual(
    read(names, [5, 5], five, { alsoListedFor: [{ season: 2 }] }).slice(0, 4),
    both.slice(0, 4),
    'the next season lists the release, so its last file can be of that one',
  )
  assert.deepEqual(
    read(names, [10]).slice(0, 4),
    both.slice(0, 4),
    'the last file can be of the next part of the season',
  )

  const beside = named(['01', '02', '03', '03+04', '04', '05', '06'])
  const apart = ['S01E01', 'S01E02', 'S01E03', null, 'S01E04', 'S01E05', null]
  const copyOf = (labels: string[]) => ({ uploads: [{ files: new Set(named(labels)), episodes: range(1, 5) }] })
  assert.deepEqual(read(beside), apart, 'the finale can as well be 05, with 06 an extra')
  assert.deepEqual(read(beside, [5], five, copyOf(['01', '02', '03', '04', '05'])), apart, 'a copy says it is')
  assert.deepEqual(read(beside, [5], five, copyOf(['01', '02', '03+04', '05', '06'])), [
    ...joined.slice(0, 2),
    null,
    'S01E03',
    null,
    ...joined.slice(3),
  ])
})

test('labels that run past a season into one that lists the release are no misfit of the first', () => {
  const first = labelled(1, range(1, 15))
  const second = labelled(2, range(1, 9))
  const result = map(
    [...first, ...second],
    series([12, 9]),
    { season: 1, episodes: range(1, 12) },
    { alsoListedFor: [{ season: 2 }] },
  )
  assert.equal(result.misfit, undefined)
  assert.deepEqual(result.taken, first.slice(0, 12))
})

test("a file named another way is the episode the group's other names skip", () => {
  const season = { season: 1, episodes: range(1, 12) }
  const label = (number: number, of = 1) => `[Group] Show - S${pad(of)}E${pad(number)} [1080p].mkv`
  const rest = range(2, 12).map(number => label(number))
  const first = '[Group] Show - 01 [1080p].mkv'
  assert.deepEqual(map([first, ...rest], series([12]), season).taken, [first, ...rest])
  for (const other of [
    '[Group] Show OVA - 01 [1080p].mkv',
    '[Group] Show - 13 [1080p].mkv',
    '[Group] Show - 02 [720p].mkv',
  ])
    assert.deepEqual(map([other, ...rest], series([12]), season).taken, rest, other)
  const second = range(2, 12).map(number => label(number, 2))
  const later = map([first, ...second], series([12, 12]), { season: 2, episodes: range(1, 12) })
  assert.equal(later.placed[first], 'S02E01')
})

test('a labelled file is the episode that names numbered without a label skip', () => {
  const rest = unlabelled(range(2, 12))
  for (const season of [1, 2]) {
    const names = [`[Group] Show - S0${season}E01 [1080p].mkv`, ...rest]
    const result = map(names, series([12, 12]), { season, episodes: range(1, 12) })
    assert.deepEqual(result.taken, names)
    assert.equal(episodeRangeLabel(names), 'Eps 1–12')
  }
  const otherSeries = ['[Group] Show OVA - S01E01 [1080p].mkv', ...rest]
  assert.deepEqual(map(otherSeries, series([12]), { season: 1, episodes: range(1, 12) }).taken, rest)
  assert.equal(episodeRangeLabel(otherSeries), 'Eps 2–12')
  assert.equal(episodeRangeLabel(['[Group] Show - 01 [1080p].mkv', ...labelled(1, range(2, 12))]), 'Eps 1–12')
  const doubtful = [
    '[Group] Show - S01E01 [1080p].mkv',
    '[Group] Show - S02E05 [1080p].mkv',
    ...unlabelled([2, 3, 4, 6]),
  ]
  assert.equal(episodeRangeLabel(doubtful), null)
})

test('the number of episodes given for labels of several seasons leaves out files named another way', () => {
  const twoSeasons = [...labelled(1, range(1, 12)), ...labelled(2, range(1, 12))]
  assert.equal(episodeRangeLabel(twoSeasons), '24 episodes')
  assert.equal(episodeRangeLabel([...twoSeasons, ...unlabelled([1, 2])]), '24 episodes')
})

test('a release that goes on from absolute numbers to labels that give them too is one run', () => {
  const show = 'One Piece'
  const numbered = range(196, 206).map(number => `[A&C] ${show} - 0${number} [DVDrip].mkv`)
  const beside = (season: number, episode: number, absolute: number | string) =>
    `[A&C] ${show} S${pad(season)}E${pad(episode)} (${absolute}) (WEB HEVC 1080p).mkv`
  const labels = range(12, 33).map(episode => beside(7, episode, `0${episode + 195}`))
  const later = range(1, 5).map(episode => beside(8, episode, `0${episode + 228}`))
  const release = [...numbered, ...labels, ...later]
  assert.equal(episodeRangeLabel(release), 'Eps 196–233')

  const episodes = series([1, 1, 1, 1, 1, 190, 33, 35])
  const seventh = map(release, episodes, { season: 7, episodes: range(1, 33) }, { titles: [show] })
  assert.deepEqual(seventh.taken, [...numbered, ...labels])
  assert.deepEqual(seventh.missing, [])
  assert.equal(seventh.placed[numbered[0]], 'S07E01')

  const notOneRun: Record<string, string[]> = {
    'no absolute number beside the label': labels.map(name => name.replace(/ \(0\d+\)/, '')),
    'one label without it': [labels[0].replace(' (0207)', ''), ...labels.slice(1)],
    'a year beside the label': labels.map(name => name.replace(/\(0\d+\)/, '(1999)')),
    'a resolution beside the label': labels.map(name => name.replace(/\(0\d+\)/, '(1080)')),
    'numbers that do not follow the labels': [labels[0].replace('0207', '0300'), ...labels.slice(1)],
    'the same episode twice': [...labels, `[A&C] ${show} - 0207 [DVDrip].mkv`],
    'another series': labels.map(name => name.replace(show, 'Two Piece')),
  }
  for (const [why, names] of Object.entries(notOneRun)) {
    const taken = map(
      [...numbered, ...names],
      episodes,
      { season: 7, episodes: range(1, 33) },
      { titles: [show] },
    ).taken
    assert.ok(!numbered.some(name => taken.includes(name)), why)
    if (why !== 'another series') assert.equal(episodeRangeLabel([...numbered, ...names]), null, why)
  }
  const dated = ['Show S01E01 (2017) [1080p].mkv', 'Show S01E13 (0720) [1080p].mkv']
  for (const name of dated)
    assert.notEqual(episodeRangeLabel([name, ...unlabelled(range(2, 12))]), 'Eps 2–12, 720', name)
})

test("a batch labelled with the group's own season numbers gives each season that lists it its own label in order", () => {
  const slipArc = labelled(6, range(1, 13))
  const silverSoul = labelled(7, range(1, 12))
  const names = [...slipArc, ...silverSoul]
  const episodes = series([26, 13, 24])
  const ninth = map(names, episodes, { season: 2, episodes: range(1, 13) }, { alsoListedFor: [{ season: 3 }] })
  assert.deepEqual(ninth.taken, slipArc)
  const tenth = map(names, episodes, { season: 3, episodes: range(1, 12) }, { alsoListedFor: [{ season: 2 }] })
  assert.deepEqual(tenth.taken, silverSoul)
  const given = { titles: ['Show Silver Soul'], alsoListedFor: [{ season: 2, titles: ['Show'] }] }
  const withDrama = map(
    [...names, 'Show.Picture.Drama.S07E01.1080p.mkv'],
    episodes,
    { season: 3, episodes: range(1, 12) },
    given,
  )
  assert.deepEqual(withDrama.taken, silverSoul, 'its own label outweighs the name it shares with another season')
})

test('a season takes both halves of a release that numbers each from 1 under its own season label', () => {
  const names = [...labelled(1, range(1, 13)), ...labelled(2, range(1, 13))]
  const whole = { season: 1, episodes: range(1, 26) }
  const result = map(names, series([26, 13]), whole, { anilistEpisodes: 26 })
  assert.deepEqual(result.taken, names)
  assert.equal(result.placed['Show.S02E01.1080p.mkv'], 'S01E14')
  const listed = map(names, series([26, 13]), whole, { anilistEpisodes: 26, alsoListedFor: [{ season: 2 }] })
  assert.deepEqual(listed.taken, labelled(1, range(1, 13)), 'the second label is the season that lists it')
  const short = [...labelled(1, range(1, 13)), ...labelled(2, range(1, 12))]
  assert.deepEqual(map(short, series([26, 13]), whole).taken, labelled(1, range(1, 13)), 'not the whole season')
})

test('a season of two parts takes the series named like each part, one after the other', () => {
  const first = unlabelled(range(1, 12), 'Jormungand')
  const second = unlabelled(range(1, 12), 'Jormungand Perfect Order')
  const partSeries = [
    { titles: ['Jormungand'], episodes: range(1, 12) },
    { titles: ['Jormungand: PERFECT ORDER'], episodes: range(13, 24) },
  ]
  const titles = partSeries.flatMap(part => part.titles)
  const both = { season: 1, episodes: range(1, 24) }
  const result = map([...second, ...first], series([24]), both, { titles, partSeries })
  assert.equal(result.placed[first[0]], 'S01E01')
  assert.equal(result.placed[second[0]], 'S01E13')
  assert.deepEqual(result.missing, [])
  const ova = unlabelled(range(1, 2), 'Jormungand OVA')
  const withOva = map([...first, ...ova], series([24]), both, { titles, partSeries })
  assert.deepEqual(withOva.taken, first)
})

test('a season of two parts takes its own series from a batch that numbers every series of the title from 1', () => {
  const [first, second, part1, part2] = ['Ghoul', 'Ghoul √A', 'Ghoul꞉re', 'Ghoul꞉re 2'].map(show =>
    unlabelled(range(1, 12), show),
  )
  const partSeries = [
    { titles: ['Ghoul:re'], episodes: range(1, 12) },
    { titles: ['Ghoul:re 2nd Season'], episodes: range(13, 24) },
  ]
  const batch = [...first, ...second, ...part1, ...part2]
  const alsoListedFor = [
    { season: 1, titles: ['Ghoul'] },
    { season: 2, titles: ['Ghoul √A'] },
  ]
  for (const [part, own] of [part1, part2].entries())
    assert.deepEqual(
      map(
        batch,
        series([12, 12, 24]),
        { season: 3, episodes: partSeries[part].episodes },
        { titles: partSeries[part].titles, partSeries, alsoListedFor },
      ).taken,
      own,
    )
})

test("a number that ends the series' title is no episode beside the number that follows it", () => {
  const names = unlabelled(range(1, 25), 'Gundam 00')
  const whole = { season: 1, episodes: range(1, 25) }
  assert.deepEqual(map(names, series([25]), whole).taken, names)
  assert.equal(episodeRangeLabel(names), 'Eps 1–25')
  assert.equal(episodeRangeLabel(['[A] Ball - 108.mkv', '[A] Ball - 109 - 110.mkv']), 'Eps 108–110')
})

test('a season titled "Extra" takes its own files, which are bonus material to every other season', () => {
  const first = unlabelled(range(1, 12), 'Peter Grill')
  const extra = unlabelled(range(1, 12), 'Peter Grill - Super Extra')
  const batch = [...first, ...extra]
  const taken = (season: number, titles: string[]) =>
    map(batch, series([12, 12]), { season, episodes: range(1, 12) }, { titles }).taken
  assert.deepEqual(taken(2, ['Peter Grill: Super Extra']), extra)
  assert.deepEqual(taken(1, ['Peter Grill']), first)
})

test('a season numbered on from the season before it takes the files that fill it exactly', () => {
  const episodes = series([26, 12, 12])
  const names = unlabelled(range(13, 24))
  const third = { season: 3, episodes: range(1, 12) }
  assert.deepEqual(map(names, episodes, third).taken, names)
  assert.deepEqual(map(unlabelled(range(13, 23)), episodes, third).taken, [])
  assert.deepEqual(map(unlabelled(range(13, 25)), episodes, third).taken, [])
})

test('a batch numbered through the last seasons of a longer series gives each season that lists it its own files', () => {
  const episodes = series([26, 26, 12, 12, 12])
  const names = unlabelled(range(1, 36))
  for (const [at, season] of [3, 4, 5].entries()) {
    const alsoListedFor = [3, 4, 5].flatMap(other => (other === season ? [] : [{ season: other }]))
    const own = names.slice(at * 12, at * 12 + 12)
    assert.deepEqual(map(names, episodes, { season, episodes: range(1, 12) }, { alsoListedFor }).taken, own)
  }
  const pair = map(
    names.slice(0, 24),
    series([26, 26, 12, 12]),
    { season: 4, episodes: range(1, 12) },
    { alsoListedFor: [{ season: 3 }] },
  )
  assert.deepEqual(pair.taken, names.slice(12, 24))
})

test('a batch of two seasons that lacks an episode, or holds one more, still gives the later season its own files', () => {
  const own = (lengths: number[], names: string[]) =>
    map(
      names,
      series(lengths),
      { season: lengths.length, episodes: range(1, 12) },
      { alsoListedFor: [{ season: lengths.length - 1 }] },
    )
  for (const lengths of [
    [26, 26, 12, 12],
    [12, 12],
  ])
    for (const [from, to] of [
      [0, 24],
      [1, 23],
      [1, 25],
    ])
      assert.deepEqual(
        own(lengths, unlabelled(range(from, to))).taken,
        unlabelled(range(13, Math.min(to, 24))),
        `${from}-${to} of ${lengths.join('+')}`,
      )
  const oneRun = labelled(1, range(1, 23))
  const result = own([12, 12], oneRun)
  assert.deepEqual(result.taken, oneRun.slice(12))
  assert.deepEqual(result.missing, [12])
  const eachFromOne = [...unlabelled(range(1, 13), 'Show 1'), ...unlabelled(range(1, 12), 'Show 2')]
  const { taken } = map(
    eachFromOne,
    series([26, 26, 12, 12]),
    { season: 4, episodes: range(1, 12) },
    { titles: ['Show 2'], alsoListedFor: [{ season: 3, titles: ['Show 1'] }] },
  )
  assert.deepEqual(taken, eachFromOne.slice(13), 'series that each count from 1 are no batch in one run')
})

test("a batch in Sonarr's absolute numbers that is an episode short of the later season is not counted from the earlier one", () => {
  const third = (length: number) => ({ season: 3, episodes: range(1, length) })
  const given = { alsoListedFor: [{ season: 2 }] }
  for (const [from, to, length] of [
    [13, 35, 12],
    [1, 35, 12],
    [13, 36, 13],
  ]) {
    const result = map(unlabelled(range(from, to)), series([12, 12, length]), third(length), given)
    assert.deepEqual(result.taken, unlabelled(range(25, to)), `${from}-${to}`)
    assert.deepEqual(result.missing, [length])
  }
  const secondAlone = map(unlabelled(range(13, 24)), series([12, 12, 12]), third(12), given)
  assert.deepEqual(secondAlone.taken, [], "13-24 are Season 2's own")
})

test("a batch's season labels are for the seasons its unlabelled series are not named for", () => {
  const prologue = unlabelled(range(1, 12), 'Prologue')
  const interlude = unlabelled(range(1, 12), 'Interlude')
  const own = [unlabelled(range(1, 13), 'Show S1'), unlabelled(range(1, 7), 'Show S2')]
  const names = [prologue, interlude, ...own]
  const seasons = [
    { season: 1, titles: ['Prologue'] },
    { season: 2, titles: ['Interlude'] },
    { season: 3, titles: ['Show'] },
    { season: 4, titles: ['Show Final Season'] },
  ]
  for (const [at, { season, titles }] of seasons.entries()) {
    const anchor = { season, episodes: range(1, names[at].length) }
    const alsoListedFor = seasons.filter(other => other.season !== season)
    assert.deepEqual(map(names.flat(), series([12, 12, 13, 7]), anchor, { titles, alsoListedFor }).taken, names[at])
  }
})

test('labels that run on into the next season and past it do not fit, as nothing says which season has the extra episode', () => {
  const misfit = (label: number, last: number, season = 1) =>
    map(
      labelled(label, range(1, last)),
      series([12, 7, 1]),
      { season, episodes: range(1, season === 1 ? 12 : 7) },
      { alsoListedFor: [{ season: 3 - season }] },
    ).misfit
  assert.equal(misfit(1, 19), undefined)
  assert.equal(misfit(1, 19, 2), undefined)
  assert.equal(misfit(3, 19), undefined)
  for (const refused of [misfit(1, 20), misfit(1, 20, 2), misfit(3, 20)]) assert.equal(refused?.release_episodes, 20)
  const alone = map(labelled(1, range(1, 13)), series([12, 7]), { season: 1, episodes: range(1, 12) })
  assert.equal(alone.misfit, undefined, 'one season alone may hold an episode more')
})

test('a batch counted from its first season gives that season the files from 1, whatever Sonarr numbers they match', () => {
  const names = unlabelled(range(1, 48))
  const own = (season: number, other: number, files = names) =>
    map(files, series([10, 24, 24]), { season, episodes: range(1, 24) }, { alsoListedFor: [{ season: other }] }).taken
  assert.deepEqual(own(2, 3), names.slice(0, 24))
  assert.deepEqual(own(3, 2), names.slice(24))
  assert.deepEqual(own(2, 3, unlabelled(range(1, 58))), unlabelled(range(11, 34)), 'not a whole-series batch')
})

test('a release labelled as a later season is not the first season of an entry whose count AniList does not give', () => {
  const names = labelled(3, range(1, 20))
  const first = { season: 1, episodes: range(1, 8) }
  assert.deepEqual(map(names, series([8, 22, 17]), first, { anilistEpisodes: 0 }).taken, [])
  assert.equal(map(names, series([8, 22, 17]), first, { anilistEpisodes: 0 }).misfit, undefined)
})

test('a batch with one folder per season, numbered from 01 in each, gives each season its own folder', () => {
  const folder = (path: string) => unlabelled(range(1, 12)).map(name => `${path}/${name}`)
  for (const path of [
    'Season #',
    'S0#',
    'Show Season #',
    '[Group] Show S# [BD 1080p]',
    'Season #/BD',
    'Show S1-S2/Season #',
  ]) {
    const own = (season: number) => folder(path.replace('#', String(season)))
    for (const season of [1, 2]) {
      const given = { alsoListedFor: [{ season: 3 - season }] }
      const result = map([...own(1), ...own(2)], series([12, 12]), { season, episodes: range(1, 12) }, given)
      assert.deepEqual(result.taken, own(season), path)
    }
  }
  const alone = map(folder('Season 2'), series([24]), { season: 1, episodes: range(13, 24) })
  assert.deepEqual(alone.taken, folder('Season 2'), 'one folder alone says nothing against the entry')
})

test('a special filed as 12.5 says the release counts past it', () => {
  const episodes: SonarrEpisode[] = [
    { season: 0, episode: 1, absolute: 13, title: "Heaven's Vengeance" },
    { season: 0, episode: 2, absolute: 26, title: 'World at Peace' },
    ...range(1, 24).map(episode => ({ season: 1, episode, absolute: episode < 13 ? episode : episode + 1 })),
  ]
  const names = [...unlabelled(range(1, 12)), '[Group] Show - 12.5 [1080p].mkv', ...unlabelled(range(13, 25))]
  const result = map(names, episodes, { season: 1, episodes: range(1, 24) })
  assert.deepEqual(result.taken, unlabelled(range(1, 24)))
})

test("Kuroko's Basketball Season 3 counts regular episodes whether or not the release includes the two specials", () => {
  const episodes: SonarrEpisode[] = [
    { season: 0, episode: 10, absolute: 23, title: 'Tip-off' },
    { season: 0, episode: 19, absolute: 43, title: 'Can We Do That One More Time' },
    ...range(1, 75).map(count => ({
      season: Math.ceil(count / 25),
      episode: ((count - 1) % 25) + 1,
      absolute: count + (count > 22 ? 1 : 0) + (count > 41 ? 1 : 0),
    })),
  ]
  const halves = ['[Group] Show - 22.5 [1080p].mkv', '[Group] Show - 41.5 [1080p].mkv']
  const third = { season: 3, episodes: range(1, 25) }
  const season = unlabelled(range(51, 75))
  assert.deepEqual(map(season, episodes, third).taken, season)
  assert.deepEqual(map([...unlabelled(range(1, 75)), ...halves], episodes, third).taken, season)
})
