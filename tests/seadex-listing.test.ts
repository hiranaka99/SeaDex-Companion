import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ignoreTargets } from '../shared/ignore-targets.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import { normalizeResults } from '../server/result-model.js'
import { libraryResult } from '../server/results-view.js'
import { compareScans } from '../server/scan-comparison.js'
import { listingChanges } from '../server/seadex-listing.js'
import type { Release, ReleasePreferences, ResultItem, TrackerMode } from '../shared/contracts.js'
import type { LocalSeason, ReleaseCandidate, SonarrEpisode } from '../server/types.js'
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

function holding(pick: (episode: number) => ReleaseCandidate | undefined, episodes = EPISODES): LocalSeason {
  const files = episodes.map(episode => {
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
    episode_numbers: episodes,
    episode_count: episodes.length,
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
  episodes?: SonarrEpisode[],
): ResultItem {
  const parts = catalog.map((_, index) => ({ id: 42 + index, episodeCount: 12 / catalog.length }))
  const results = assessTitle({
    item: { arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: local }, ...(episodes ? { episodes } : {}) },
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

const SPECIAL = { name: 'Show - S00E01 - OVA.mkv', length: GB / 2 }
const upload = (hash: string, files: { name: string; length: number }[]) => ({
  size: files.reduce((sum, file) => sum + file.length, 0),
  file_count: files.length,
  info_hashes: [hash.repeat(40)],
  source_files: files,
  torrent_files: [{ hash: hash.repeat(40), files }],
})
const withSpecial = candidate('Batch', 'a', 3, EPISODES, upload('a', [...batch.source_files!, SPECIAL]))
const inTwoTorrents: ReleaseCandidate = {
  ...withSpecial,
  info_hashes: ['a'.repeat(40), 'b'.repeat(40)],
  torrent_files: [
    { hash: 'a'.repeat(40), files: batch.source_files!.slice(0, 11) },
    { hash: 'b'.repeat(40), files: [...batch.source_files!.slice(11), SPECIAL] },
  ],
}
const EPISODE_CATALOGS: Record<string, ReleaseCandidate[][]> = {
  'a batch with a special': [[withSpecial]],
  'a batch in two torrents': [[inTwoTorrents]],
  'a private batch with a special': [
    [
      {
        ...withSpecial,
        ...onPrivateTracker,
        private_sources: [{ id: `files:${'e'.repeat(40)}`, files: withSpecial.source_files! }],
      },
    ],
  ],
  'two parts sharing a batch with a special': [[withSpecial], [withSpecial]],
}
const inSonarr = (episodes: number[], special: boolean): SonarrEpisode[] => [
  ...episodes.map(episode => ({ season: 1, episode, absolute: episode })),
  ...(special ? [{ season: 0, episode: 1, absolute: 12, title: 'OVA' }] : []),
]

for (const [catalogName, catalog] of Object.entries(EPISODE_CATALOGS))
  test(`${catalogName}: episodes and specials Sonarr adds or removes change nothing SeaDex lists`, () => {
    const holds: Record<string, (episode: number) => ReleaseCandidate | undefined> = {
      nothing: () => undefined,
      everything: () => catalog[0][0],
      'some episodes': episode => (episode > 6 ? undefined : catalog[0][0]),
    }
    for (const [held, pick] of Object.entries(holds)) {
      const seasons = [numbers(1, 11), EPISODES].flatMap(episodes =>
        [false, true].map(special =>
          assess(catalog, holding(pick, episodes), {}, 'private', inSonarr(episodes, special)),
        ),
      )
      for (const previous of seasons) {
        for (const current of seasons)
          assert.deepEqual(compareScans([previous], [current]).seasons[0].releaseChanges, [], `holding ${held}`)
        for (const read of [previous, libraryResult(previous)])
          assert.deepEqual(ignoreTargets(read, ''), ignoreTargets(seasons[0], ''), `holding ${held}`)
      }
    }
  })

test('a library that lost its release is reported in the scan that finds a new bundled special', () => {
  const scan = (release: ReleaseCandidate | undefined, special: boolean, listed = withSpecial) => [
    assess(
      [[listed]],
      holding(() => release),
      {},
      'private',
      inSonarr(EPISODES, special),
    ),
  ]
  const [season] = compareScans(scan(withSpecial, false), scan(undefined, true)).seasons
  assert.deepEqual(season.releaseChanges, [])
  assert.equal(season.regression?.description, 'Your files changed: Batch → Weekly')

  const files = [...withSpecial.source_files!, { name: 'Show - NCOP.mkv', length: 1000 }]
  const edited = { ...withSpecial, ...upload('c', files) }
  const [changed] = compareScans(scan(withSpecial, false), scan(undefined, true, edited)).seasons
  assert.deepEqual(
    changed.releaseChanges.map(change => change.description),
    ['Batch (Nyaa) · Torrent changed; Release size changed'],
  )
  assert.equal(changed.regression, null, 'a real SeaDex change explains the season')
})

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
  const hashes = ['a'.repeat(40), 'b'.repeat(40)]
  const listed = release('Best', { size: 900, info_hashes: hashes })
  const narrowed = release('Best', {
    listed_size: 900,
    selected_files: ['01.mkv'],
    torrent_files: hashes.map(hash => ({ hash, files: [] })),
    episode_selection: {
      covered: [1, 2],
      held: [2],
      target: [1, 2],
      wanted: [1],
      scope: 'narrowed',
    },
  })
  assert.deepEqual(describe([listed], [narrowed]), [])
  assert.deepEqual(describe([narrowed], [{ ...listed, size: 950, info_hashes: ['c'.repeat(40)] }]), [
    'Best (Nyaa) · Torrent changed; Release size changed',
  ])
})

/** The shape 3.6.2 saved: SeaDex's own size and torrents only on a narrowed selection. */
const savedBefore = (result: ResultItem) => ({
  ...result,
  releases: result.releases.map(({ listed_size: _listed, ...row }) => row),
})

for (const [catalogName, catalog] of Object.entries(EPISODE_CATALOGS))
  test(`${catalogName}: results saved without a listed size report no SeaDex change in the next scan`, () => {
    for (const pick of [() => undefined, (episode: number) => (episode > 6 ? undefined : catalog[0][0])]) {
      const before = assess(catalog, holding(pick, numbers(1, 11)), {}, 'private', inSonarr(numbers(1, 11), false))
      const after = assess(catalog, holding(pick), {}, 'private', inSonarr(EPISODES, true))
      const previous = normalizeResults(JSON.parse(JSON.stringify([savedBefore(before)])))
      assert.deepEqual(compareScans(previous, [after]).seasons[0].releaseChanges, [])
    }
  })

test('the listed size of a saved release is read from the best record of it', () => {
  const files = (length: number) => [{ name: '01.mkv', length }]
  const selection = { covered: [1, 2], held: [2], target: [1, 2], wanted: [1], scope: 'narrowed', listed_size: 700 }
  const listedSize = (fields: object) =>
    normalizeResults([seasonResult({ releases: [{ ...release('Best'), ...fields }] })])[0].releases[0].listed_size
  const hash = 'a'.repeat(40)
  const narrowed = { selected_files: ['01.mkv'], episode_selection: selection }
  const privately = { info_hashes: [], private_sources: [{ id: `files:${'c'.repeat(40)}`, files: files(800) }] }
  assert.equal(listedSize({ listed_size: 950, torrent_files: [{ hash, files: files(900) }] }), 950)
  assert.equal(listedSize({ ...narrowed, torrent_files: [{ hash, files: files(900) }] }), 900)
  assert.equal(listedSize(privately), 800)
  assert.equal(listedSize({ ...privately, torrent_files: [{ hash: '<redacted>', files: files(-1) }] }), 800)
  assert.equal(listedSize({ ...narrowed, torrent_files: [{ hash, files: files(-1) }] }), 700)
  assert.equal(listedSize({ torrent_files: [{ hash, files: [] }] }), 100)
  assert.equal(listedSize({}), 100)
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
