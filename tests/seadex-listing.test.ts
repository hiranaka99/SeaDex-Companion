import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ignoreTargets } from '../shared/ignore-targets.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import { normalizeResults } from '../server/result-model.js'
import { libraryResult } from '../server/results-view.js'
import { compareScans } from '../server/scan-comparison.js'
import { listingChanges } from '../server/seadex-listing.js'
import type { Release, ReleasePreferences, ResultItem, TrackerMode } from '../shared/contracts.js'
import type { ReleaseCandidate, SonarrEpisode } from '../server/types.js'
import { assessedSeason, assessTitle } from './support/assessment.js'
import { seasonResult, withoutComparedFields } from './support/results.js'
import { seadexEntry } from './support/seadex-entry.js'
import type { CountedSeason } from './support/library-items.js'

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

function holding(pick: (episode: number) => ReleaseCandidate | undefined, episodes = EPISODES): CountedSeason {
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
  local: CountedSeason,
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
  { ignored_groups: ['Vault'] },
  { ignored_groups: ['Large'] },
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
const inSonarr = (episodes: number[], special: boolean, absolute = 12): SonarrEpisode[] => [
  ...episodes.map(episode => ({ season: 1, episode, absolute: episode })),
  ...(special ? [{ season: 0, episode: 1, absolute, title: 'OVA' }] : []),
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

const batchFiles = batch.source_files!
const privateCopy = (files: { name: string; length: number }[], changes: Partial<ReleaseCandidate> = {}) =>
  candidate('Batch', 'f', 3, EPISODES, {
    ...upload('f', files),
    ...onPrivateTracker,
    private_sources: [{ id: `files:${'f'.repeat(40)}`, files }],
    ...changes,
  })
const otherFinale = [...batchFiles.slice(0, 11), { ...batchFiles[11], length: batchFiles[11].length + 5000 }]
const batchWithSpecial = candidate('Batch', 'b', 3, EPISODES, upload('b', [...batchFiles, SPECIAL]))
const twoSeasons = Array.from({ length: 24 }, (_, index) => ({
  name: `Show - S01E${String(index + 1).padStart(2, '0')}.mkv`,
  length: 3 * GB + index + 1,
}))
const SEVERAL_UPLOADS: Record<string, ReleaseCandidate[][]> = {
  'two uploads that differ in one episode': [[batch, candidate('Batch', 'c', 3, EPISODES, upload('c', otherFinale))]],
  'two uploads, the first without the last episode': [
    [candidate('Batch', 'd', 3, numbers(1, 11), upload('d', batchFiles.slice(0, 11))), batch],
  ],
  'two parts sharing a batch and the same batch with a special': [
    [batch, batchWithSpecial],
    [batch, batchWithSpecial],
  ],
  'a private copy without the last episode': [[batch, privateCopy(batchFiles.slice(0, 11))]],
  'a private copy with a special': [[batch, privateCopy([...batchFiles, SPECIAL])]],
  'a public copy without the last episode': [
    [privateCopy(batchFiles), candidate('Batch', 'd', 3, numbers(1, 11), upload('d', batchFiles.slice(0, 11)))],
  ],
}

const edits = (before: ReleaseCandidate[], after: ReleaseCandidate[], trackers: TrackerMode = 'private') => {
  const [previous, current] = [before, after].map(releases =>
    assess(
      [releases],
      holding(() => undefined),
      {},
      trackers,
      inSonarr(EPISODES, false),
    ),
  )
  const [season] = compareScans([previous], [current], { publicOnly: trackers === 'public' }).seasons
  return season.releaseChanges.map(change => change.description)
}

const weekly = candidate('Weekly', '9', 1)
const CREDITLESS = { name: 'Show - NCOP.mkv', length: 1000 }
const EXTENDED = { name: 'Show - S01E12 (Extended).mkv', length: 2 * GB }
const renamed = batchFiles.map(({ length }, index) => ({ name: `[Batch] Other Name - ${index + 13}.mkv`, length }))
const unnumbered = ['A', 'B', 'C'].map((letter, index) => ({ name: `Show ${letter}.mkv`, length: GB + index }))
const COPIES: Record<string, { files: { name: string; length: number }[]; copy: typeof batchFiles; listed: string[] }> =
  {
    'the same files': { files: batchFiles, copy: batchFiles, listed: ['Batch (Nyaa)'] },
    'the same files under other numbers': { files: batchFiles, copy: renamed, listed: ['Batch (Nyaa)'] },
    'a creditless opening more': {
      files: batchFiles,
      copy: [...batchFiles, CREDITLESS],
      listed: ['Batch (Nyaa)'],
    },
    'a creditless opening less': {
      files: [...batchFiles, CREDITLESS],
      copy: batchFiles,
      listed: ['Batch (Nyaa)'],
    },
    'a bundled special more': { files: batchFiles, copy: [...batchFiles, SPECIAL], listed: ['Batch (Nyaa)'] },
    'another cut of an episode more': { files: batchFiles, copy: [...batchFiles, EXTENDED], listed: ['Batch (Nyaa)'] },
    'an episode less': {
      files: batchFiles,
      copy: batchFiles.slice(0, 11),
      listed: ['Batch (Nyaa)', 'Batch (AB)'],
    },
    'another season more': {
      files: batchFiles,
      copy: [
        ...batchFiles,
        ...batchFiles.map(({ name, length }) => ({ name: name.replace('S01', 'S02'), length: length + 100 })),
      ],
      listed: ['Batch (Nyaa)', 'Batch (AB)'],
    },
    'another encode of an episode': { files: batchFiles, copy: otherFinale, listed: ['Batch (Nyaa)', 'Batch (AB)'] },
    'files whose episodes cannot be read, one less': {
      files: unnumbered,
      copy: unnumbered.slice(0, 2),
      listed: ['Batch (Nyaa)', 'Batch (AB)'],
    },
    'another special, neither copy with an episode': {
      files: [SPECIAL],
      copy: [SPECIAL, { name: 'Show - S00E02 - OVA.mkv', length: GB }],
      listed: ['Batch (Nyaa)', 'Batch (AB)'],
    },
    'a creditless opening more, neither copy with an episode': {
      files: [SPECIAL],
      copy: [SPECIAL, CREDITLESS],
      listed: ['Batch (Nyaa)'],
    },
    'the same files whose episodes cannot be read': {
      files: unnumbered,
      copy: unnumbered,
      listed: ['Batch (Nyaa)'],
    },
  }

for (const [difference, { files, copy, listed }] of Object.entries(COPIES))
  test(`a release SeaDex adds on two trackers, the private copy with ${difference}, is listed ${listed.length === 1 ? 'once' : 'twice'}`, () => {
    const uploaded = candidate('Batch', 'a', 3, EPISODES, { ...upload('a', files), is_best: false })
    const alternative = privateCopy(copy, { is_best: false })
    const expected = listed.map(name => `New alternative: ${name}`)
    for (const added of [
      [uploaded, alternative],
      [alternative, uploaded],
    ])
      assert.deepEqual(
        edits([weekly], [weekly, ...added])
          .map(line => line.split(' · ')[0])
          .sort(),
        expected.sort(),
      )
  })

test('settings change nothing between two saved listings, and SeaDex moving a mark in between is reported', () => {
  const catalog = SEVERAL_UPLOADS['a private copy without the last episode']
  const settings = (['public', 'private', 'reachable'] as const).flatMap(trackers =>
    [...PREFERENCES, { ignored_groups: ['Batch'] }].map(preferences => ({ trackers, preferences })),
  )
  const scan = (releases: ReleaseCandidate[], { trackers, preferences }: (typeof settings)[number]) =>
    assess(
      [releases],
      holding(() => releases[0]),
      preferences,
      trackers,
    )
  const compare = (previous: ResultItem, current: ResultItem) =>
    compareScans([previous], [current], { settingsChanged: true, publicOnly: true }).seasons[0].releaseChanges
  const marked = (best: boolean) => [weekly, { ...batch, is_best: best }]
  const scans = settings.map(setting => ({
    unchanged: scan(catalog[0], setting),
    best: scan(marked(true), setting),
    alternative: scan(marked(false), setting),
  }))
  for (const before of scans)
    for (const after of scans) {
      assert.deepEqual(compare(before.unchanged, after.unchanged), [])
      assert.deepEqual(
        compare(before.best, after.alternative).map(change => change.description),
        ['Best release changed: Batch, Weekly → Weekly', 'Now an alternative: Batch (Nyaa)'],
      )
    }
})

test('holding the private copy of a release excluded for its episode order removes nothing from SeaDex', () => {
  const catalog = [[candidate('Batch', 'a', 3, EPISODES, upload('a', twoSeasons)), privateCopy(batchFiles), weekly]]
  const [previous, current] = [undefined, catalog[0][1]].map(held =>
    assess(
      catalog,
      holding(() => held),
      {},
      'public',
      inSonarr(EPISODES, false),
    ),
  )
  const rows = ({ releases }: ResultItem) =>
    releases.filter(row => row.releaseGroup === 'Batch').map(row => [row.tracker, row.excluded_kind])
  assert.deepEqual([rows(previous), rows(current)], [[['Nyaa', 'episode_order']], [['AB', undefined]]])
  const changes = (from: ResultItem, to: ResultItem) =>
    compareScans([from], [to], { publicOnly: true }).seasons[0].releaseChanges
  assert.deepEqual([changes(previous, current), changes(current, previous)], [[], []])
})

test('a part stays as available as SeaDex makes it when the library takes its private release', () => {
  const firstHalf = candidate('Batch', 'a', 3, EPISODES, upload('a', batchFiles.slice(0, 6)))
  const secondHalf = privateCopy(batchFiles.slice(6))
  const catalogs = {
    'its public release holds only another part': [[firstHalf], [firstHalf, secondHalf]],
    'its public copy does not fit the episode order': [
      [candidate('Batch', 'a', 3, EPISODES, upload('a', twoSeasons)), privateCopy(batchFiles)],
    ],
    'it has private releases only': [[privateCopy(batchFiles)]],
  }
  for (const [reason, catalog] of Object.entries(catalogs)) {
    const seasons = [undefined, batch].map(held =>
      assess(
        catalog,
        holding(() => held),
        {},
        'public',
        inSonarr(EPISODES, false),
      ),
    )
    for (const [from, to] of [seasons, seasons.toReversed()])
      assert.deepEqual(compareScans([from], [to], { publicOnly: true }).seasons[0].releaseChanges, [], reason)
  }
})

test('every edit SeaDex makes is reported', () => {
  const remux = candidate('Remux', '7', 5, EPISODES, { is_best: false })
  const otherSeason = [{ name: 'Show - S02E01.mkv', length: GB }]
  const cases: [string, ReleaseCandidate[], string[]][] = [
    [
      'added',
      [batch, remux, candidate('Other', '8', 2, EPISODES, { is_best: false })],
      ['New alternative: Other (Nyaa) · 1080p'],
    ],
    [
      'added for another season',
      [batch, remux, candidate('Other', '8', 2, EPISODES, { ...upload('8', otherSeason), is_best: false })],
      ['New alternative: Other (Nyaa) · 1080p'],
    ],
    ['removed', [batch], ['Alternative removed: Remux (Nyaa)']],
    ['marked', [batch, { ...remux, is_best: true }], ['Best release changed: Batch → Batch, Remux']],
    [
      'uploaded again',
      [{ ...batch, ...upload('c', [...batchFiles, CREDITLESS]) }, remux],
      ['Batch (Nyaa) · Torrent changed; Release size changed'],
    ],
    [
      'tagged',
      [{ ...batch, tags: ['VFR'], dual_audio: true, quality: '720p' }, remux],
      ['Batch (Nyaa) · Quality: 1080p → 720p; Tags: None → vfr; Dual audio: Yes'],
    ],
  ]
  for (const trackers of ['private', 'public'] as const)
    for (const [edit, after, expected] of cases)
      assert.deepEqual(edits([batch, remux], after, trackers), expected, edit)
})

test('a best mark that moves between two releases of one group is reported with the sizes that tell them apart', () => {
  const remux = candidate('BlackRose', '7', 5)
  const encode = candidate('BlackRose', '8', 2)
  const alternative = (listed: ReleaseCandidate) => ({ ...listed, is_best: false })
  const [remuxName, encodeName] = ['BlackRose (Nyaa) · 60.0 GB', 'BlackRose (Nyaa) · 24.0 GB']
  assert.deepEqual(edits([remux, alternative(encode)], [alternative(remux), encode]), [
    `Now an alternative: ${remuxName}`,
    `New best release: ${encodeName}`,
  ])
  assert.deepEqual(edits([remux, alternative(encode)], [remux, encode]), [`New best release: ${encodeName}`])
  assert.deepEqual(edits([remux, encode], [remux, alternative(encode)]), [`Now an alternative: ${encodeName}`])
  assert.deepEqual(edits([batch, remux, alternative(encode)], [alternative(batch), remux, encode]), [
    'Best release changed: Batch, BlackRose → BlackRose',
    'Now an alternative: Batch (Nyaa)',
    `New best release: ${encodeName}`,
  ])
  const copy = privateCopy(encode.source_files!, { releaseGroup: 'BlackRose', is_best: false })
  assert.deepEqual(edits([remux, copy], [alternative(remux), { ...copy, is_best: true }]), [
    'Now an alternative: BlackRose (Nyaa)',
    'New best release: BlackRose (AB)',
  ])
})

test('a quality earlier versions could not read is no edit by SeaDex once it is read', () => {
  const unread = (quality: string) => [{ ...batch, quality }]
  assert.deepEqual(edits(unread('?'), unread('1080p')), [])
  assert.deepEqual(edits(unread('? Blu-ray'), unread('1080p Blu-ray')), [])
  assert.deepEqual(edits(unread('?'), [{ ...batch, quality: '1080p', tags: ['VFR'] }]), [
    'Batch (Nyaa) · Tags: None → vfr',
  ])
})

test('a private release SeaDex edits is reported outside public-tracker mode only', () => {
  const vault = privateCopy(batchFiles, { releaseGroup: 'Vault', is_best: false })
  for (const [before, after] of [
    [[batch], [batch, vault]],
    [[batch, vault], [batch]],
    [
      [batch, vault],
      [batch, { ...vault, tags: ['VFR'] }],
    ],
  ]) {
    assert.equal(edits(before, after).length, 1)
    assert.deepEqual(edits(before, after, 'public'), [])
  }
})

test('notes SeaDex edits are read from the saved listing', () => {
  const scan = (notes: string, held: ReleaseCandidate | undefined, listed = batch) => {
    const [result] = assessTitle({
      item: { arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: holding(() => held) } },
      chain: [{ season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 12 }], episodeCount: 12 }],
      catalog: new Map([[42, seadexEntry([listed], { notes })]]),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    })
    return result
  }
  const [season] = compareScans([scan('Take Batch', undefined)], [scan('Take Weekly', batch)]).seasons
  assert.deepEqual(
    season.releaseChanges.map(change => change.note_change),
    [{ previous: 'Take Batch', next: 'Take Weekly' }],
  )
  assert.deepEqual(compareScans([scan('Same', undefined)], [scan('Same', batch)]).seasons[0].releaseChanges, [])
  const vault = privateCopy(batchFiles)
  const added = compareScans([scan('', undefined, vault)], [scan('Take Batch', batch, vault)], { publicOnly: true })
  assert.deepEqual(
    added.seasons[0].releaseChanges.map(change => change.note_change),
    [{ previous: null, next: 'Take Batch' }],
    'public-tracker mode reports the notes of a part with private releases only',
  )
})

test('a season saved without a listing is compared by its release rows, as is the scan after it', () => {
  const catalog = SEVERAL_UPLOADS['a private copy without the last episode']
  const [before, after] = [numbers(1, 11), EPISODES].map(episodes =>
    assess(
      catalog,
      holding(() => undefined, episodes),
      {},
      'private',
      inSonarr(episodes, false),
    ),
  )
  const changes = (previous: ResultItem, current: ResultItem) =>
    compareScans(normalizeResults(JSON.parse(JSON.stringify([previous]))), [current]).seasons[0].releaseChanges.map(
      change => change.description,
    )
  assert.deepEqual(changes(before, after), [])
  for (const [previous, current] of [
    [withoutComparedFields(before), after],
    [before, withoutComparedFields(after)],
    [withoutComparedFields(before), withoutComparedFields(after)],
  ])
    assert.deepEqual(changes(previous, current), ['New best release: Batch (AB) · 1080p'])
})

test('a movie is compared by the uploads SeaDex lists, whatever file the library holds', () => {
  const film = { name: 'Movie (2020).mkv', length: 30 * GB }
  const uploaded = candidate('Film', 'a', 30, EPISODES, upload('a', [film]))
  const copy = privateCopy([film], { releaseGroup: 'Film' })
  const scan = (releases: ReleaseCandidate[], held: boolean) =>
    assessTitle({
      item: {
        arr: 'Radarr',
        id: 5,
        title: 'Movie',
        seasons: { 0: held ? { groups: ['Film'], size: film.length } : { groups: [], size: 0 } },
      },
      chain: [{ season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 1 }] }],
      catalog: new Map([[42, seadexEntry(releases)]]),
      libraryKey: 'Radarr:item5',
      arrUrl: null,
    })
  const changes = (from: ResultItem[], to: ResultItem[]) =>
    compareScans(from, to).seasons[0].releaseChanges.map(change => change.description)
  assert.deepEqual(changes(scan([uploaded, copy], false), scan([uploaded, copy], true)), [])
  assert.deepEqual(changes(scan([], false), scan([uploaded, copy], false)).slice(0, 1), ['New best release: Film'])
  assert.deepEqual(changes(scan([uploaded], false), scan([uploaded, copy], false)), [])
})

test('a library that lost its release is reported in the scan that finds the episode two uploads differ in', () => {
  for (const [catalogName, catalog] of Object.entries(SEVERAL_UPLOADS)) {
    const held = catalog[0].find(release => release.source_files!.length >= 12)
    const scan = (release: ReleaseCandidate | undefined, episodes: number[], special: boolean) => [
      assess(
        catalog,
        holding(() => release, episodes),
        {},
        'private',
        inSonarr(episodes, special, 3),
      ),
    ]
    const [season] = compareScans(scan(held, numbers(1, 11), false), scan(undefined, EPISODES, true)).seasons
    assert.equal(season.regression?.description, 'Your files changed: Batch → Weekly', catalogName)
  }
})

test('a best group replaced by one listed on two trackers with different episodes is still one replacement', () => {
  const [previous, current] = [[weekly], [privateCopy(batchFiles.slice(0, 11)), batch]].map(releases =>
    assess(
      [releases],
      holding(() => undefined),
      {},
      'private',
    ),
  )
  const changes = (from: ResultItem, to: ResultItem) => compareScans([from], [to]).seasons[0].releaseChanges
  assert.deepEqual(changes(previous, current), [
    {
      kind: 'best',
      part: '',
      release_replacement: { previous: 'Weekly (Nyaa)', next: 'Batch (Nyaa)' },
      description: 'Best release changed: Weekly → Batch',
    },
  ])
  assert.deepEqual(changes(current, previous)[0].release_replacement, {
    previous: 'Batch (Nyaa)',
    next: 'Weekly (Nyaa)',
  })
  const twoEncodes = assess(
    [[batch, SEVERAL_UPLOADS['two uploads that differ in one episode'][0][1]]],
    holding(() => undefined),
    {},
    'private',
  )
  assert.equal(
    changes(previous, twoEncodes)[0].release_replacement,
    undefined,
    'neither of two uploads on one tracker stands for the group',
  )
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

const withoutListedSize = (result: ResultItem) => ({
  ...withoutComparedFields(result),
  releases: result.releases.map(({ listed_size: _listed, ...row }) => row),
})

for (const [catalogName, catalog] of Object.entries(EPISODE_CATALOGS))
  test(`${catalogName}: results saved without a listed size report no SeaDex change in the next scan`, () => {
    for (const pick of [() => undefined, (episode: number) => (episode > 6 ? undefined : catalog[0][0])]) {
      const before = assess(catalog, holding(pick, numbers(1, 11)), {}, 'private', inSonarr(numbers(1, 11), false))
      const after = assess(catalog, holding(pick), {}, 'private', inSonarr(EPISODES, true))
      const previous = normalizeResults(JSON.parse(JSON.stringify([withoutListedSize(before)])))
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
