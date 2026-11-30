// The episode map: which Sonarr episode each file of a release is, and which files a SeaDex entry's episodes take.
// Each case gives file names, a small Sonarr episode list and the entry's anchor, and reads only the placements.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mapEpisodes, type EpisodeAnchor } from '../server/episode-map.js'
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
function map(names: string[], episodes: SonarrEpisode[], anchor: EpisodeAnchor) {
  const result = mapEpisodes({ files: names.map(name => ({ name, length: 100 })), episodes, anchor })
  return {
    placed: Object.fromEntries(result.files.map(file => [file.file.name, tag(file.episode)])),
    taken: result.taken.map(file => file.name),
    whole: result.whole,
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
