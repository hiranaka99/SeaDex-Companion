// The current results' round trip: what a scan adds is what readers see, and what they see again once the results
// file is read back, as after a restart. Every field the assessment can give a title must survive it.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import type {
  BundledSpecial,
  EpisodeMisfit,
  PartRecord,
  PrivateSource,
  Release,
  ResultItem,
} from '../shared/contracts.js'
import { beginScanResults, clearResults, currentResults } from '../server/current-results.js'
import { RESULTS_FILE } from '../server/paths.js'
import { assessTitle } from './support/assessment.js'
import { seasonParts } from '../shared/season-parts.js'
import { seasonStatus, upgradeAvailable } from '../shared/season-status.js'
import { replayFixtureCase, seadexCases } from './support/seadex-replay.js'
import { seadexEntry } from './support/seadex-entry.js'

/** The optional keys of `T`. */
type OptionalKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? K : never }[keyof T]

/**
 * Every optional field of a result, a release, a part record and the records a release nests, and whether a scan gives
 * it. A field added to the
 * contract fails to compile here until it is listed; one a scan gives must then come out of a round trip unchanged.
 * Fields applied on every read, from the ignore rules and the unseen release changes, are never saved.
 */
const RESULT_FIELDS: Record<OptionalKeys<ResultItem>, 'scan' | 'read'> = {
  unseen_changes: 'read',
  excluded: 'read',
  ignore_kind: 'read',
  instance: 'scan',
  instance_name: 'scan',
  split_seasons: 'scan',
  match_status: 'scan',
  missing_episode_count: 'scan',
  upgrade_available: 'scan',
  parts: 'scan',
  precise_part_ownership: 'scan',
  season_mapping_ids: 'scan',
  search_titles: 'scan',
  library_key: 'scan',
  mapping_override: 'scan',
  season_mapping_override: 'scan',
}
const RELEASE_FIELDS: Record<OptionalKeys<Release>, 'scan'> = {
  part: 'scan',
  url: 'scan',
  tracker_url: 'scan',
  dual_audio: 'scan',
  selected_files: 'scan',
  bundled_specials: 'scan',
  torrent_files: 'scan',
  private_sources: 'scan',
  target: 'scan',
  episode_selection: 'scan',
  ownership: 'scan',
  excluded_by: 'scan',
  whole_release: 'scan',
  excluded_kind: 'scan',
  episode_misfit: 'scan',
}
const PART_FIELDS: Record<OptionalKeys<PartRecord>, 'scan' | 'read'> = {
  ignore_kind: 'read',
  url: 'scan',
  local_size: 'scan',
  notes: 'scan',
  uncovered_episodes: 'scan',
}
const PRIVATE_SOURCE_FIELDS: Record<OptionalKeys<PrivateSource>, 'scan'> = { page: 'scan' }
const BUNDLED_SPECIAL_FIELDS: Record<OptionalKeys<BundledSpecial>, 'scan'> = { title: 'scan' }
const EPISODE_MISFIT_FIELDS: Record<OptionalKeys<EpisodeMisfit>, 'scan'> = { episode_order: 'scan' }

/**
 * A second Sonarr instance with scene titles, a release short of two episodes in season 1, and season 2
 * matched by hand to an unknown AniList entry, which leaves it unmatched.
 */
function instanceTitle(): ResultItem[] {
  const season = (count: number) => ({
    groups: [],
    size: 0,
    episode_count: count,
    episode_numbers: Array.from({ length: count }, (_, index) => index + 1),
    missing_episode_count: 1,
  })
  const covered = season(10).episode_numbers
  return assessTitle({
    item: {
      arr: 'Sonarr',
      instance: 'sonarr-4k',
      instance_name: 'Sonarr 4K',
      id: 7,
      title: 'Show',
      alternate_titles: [{ title: 'Show Scene', season: null }],
      seasons: {
        1: { ...season(12), groups: ['Short'], groups_by_episode: { Short: covered } },
        2: season(12),
      },
    },
    chain: [{ season: 1, id: 100, ids: [100], episodeCount: 12, parts: [{ id: 100, episodeCount: 12 }] }],
    matches: new Map([[2, { entry: null, ids: [999] }]]),
    catalog: new Map([
      [
        100,
        seadexEntry([
          {
            releaseGroup: 'Short',
            tracker: 'Nyaa',
            quality: '1080p',
            tags: [],
            size: 1000,
            file_count: 10,
            info_hashes: ['a'.repeat(40)],
            is_best: true,
            source_files: covered.map(number => ({
              name: `Show.S01E${String(number).padStart(2, '0')}.mkv`,
              length: 100,
            })),
          },
        ]),
      ],
    ]),
    libraryKey: 'Sonarr-sonarr-4k:item7',
    arrUrl: null,
  })
}

test('episodes past every release leave a settled season partially on SeaDex without an upgrade', () => {
  const [result] = instanceTitle()
  const [part] = seasonParts(result)
  assert.deepEqual(part.uncoveredEpisodes, [11, 12])
  assert.equal(part.settled, true)
  assert.equal(seasonStatus(result).kind, 'partial')
  assert.equal(upgradeAvailable(result), false)
})

/** Each scanned title's results, as a scan adds them: every case of every saved SeaDex fixture, and `instanceTitle`. */
async function scannedTitles(): Promise<ResultItem[][]> {
  const titles: ResultItem[][] = [instanceTitle()]
  for (const fixture of seadexCases())
    for (const replay of fixture.cases) titles.push((await replayFixtureCase(fixture, replay)).results)
  return titles
}

/** A result as readers see it, without the fields every read applies. */
function unread(result: ResultItem): ResultItem {
  const read = Object.keys(RESULT_FIELDS).filter(field => RESULT_FIELDS[field as keyof typeof RESULT_FIELDS] === 'read')
  return Object.fromEntries(Object.entries(result).filter(([field]) => !read.includes(field))) as unknown as ResultItem
}

/** The fields of `scan` kind that none of `records` carries. */
function missingFields(fields: Record<string, 'scan' | 'read'>, records: object[]): string[] {
  return Object.entries(fields)
    .filter(([field, kind]) => kind === 'scan' && !records.some(record => field in record))
    .map(([field]) => field)
}

test('a scanned title survives adding, saving and reloading unchanged, every field it carries included', async () => {
  clearResults()
  const titles = await scannedTitles()
  const results = titles.flat()
  const releases = results.flatMap(result => result.releases)
  const parts = results.flatMap(result => result.parts || [])
  assert.deepEqual(
    {
      result: missingFields(RESULT_FIELDS, results),
      release: missingFields(RELEASE_FIELDS, releases),
      part: missingFields(PART_FIELDS, parts),
      private_source: missingFields(
        PRIVATE_SOURCE_FIELDS,
        releases.flatMap(release => release.private_sources || []),
      ),
      bundled_special: missingFields(
        BUNDLED_SPECIAL_FIELDS,
        releases.flatMap(release => release.bundled_specials || []),
      ),
      episode_misfit: missingFields(
        EPISODE_MISFIT_FIELDS,
        releases.flatMap(release => (release.episode_misfit ? [release.episode_misfit] : [])),
      ),
    },
    { result: [], release: [], part: [], private_source: [], bundled_special: [], episode_misfit: [] },
    'the scanned titles carry every field a scan gives',
  )

  const scan = beginScanResults(() => false)
  for (const title of titles) scan.add(title)
  const added = currentResults().results
  assert.deepEqual(
    added.map(unread),
    results,
    'with no ignore rules or release changes, readers see each title as it was scanned',
  )
  await scan.commit('2026-12-01T00:00:00.000Z')
  // A restart reads the file back; writing it again, a byte longer, makes the current results read it.
  writeFileSync(RESULTS_FILE, `${readFileSync(RESULTS_FILE, 'utf8')}\n`)
  const reloaded = currentResults().results
  assert.notEqual(reloaded, added, 'the results were read back from the file')
  assert.deepEqual(reloaded, added)
})
