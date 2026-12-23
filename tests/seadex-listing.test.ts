import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import { listingChanges } from '../server/seadex-listing.js'
import type { Release, ReleasePreferences, ResultItem, TrackerMode } from '../shared/contracts.js'
import type { LocalSeason, ReleaseCandidate } from '../server/types.js'
import { assessedSeason, assessTitle } from './support/assessment.js'
import { seasonResult } from './support/results.js'
import { seadexEntry } from './support/seadex-entry.js'

const EPISODES = Array.from({ length: 12 }, (_, index) => index + 1)
const GB = 1024 ** 3
const numbers = (from: number, to: number) => EPISODES.slice(from - 1, to)

function candidate(
  group: string,
  hash: string,
  gb: number,
  episodes = EPISODES,
  changes: Partial<ReleaseCandidate> = {},
): ReleaseCandidate {
  const files = episodes.map(episode => ({
    name: `Show - S01E${String(episode).padStart(2, '0')}.mkv`,
    length: gb * GB + episode,
  }))
  return {
    releaseGroup: group,
    tracker: 'Nyaa',
    quality: '1080p',
    tags: [],
    size: files.reduce((sum, file) => sum + file.length, 0),
    file_count: files.length,
    info_hashes: [hash.repeat(40)],
    is_best: true,
    source_files: files,
    torrent_files: [{ hash: hash.repeat(40), files }],
    ...changes,
  }
}
const onPrivateTracker = { tracker: 'AB', info_hashes: ['<redacted>'], torrent_files: undefined }

const batch = candidate('Batch', 'a', 3)
const CATALOGS: Record<string, ReleaseCandidate[][]> = {
  'one part with releases of some episodes': [
    [candidate('Early', 'b', 4, numbers(1, 6)), candidate('Whole', 'c', 1, EPISODES, { is_best: false })],
  ],
  'three parts sharing a batch, the last one without releases': [
    [batch, candidate('First', 'd', 2, numbers(1, 4))],
    [batch, candidate('Second', 'e', 5, numbers(5, 8))],
    [],
  ],
  'alternatives only': [
    [
      candidate('Large', 'f', 5, EPISODES, { is_best: false }),
      candidate('Small', '1', 1, EPISODES, { is_best: false }),
    ],
  ],
  'the best release on a private tracker': [
    [
      candidate('Vault', '2', 6, EPISODES, onPrivateTracker),
      candidate('Vault', '2', 5, EPISODES, onPrivateTracker),
      candidate('Large', '3', 4, EPISODES, { is_best: false }),
      candidate('Small', '4', 1, EPISODES, { is_best: false }),
    ],
  ],
}

function holding(pick: (episode: number) => ReleaseCandidate | undefined): LocalSeason {
  const files = EPISODES.map(episode => {
    const release = pick(episode)
    const listed = release?.source_files?.find(file => file.length % GB === episode)
    return listed
      ? { episodes: [episode], group: release!.releaseGroup, size: listed.length }
      : { episodes: [episode], group: 'Weekly', size: episode }
  })
  const byGroup = Map.groupBy(files, file => file.group)
  return {
    groups: [...byGroup.keys()],
    size: files.reduce((sum, file) => sum + file.size, 0),
    episode_numbers: EPISODES,
    episode_count: 12,
    missing_episode_count: 0,
    groups_by_episode: Object.fromEntries(
      [...byGroup].map(([group, held]) => [group, held.flatMap(file => file.episodes)]),
    ),
    sizes_by_episode: Object.fromEntries(files.map(file => [file.episodes[0], file.size])),
    files,
  }
}

function assess(
  catalog: ReleaseCandidate[][],
  local: LocalSeason,
  preferences: Partial<ReleasePreferences>,
  trackers: TrackerMode,
): ResultItem {
  const parts = catalog.map((_, index) => ({ id: 42 + index, episodeCount: 12 / catalog.length }))
  const results = assessTitle({
    item: { arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: local } },
    chain: [{ season: 1, id: 42, ids: parts.map(part => part.id), parts, episodeCount: 12 }],
    catalog: new Map(catalog.map((releases, index) => [42 + index, seadexEntry(releases)])),
    libraryKey: 'Sonarr:item1',
    arrUrl: null,
    settings: { preferences: { ...DEFAULT_RELEASE_PREFERENCES, ...preferences }, verify: true, trackers },
  })
  return assessedSeason(results, 1)
}

const PREFERENCES: Partial<ReleasePreferences>[] = [
  {},
  { size: 'smallest' },
  { accept_alternatives: true, size: 'smallest' },
  { strict: true },
  { max_episode_gb: 2 },
]

for (const [catalogName, catalog] of Object.entries(CATALOGS)) {
  const releases = catalog.flat()
  const libraries = [
    holding(() => undefined),
    ...releases.map(release => holding(() => release)),
    ...releases.map((release, index) => holding(episode => (episode % 2 ? release : releases.at(index - 1)))),
  ]

  test(`${catalogName}: other files in the library change nothing SeaDex lists`, () => {
    for (const trackers of ['public', 'private'] as const)
      for (const preferences of PREFERENCES) {
        const seasons = libraries.map(local => assess(catalog, local, preferences, trackers))
        for (const previous of seasons)
          for (const current of seasons)
            assert.deepEqual(
              listingChanges(previous, current, { publicOnly: trackers === 'public', settingsChanged: false }),
              { changes: [], newBest: [] },
              `${trackers} ${JSON.stringify(preferences)}: ${previous.have.join(', ')} → ${current.have.join(', ')}`,
            )
      }
  })

  test(`${catalogName}: other preferences or another tracker mode change nothing SeaDex lists`, () => {
    for (const local of libraries.slice(0, 3)) {
      const seasons = (['public', 'private'] as const).flatMap(trackers =>
        PREFERENCES.map(preferences => ({ trackers, season: assess(catalog, local, preferences, trackers) })),
      )
      for (const previous of seasons)
        for (const current of seasons)
          assert.deepEqual(
            listingChanges(previous.season, current.season, {
              publicOnly: [previous, current].some(({ trackers }) => trackers === 'public'),
              settingsChanged: true,
            }),
            { changes: [], newBest: [] },
          )
    }
  })
}

const release = (group: string, changes: Partial<Release> = {}): Release => ({
  kind: 'best',
  releaseGroup: group,
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 100,
  info_hashes: ['a'.repeat(40)],
  torrent_available: true,
  ...changes,
})
const describe = (previous: Release[], current: Release[], settingsChanged = false) =>
  listingChanges(seasonResult({ releases: previous }), seasonResult({ releases: current }), {
    publicOnly: false,
    settingsChanged,
  }).changes.map(change => change.description)

test('a selection of files is compared by the size and torrents SeaDex lists', () => {
  const listed = release('Best', { size: 900, info_hashes: ['a'.repeat(40), 'b'.repeat(40)] })
  const narrowed = release('Best', {
    selected_files: ['01.mkv'],
    episode_selection: {
      covered: [1, 2],
      held: [2],
      target: [1, 2],
      wanted: [1],
      scope: 'narrowed',
      listed_size: 900,
      listed_hashes: listed.info_hashes,
    },
  })
  assert.deepEqual(describe([listed], [narrowed]), [])
  assert.deepEqual(describe([narrowed], [{ ...listed, size: 950, info_hashes: ['c'.repeat(40)] }]), [
    'Best (Nyaa) · Torrent changed; Release size changed',
  ])
})

test('private releases of one group are told apart by size, whatever order they are listed in', () => {
  const large = release('Vault', { tracker: 'AB', info_hashes: [], size: 900 })
  const small = release('Vault', { tracker: 'AB', info_hashes: [], size: 300 })
  assert.deepEqual(describe([large, small], [small, large]), [])
  assert.deepEqual(describe([large, small], [{ ...small, size: 350 }, large]), ['Vault (AB) · Release size changed'])
})

test('changed settings leave the other SeaDex changes of the same scan reported', () => {
  const [remux, encode] = [release('Remux'), release('Encode', { kind: 'alt' })]
  const swapped = [release('Encode'), release('Remux', { kind: 'alt' })]
  assert.deepEqual(describe([remux, encode], swapped, true), [])
  assert.deepEqual(describe([remux, encode], swapped), [
    'Best release changed: Remux → Encode',
    'Now an alternative: Remux (Nyaa)',
  ])
  assert.deepEqual(describe([remux, encode], [remux, encode, release('Newer')], true), [
    'Best release changed: Remux → Newer, Remux',
  ])
})
