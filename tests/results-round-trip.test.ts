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
  SeaDexRelease,
} from '../shared/contracts.js'
import { beginScanResults, clearResults, currentResults } from '../server/current-results.js'
import { RESULTS_FILE } from '../server/paths.js'
import { filesSourceId } from '../server/source-files.js'
import { assessTitle, DEFAULT_ASSESSMENT } from './support/assessment.js'
import { seasonParts } from '../shared/season-parts.js'
import { seasonStatus, upgradeAvailable } from '../shared/season-status.js'
import { replayFixtureCase, seadexCases } from './support/seadex-replay.js'
import { seadexEntry } from './support/seadex-entry.js'

type OptionalKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? K : never }[keyof T]

/**
 * A field added to the contract fails to compile here until it is listed, and must then survive a round trip unless it
 * is applied on every read.
 */
const RESULT_FIELDS: Record<OptionalKeys<ResultItem>, 'scan' | 'read'> = {
  unseen_changes: 'read',
  excluded: 'read',
  ignore_kind: 'read',
  instance: 'scan',
  instance_name: 'scan',
  split_seasons: 'scan',
  later_part_announced: 'scan',
  match_status: 'scan',
  missing_episode_count: 'scan',
  upgrade_available: 'scan',
  parts: 'scan',
  precise_part_ownership: 'scan',
  held_episodes: 'scan',
  season_mapping_ids: 'scan',
  search_titles: 'scan',
  mapping_override: 'scan',
  season_mapping_override: 'scan',
  manual_match: 'scan',
}
const RELEASE_FIELDS: Record<OptionalKeys<Release>, 'scan'> = {
  part: 'scan',
  url: 'scan',
  tracker_url: 'scan',
  dual_audio: 'scan',
  listed_size: 'scan',
  selected_files: 'scan',
  cuts: 'scan',
  bundled_specials: 'scan',
  torrent_files: 'scan',
  private_sources: 'scan',
  target: 'scan',
  episode_selection: 'scan',
  ownership: 'scan',
  mismatched_sizes: 'scan',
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
  sonarr_episodes: 'scan',
  seadex_listing: 'scan',
}
const SEADEX_RELEASE_FIELDS: Record<OptionalKeys<SeaDexRelease>, 'scan'> = {}
const PRIVATE_SOURCE_FIELDS: Record<OptionalKeys<PrivateSource>, 'scan'> = { page: 'scan', episodes: 'scan' }
const BUNDLED_SPECIAL_FIELDS: Record<OptionalKeys<BundledSpecial>, 'scan'> = { title: 'scan' }
const EPISODE_MISFIT_FIELDS: Record<OptionalKeys<EpisodeMisfit>, 'scan'> = { episode_order: 'scan' }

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
            source_files: [
              ...covered.map(number => ({
                name: `Show.S01E${String(number).padStart(2, '0')}.mkv`,
                length: 100,
              })),
              { name: 'Show.S01E10.Extended.mkv', length: 150 },
            ],
          },
        ]),
      ],
    ]),
    libraryKey: 'Sonarr-sonarr-4k:item7',
    mappingId: 100,
    arrUrl: null,
  })
}

/** Two private uploads of one release, an older version of its first episode in the library, and an announced cour. */
function mergedPrivateTitle(): ResultItem[] {
  const files = [1, 2].map(number => ({ name: `Merged.S01E0${number}.mkv`, length: 100 + number }))
  return assessTitle({
    item: {
      arr: 'Sonarr',
      id: 8,
      title: 'Merged',
      seasons: {
        1: {
          groups: ['Vault'],
          size: 90,
          episode_count: 2,
          episode_numbers: [1, 2],
          groups_by_episode: { Vault: [1] },
          sizes_by_episode: { 1: 90 },
          files: [{ group: 'Vault', episodes: [1], size: 90 }],
        },
      },
    },
    chain: [
      {
        season: 1,
        id: 101,
        ids: [101, 102],
        episodeCount: null,
        parts: [
          { id: 101, episodeCount: 2 },
          { id: 102, episodeCount: null },
        ],
      },
    ],
    catalog: new Map([
      [
        101,
        seadexEntry([
          {
            releaseGroup: 'Vault',
            tracker: 'AB',
            quality: '1080p',
            tags: [],
            size: 203,
            file_count: 2,
            info_hashes: [],
            is_best: true,
            source_files: files,
            private_sources: files.map(file => ({ id: filesSourceId([file]), files: [file] })),
          },
          {
            releaseGroup: 'Public',
            tracker: 'Nyaa',
            quality: '1080p',
            tags: [],
            size: 160,
            file_count: 2,
            info_hashes: ['b'.repeat(40)],
            is_best: false,
          },
        ]),
      ],
    ]),
    libraryKey: 'Sonarr:item0',
    arrUrl: null,
    settings: { ...DEFAULT_ASSESSMENT, trackers: 'reachable' },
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

async function scannedTitles(): Promise<ResultItem[][]> {
  const titles: ResultItem[][] = [instanceTitle(), mergedPrivateTitle()]
  for (const fixture of seadexCases())
    for (const replay of fixture.cases) {
      const { results } = await replayFixtureCase(fixture, replay)
      // Every replay holds library item 1, and split seasons are linked by library item.
      const libraryKey = `Sonarr:item${titles.length + 1}`
      titles.push(results.map(result => ({ ...result, library_key: libraryKey })))
    }
  return titles
}

function unread(result: ResultItem): ResultItem {
  const read = Object.keys(RESULT_FIELDS).filter(field => RESULT_FIELDS[field as keyof typeof RESULT_FIELDS] === 'read')
  return Object.fromEntries(Object.entries(result).filter(([field]) => !read.includes(field))) as unknown as ResultItem
}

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
  assert.ok(releases.some(release => release.excluded_kind === 'unreachable_tracker'))
  const parts = results.flatMap(result => result.parts || [])
  assert.deepEqual(
    {
      result: missingFields(RESULT_FIELDS, results),
      release: missingFields(RELEASE_FIELDS, releases),
      part: missingFields(PART_FIELDS, parts),
      seadex_release: missingFields(
        SEADEX_RELEASE_FIELDS,
        parts.flatMap(part => part.seadex_listing?.releases || []),
      ),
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
    {
      result: [],
      release: [],
      part: [],
      seadex_release: [],
      private_source: [],
      bundled_special: [],
      episode_misfit: [],
    },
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
  writeFileSync(RESULTS_FILE, `${readFileSync(RESULTS_FILE, 'utf8')}\n`)
  const reloaded = currentResults().results
  assert.notEqual(reloaded, added, 'the results were read back from the file')
  assert.deepEqual(reloaded, added)
})
