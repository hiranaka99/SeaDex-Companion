// The episode map: which Sonarr episode each file of a release is, and which files a SeaDex entry's episodes take.
// Each case gives file names, a small Sonarr episode list and the entry's anchor, and reads only the placements.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mapEpisodes, type EpisodeAnchor, type EpisodeMapInput } from '../server/episode-map.js'
import type { SonarrEpisode } from '../server/types.js'

/** A series of regular seasons of the given lengths, numbered absolutely in order, and optional specials. */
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

/** Maps file names and reads back each file's episode and the names the entry takes. */
function map(
  names: string[],
  episodes: SonarrEpisode[],
  anchor: EpisodeAnchor,
  given: Partial<Omit<EpisodeMapInput, 'files' | 'episodes' | 'anchor'>> = {},
) {
  const result = mapEpisodes({ files: names.map(name => ({ name, length: 100 })), episodes, anchor, ...given })
  return {
    placed: Object.fromEntries(result.files.map(file => [file.file.name, tag(file.episode)])),
    taken: result.taken.map(file => file.name),
    whole: result.whole,
    misfit: result.misfit,
    missing: result.missing,
  }
}

const unlabelled = (numbers: number[], show = 'Show', width = 2) =>
  numbers.map(number => `[Group] ${show} - ${pad(number, width)} [1080p].mkv`)
const labelled = (season: number, numbers: number[]) =>
  numbers.map(number => `Show.S${pad(season)}E${pad(number)}.1080p.mkv`)

test('a file labelled S02E05 is season 2 episode 5', () => {
  const names = labelled(2, range(1, 12))
  const result = map(names, series([12, 12]), { season: 2, episodes: range(1, 12) })
  assert.equal(result.placed['Show.S02E05.1080p.mkv'], 'S02E05')
  assert.deepEqual(result.taken, names)
})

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
  // AniList's entry covers Sonarr's seasons 2 and 3, so in Sonarr it starts at the series' 51st episode.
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
  // Read absolutely or from season 2's start, a batch 01-24 covers all of season 2 and places every file.
  const batch = unlabelled(range(1, 24))
  assert.deepEqual(map(batch, series([12, 12, 12]), { season: 2, episodes: range(1, 12) }).taken, batch.slice(12))
  // Read from the entry's start (season 1 episode 7) or from season 2's, a batch 01-18 covers season 2 and places
  // every file.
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
  const evidenced = map(names, episodes, second, { alsoListedFor: [1] })
  assert.equal(evidenced.placed['Show.S01E13.1080p.mkv'], 'S02E01')
  assert.deepEqual(evidenced.taken, names.slice(12))
  assert.equal(evidenced.misfit, undefined)
  const first = map(names, episodes, { season: 1, episodes: range(1, 12) }, { alsoListedFor: [2] })
  assert.deepEqual(first.taken, names.slice(0, 12))
  assert.equal(first.misfit, undefined)
  // Without it, S01E13-S01E24 name episodes the series does not hold.
  const alone = map(names, episodes, second)
  assert.equal(alone.placed['Show.S01E13.1080p.mkv'], null)
  assert.notEqual(alone.misfit, undefined)
  assert.notEqual(map(names, episodes, { season: 1, episodes: range(1, 12) }).misfit, undefined)
})

test("a batch's fit is judged on the season it is read for: labels past another season's end never exclude it", () => {
  // Season 2's labels run four past Sonarr's twelve, which says nothing about Season 1.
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
  // A batch short of AniList's count only lacks episodes.
  assert.equal(map(unlabelled(range(1, 13)), series([26]), anchor, { anilistEpisodes: 26 }).misfit, undefined)
  // Within two episodes of the season, a short release fits: a skipped recap.
  assert.equal(map(unlabelled(range(1, 24)), series([26]), anchor, { anilistEpisodes: 24 }).misfit, undefined)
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
  // With no title standing out, every file that lands on the season's episodes is taken.
  const unnamed = map(names, episodes, anchor, { titles: ['Something Else'] })
  assert.deepEqual(unnamed.taken, [...first.slice(0, 12), ...motto, ...darkness])
})

/** One Sonarr season of `length` episodes, the first airing on `firstAired`, and the given specials. */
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
  // High School D×D Hero: Sonarr's 2015 OVA is `S00E01` and "Holiness Behind the Gym" `S00E02`, and only the latter
  // leads the season.
  const leading = 'Show.S01E00.Holiness.Behind.the.Gym.1080p.mkv'
  const names = [leading, ...labelled(1, range(1, 21))]
  const episodes = airedSeason(21, '2018-04-10', [{ title: 'OVA' }, { title: 'Holiness Behind the Gym' }])
  const first = map(names, episodes, { season: 1, episodes: range(1, 11), leading: [{ season: 0, episode: 2 }] })
  assert.equal(first.placed[leading], 'S00E02')
  assert.deepEqual(first.taken, names.slice(0, 12))
  // A later part keeps to its own episodes.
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
  // Numbered absolutely, "00" sits ahead of the first season, not of the second, whose anchor gives a leading special.
  const names = unlabelled(range(0, 24))
  const episodes = [{ season: 0, episode: 1, title: 'Prologue' }, ...series([12, 12])]
  const result = map(names, episodes, { season: 2, episodes: range(1, 12), leading: [{ season: 0, episode: 1 }] })
  assert.equal(result.placed['[Group] Show - 00 [1080p].mkv'], null)
  assert.deepEqual(result.taken, names.slice(13))
})

test('a split season takes the episodes a whole-series encode has of it, and says which it lacks', () => {
  // Sonarr's last season has 18 episodes, three more than the encode numbers past the earlier seasons' 152.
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
  // The release's second cour, which TVDB files as a season of its own.
  const names = labelled(2, range(13, 24))
  const result = map(names, series([12, 12, 12]), { season: 3, episodes: range(1, 12) })
  assert.equal(result.placed['Show.S02E13.1080p.mkv'], 'S03E01')
  assert.deepEqual(result.taken, names)
  assert.equal(result.misfit, undefined)
})
