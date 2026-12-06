import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pickPart } from '../server/part-pick.js'
import { DEFAULT_ASSESSMENT, type AssessmentSettings } from '../server/assessment.js'
import type { LayoutPart } from '../server/season-layout.js'
import type { ReleaseCandidate, ReleasePreferences } from '../server/types.js'
import type { TrackerMode } from '../shared/contracts.js'
import { DEFAULT_RELEASE_PREFERENCES, unreachableTrackerReason } from '../shared/settings.js'
import { pickedPart, pickWhole } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'

const GB = 1024 ** 3
let created = 0
/** Every release gets its own valid torrent hash. */
const nextHash = () => '0123456789abcdef'[created++ % 16].repeat(40)

/** A twelve-episode release SeaDex marks as best, whose episodes all have the given size. */
function release(group: string, episodeGb: number, extra: Partial<ReleaseCandidate> = {}): ReleaseCandidate {
  return {
    releaseGroup: group,
    tracker: 'Nyaa',
    quality: '1080p Blu-ray',
    tags: [],
    size: Math.round(episodeGb * GB) * 12,
    file_count: 12,
    info_hashes: [nextHash()],
    is_best: true,
    ...extra,
  }
}
/** A release on a private tracker: SeaDex withholds its torrent hash. */
const privateRelease = (group: string, episodeGb: number, tracker = 'AB', extra: Partial<ReleaseCandidate> = {}) =>
  release(group, episodeGb, { tracker, info_hashes: ['<redacted>'], ...extra })

const settings = (
  trackers: TrackerMode,
  preferences: Partial<ReleasePreferences> = {},
  coveredTrackers?: string[],
): Partial<AssessmentSettings> => ({
  trackers,
  preferences: { ...DEFAULT_RELEASE_PREFERENCES, ...preferences },
  ...(coveredTrackers ? { coveredTrackers } : {}),
})

/** Each release row's kind, group, whether it is the target and why it is excluded. */
const marked = (releases: ReleaseCandidate[], options: Parameters<typeof pickWhole>[2]) =>
  pickedPart(pickWhole(releases, 12, options))
    .rows()
    .map(row => [row.kind, row.releaseGroup, row.target === true, row.excluded_by])

test("the default preferences target SeaDex's own pick: the largest best release", () => {
  const remux = release('Remux', 6)
  const encode = release('Encode', 1.5)
  const pick = pickedPart(pickWhole([encode, remux], 12, { settings: settings('private') }))
  assert.equal(pick.outcome, 'listed')
  assert.equal(pick.target, remux)
  assert.deepEqual(pick.alternatives, [encode])
  assert.deepEqual(
    pick.rows().map(row => [row.kind, row.releaseGroup, row.target === true, row.url]),
    [
      ['best', 'Remux', true, 'https://seadex.moe/1/'],
      ['best', 'Encode', false, 'https://seadex.moe/1/'],
    ],
  )
})

test('the smallest release can be targeted instead, and an unknown size never wins', () => {
  const unknown = release('Unknown', 0)
  const target = pickedPart(
    pickWhole([release('Remux', 6), release('Encode', 1.5), unknown], 12, {
      settings: settings('private', { size: 'smallest' }),
    }),
  ).target
  assert.equal(target.releaseGroup, 'Encode')
})

test('a size limit excludes the releases over it, and a movie has no per-episode limit', () => {
  const remux = release('Remux', 6)
  const encode = release('Encode', 1.5)
  const limited = settings('private', { max_episode_gb: 4 })
  assert.deepEqual(marked([remux, encode], { settings: limited }), [
    ['best', 'Encode', true, undefined],
    ['best', 'Remux', false, 'Over 4 GB per episode'],
  ])
  assert.deepEqual(marked([remux, encode], { settings: limited, season: 0 }), [
    ['best', 'Remux', true, undefined],
    ['best', 'Encode', false, undefined],
  ])
})

test("SeaDex's best flag decides the target before the episode count", () => {
  const ttga = release('TTGA', 1, { file_count: 14 })
  const yurasuka = release('YURASUKA', 1, { file_count: 13, is_best: false })
  assert.deepEqual(
    pickedPart(pickWhole([ttga, yurasuka], 13, { settings: settings('private') }))
      .rows()
      .map(row => [row.kind, row.releaseGroup]),
    [
      ['best', 'TTGA'],
      ['alt', 'YURASUKA'],
    ],
  )
})

test("copies of one release on several trackers are listed once, as the copy with a torrent, and a group's other releases stay", () => {
  const flugel = release('Flugel', 1)
  const flugelOnAB = privateRelease('Flugel', 1, 'AB', { is_best: false })
  const other = release('Okay-Subs', 1, { is_best: false })
  const rows = pickedPart(pickWhole([flugel, flugelOnAB, other], 12, { settings: settings('private') })).rows()
  assert.deepEqual(
    rows.map(row => [row.releaseGroup, row.tracker]),
    [
      ['Flugel', 'Nyaa'],
      ['Okay-Subs', 'Nyaa'],
    ],
  )

  const bestOnAB = privateRelease('Bunny-Apocalypse', 1)
  const publicCopy = release('Bunny-Apocalypse', 1, { is_best: false })
  const listed = pickedPart(pickWhole([bestOnAB, publicCopy], 12, { settings: settings('private') }))
  assert.equal(listed.target, bestOnAB)
  assert.deepEqual(
    listed.rows().map(row => [row.tracker, row.target === true]),
    [['Nyaa', true]],
  )
})

test('a release row keeps the files of every torrent of the release', () => {
  const files = [
    { name: 'Show.S01E01.mkv', length: 100 },
    { name: 'Show.S01E02.mkv', length: 200 },
  ]
  const hash = 'a'.repeat(40)
  const torrentFiles = [{ hash, files }]
  const selection = release('Group', 1, {
    info_hashes: [hash],
    source_files: files,
    torrent_files: torrentFiles,
    selected_files: [files[0].name],
    file_count: 1,
  })
  const [row] = pickedPart(pickWhole([selection], 1)).rows()
  assert.deepEqual(row.torrent_files, torrentFiles)
  assert.deepEqual(row.selected_files, [files[0].name])
})

test('public-tracker mode leaves out a private release, unless the library holds it, and never targets it', () => {
  const vault = privateRelease('Vault', 7)
  const encode = release('Encode', 1.5)
  assert.deepEqual(pickWhole([vault], 12, { settings: settings('public') }), {
    picked: false,
    label: null,
    outcome: 'private_only',
    url: 'https://seadex.moe/1/',
  })
  assert.deepEqual(marked([vault, encode], { settings: settings('public') }), [['best', 'Encode', true, undefined]])
  assert.deepEqual(marked([vault, encode], { settings: settings('public'), owned: ['Vault'] }), [
    ['best', 'Encode', true, undefined],
    ['best', 'Vault', false, undefined],
  ])
  const ownedOnly = pickedPart(pickWhole([vault], 12, { settings: settings('public'), owned: ['Vault'] }))
  assert.equal(ownedOnly.target, vault)
  assert.equal(ownedOnly.settled, true)
  assert.deepEqual(
    ownedOnly.rows().map(row => [row.releaseGroup, row.target === true]),
    [['Vault', false]],
  )
})

test('reachable mode gives an unreachable target way to a release that can be fetched, which keeps its kind', () => {
  const vault = privateRelease('Vault', 7)
  const mini = release('Mini', 1, { is_best: false })
  const bigger = release('Bigger', 3, { is_best: false })
  const pick = pickedPart(pickWhole([vault, mini, bigger], 12, { settings: settings('reachable', {}, []) }))
  assert.equal(pick.target.releaseGroup, 'Bigger')
  assert.deepEqual(
    pick.rows().map(row => [row.kind, row.releaseGroup, row.target === true, row.excluded_by]),
    [
      ['alt', 'Bigger', true, undefined],
      ['best', 'Vault', false, unreachableTrackerReason('AB')],
      ['alt', 'Mini', false, undefined],
    ],
  )
  // Prowlarr reaching the tracker keeps the target, and with nothing else to fetch the target stays too.
  assert.equal(
    pickedPart(pickWhole([vault, mini, bigger], 12, { settings: settings('reachable', {}, ['AB']) })).target,
    vault,
  )
  assert.equal(pickedPart(pickWhole([vault], 12, { settings: settings('reachable', {}, []) })).target, vault)
})

test("a part whose releases are all excluded lists SeaDex's own pick, and is outside preferences unless the library settles it", () => {
  const remux = release('Remux', 6)
  const encode = release('Encode', 1.5)
  const ignoreBoth = settings('private', { ignored_groups: ['Remux', 'Encode'] })
  const blocked = pickedPart(pickWhole([remux, encode], 12, { settings: ignoreBoth }))
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.target.releaseGroup, 'Remux')
  assert.equal(blocked.outcome, 'outside_preferences')
  assert.equal(blocked.settled, false)
  assert.ok(blocked.rows().every(row => !row.target && row.excluded_by === 'Ignored release group'))

  const settled = pickedPart(pickWhole([remux, encode], 12, { settings: ignoreBoth, owned: ['Remux'] }))
  assert.equal(settled.blocked, true)
  assert.equal(settled.settled, true)
  assert.equal(settled.outcome, 'listed')
})

test('a part keeps its upgrade when its releases are excluded for their episode numbering', () => {
  const misfit = release('Remux', 6, { episode_misfit: { release_episodes: 26, series_episodes: 12 } })
  const pick = pickedPart(pickWhole([misfit], 12, { settings: settings('private') }))
  assert.equal(pick.blocked, true)
  assert.equal(pick.outcome, 'listed')
  assert.equal(pick.rows()[0].excluded_kind, 'episode_order')
})

test('a part SeaDex offers nothing to pick from says why', () => {
  const part: LayoutPart = {
    label: 'Cour 2',
    id: 7,
    anilistEpisodes: 12,
    episodeCount: 12,
    anchor: { season: 1, episodes: [] },
    titles: [],
    ownership: { owned: [], have: [], size: 0 },
  }
  const season = { season: 1, wholeSeason: false, settings: DEFAULT_ASSESSMENT }
  const entry = seadexEntry([release('Remux', 6)], { url: 'https://seadex.moe/7/' })
  assert.deepEqual(pickPart(part, undefined, [], season), { picked: false, label: 'Cour 2', outcome: 'not_listed' })
  assert.deepEqual(pickPart(part, seadexEntry([], { url: 'https://seadex.moe/7/' }), [], season), {
    picked: false,
    label: 'Cour 2',
    outcome: 'no_releases',
    url: 'https://seadex.moe/7/',
  })
  assert.deepEqual(pickPart(part, entry, [], season), {
    picked: false,
    label: 'Cour 2',
    outcome: 'none_in_scope',
    url: 'https://seadex.moe/7/',
  })
})
