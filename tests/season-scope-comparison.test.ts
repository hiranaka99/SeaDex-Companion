// While the season scope is computed both by today's count-based rules and through the episode map, every saved
// SeaDex fixture is replayed through both, and every release a season, part or split season lists must select the
// same files under each, unless the difference is an intended correction listed below with why the episode map's
// selection is right. Deleted with the count-based rules.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assessSeason as assessSeasonAsToday, type SeasonScopeComparison } from '../server/assessment.js'
import { seriesEpisodes } from '../server/library.js'
import type { ReleaseCandidate } from '../server/types.js'
import { normalizeTorrentPath } from '../shared/download-plan.js'
import { episodeRangeLabel } from '../shared/releases.js'
import { replayFixtureCase, seadexCases } from './support/seadex-replay.js'

/** A difference the episode map is meant to make, and why its selection is the right one. */
interface IntendedCorrection {
  fixture: string
  case: string
  season: number
  /** The part's label, or `Season` for a season SeaDex does not split. */
  part: string
  /** `<group> (<tracker>)`. */
  release: string
  /** What the episode map selects, as `selection` describes it. */
  mapped: string
  why: string
}

const INTENDED_CORRECTIONS: IntendedCorrection[] = [
  {
    fixture: 'fate-grand-order-babylonia.json',
    case: 'season 1',
    season: 1,
    part: 'Season',
    release: 'hchcsen (Nyaa)',
    mapped: 'whole torrent',
    why:
      'hchcsen labels S01E00–S01E21 for a Sonarr season of 21. Counting 21 files took S01E00–S01E20 and dropped the ' +
      'finale. Looked up, S01E01–S01E21 are the season’s 21 episodes, and S01E00 "Episode 0 Initium Iter" is the ' +
      'special S00E05 by its title, so the season takes every file: its episodes and its leading episode.',
  },
]

/** What a part takes of a release, as a listing names it. */
function selection(release: ReleaseCandidate | null): string {
  if (!release) return 'not listed'
  const misfit = release.episode_misfit
  if (misfit) return `never downloaded: numbers ${misfit.release_episodes} of ${misfit.series_episodes} episodes`
  const files = release.selected_files
  if (!files || selectsEvery(release)) return 'whole torrent'
  return `${files.length} files, ${episodeRangeLabel(files) || 'unlabelled episodes'}`
}

/** Whether a release's selected files are every file it has, which is the same as taking it whole. */
function selectsEvery(release: ReleaseCandidate): boolean {
  const selected = new Set((release.selected_files || []).map(normalizeTorrentPath))
  return [...(release.source_files || []), ...(release.torrent_files || []).flatMap(torrent => torrent.files)].every(
    file => selected.has(normalizeTorrentPath(file.name)),
  )
}

/** The exact files a part takes, to tell two selections apart that a listing would describe alike. */
function selectedFiles(release: ReleaseCandidate | null): string {
  if (!release || release.episode_misfit || !release.selected_files || selectsEvery(release)) return selection(release)
  return [...new Set(release.selected_files.map(normalizeTorrentPath))].sort().join('\n')
}

interface Difference {
  fixture: string
  case: string
  season: number
  part: string
  release: string
  today: string
  mapped: string
}

async function differences(): Promise<{ found: Difference[]; compared: SeasonScopeComparison[] }> {
  const found: Difference[] = []
  const compared: SeasonScopeComparison[] = []
  for (const fixture of seadexCases())
    for (const replay of fixture.cases) {
      const seen = new Map<string, number>()
      await replayFixtureCase(fixture, replay, comparison => {
        compared.push(comparison)
        const part = comparison.part || 'Season'
        const name = `${comparison.release.releaseGroup} (${comparison.release.tracker})`
        const at = `${comparison.season} ${part} ${name}`
        const copy = (seen.get(at) || 0) + 1
        seen.set(at, copy)
        if (selectedFiles(comparison.today) === selectedFiles(comparison.mapped)) return
        found.push({
          fixture: fixture.fixture,
          case: replay.name,
          season: comparison.season,
          part,
          release: copy > 1 ? `${name} #${copy}` : name,
          today: selection(comparison.today),
          mapped: selection(comparison.mapped),
        })
      })
    }
  return { found, compared }
}

const sameRow = (difference: Difference, correction: IntendedCorrection) =>
  difference.fixture === correction.fixture &&
  difference.case === correction.case &&
  difference.season === correction.season &&
  difference.part === correction.part &&
  difference.release === correction.release

test('every fixture lists the same files through the episode map, apart from the intended corrections', async () => {
  const { found } = await differences()
  const unlisted = found.filter(difference => !INTENDED_CORRECTIONS.some(correction => sameRow(difference, correction)))
  const moved = found.flatMap(difference => {
    const correction = INTENDED_CORRECTIONS.find(candidate => sameRow(difference, candidate))
    return correction && correction.mapped !== difference.mapped ? [{ ...difference, intended: correction.mapped }] : []
  })
  const stale = INTENDED_CORRECTIONS.filter(correction => !found.some(difference => sameRow(difference, correction)))
  assert.deepEqual(
    { unlisted, moved, stale },
    { unlisted: [], moved: [], stale: [] },
    'The episode map selects other files than today for a release not on the intended-corrections list, or a listed correction no longer happens.',
  )
})

test('a release listed for both cours of a season is mapped once, so a cour-sized upload gives the other cour no file', () => {
  const files = Array.from({ length: 12 }, (_, index) => ({
    name: `[Group] Anime - ${String(index + 1).padStart(2, '0')}.mkv`,
    length: 1000 + index,
  }))
  const hash = 'a'.repeat(40)
  const upload: ReleaseCandidate = {
    releaseGroup: 'Group',
    tracker: 'Nyaa',
    quality: '1080p',
    tags: [],
    size: 12_066,
    file_count: 12,
    info_hashes: [hash],
    is_best: true,
    source_files: files,
    torrent_files: [{ hash, files }],
  }
  const episodes = Array.from({ length: 24 }, (_, index) => ({ seasonNumber: 1, episodeNumber: index + 1 }))
  const local = {
    groups: [],
    size: 0,
    episode_count: 24,
    episode_numbers: episodes.map(episode => episode.episodeNumber),
  }
  const listing = { url: 'https://seadex.moe/x/', notes: '-', seasons: { 0: { candidates: [upload] } } }
  const mapped = new Map<string | null, ReleaseCandidate | null>()
  // Not the test wrapper: today's count-based rules give both cours all 12 files, which breaks a listing rule.
  assessSeasonAsToday({
    item: { arr: 'Sonarr', id: 1, title: 'Anime', episodes: seriesEpisodes(episodes), seasons: { 1: local } },
    season: 1,
    local,
    chain: [
      {
        season: 1,
        id: 10,
        ids: [10, 11],
        episodeCount: 24,
        parts: [
          { id: 10, episodeCount: 12 },
          { id: 11, episodeCount: 12 },
        ],
      },
    ],
    best: new Map([
      [10, listing],
      [11, listing],
    ]),
    libraryKey: 'Sonarr:item1',
    arrUrl: null,
    compareScopes: comparison => mapped.set(comparison.part, comparison.mapped),
  })
  assert.equal(mapped.get('Cour 1')?.selected_files, undefined, 'Cour 1 takes the whole upload')
  assert.deepEqual(mapped.get('Cour 2')?.selected_files, [])
})

test('every season, part and split season of every fixture stands on Sonarr episodes of its season', async () => {
  const { compared } = await differences()
  assert.ok(compared.length > 0)
  for (const comparison of compared)
    assert.ok(comparison.anchor.episodes.length > 0, `${comparison.season} ${comparison.part}`)
})
