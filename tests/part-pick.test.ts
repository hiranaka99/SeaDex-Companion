import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pickPart } from '../server/part-pick.js'
import { DEFAULT_ASSESSMENT, type AssessmentSettings } from '../server/assessment.js'
import type { ReleaseCandidate, ReleasePreferences, SeaDexEntry } from '../server/types.js'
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

/** The part pick of a twelve-episode part in private-tracker mode, with the groups the library holds it by. */
const pickWith = (releases: ReleaseCandidate[], preferences: Partial<ReleasePreferences>, owned: string[] = []) =>
  pickedPart(pickWhole(releases, 12, { settings: settings('private', preferences), owned }))
const SMALLEST_ACCEPTED: Partial<ReleasePreferences> = { size: 'smallest', accept_alternatives: true }
const alternative = (group: string, episodeGb: number, extra: Partial<ReleaseCandidate> = {}) =>
  release(group, episodeGb, { is_best: false, ...extra })

test('an accepted alternative leads a larger best release when the smallest release is preferred', () => {
  const releases = [release('CRUCiBLE', 6), alternative('YURASUKA', 1.2)]
  assert.deepEqual(
    pickWith(releases, SMALLEST_ACCEPTED)
      .rows()
      .map(row => [row.kind, row.releaseGroup, row.target === true]),
    [
      ['alt', 'YURASUKA', true],
      ['best', 'CRUCiBLE', false],
    ],
  )
  assert.equal(pickWith(releases, { size: 'smallest' }).target.releaseGroup, 'CRUCiBLE')
})

test('an accepted alternative leads a best release on size only as the smaller one', () => {
  const target = (releases: ReleaseCandidate[], preferences = SMALLEST_ACCEPTED) =>
    pickWith(releases, preferences).target.releaseGroup
  assert.equal(target([release('Best', 2), alternative('Alt', 6)], { accept_alternatives: true }), 'Best')
  assert.equal(target([release('Best', 2), alternative('Alt', 6)]), 'Best')
  assert.equal(target([release('Best', 2), alternative('Alt', 0)]), 'Best', 'An unknown size is not smaller')
  // A public torrent comes before a smaller release without one, but being public makes no alternative smaller.
  assert.equal(target([privateRelease('Best', 2), alternative('Alt', 3)]), 'Best')
  assert.equal(target([privateRelease('Best', 6), alternative('Alt', 3)]), 'Alt')
  assert.equal(target([release('Best', 6), privateRelease('Alt', 3, 'AB', { is_best: false })]), 'Best')
})

test('an alternative that is smaller for holding fewer episodes does not lead the best release', () => {
  const target = (bestEpisodes: number, alternativeEpisodes: number) =>
    pickWith(
      [release('Best', 6, { file_count: bestEpisodes }), alternative('Alt', 1, { file_count: alternativeEpisodes })],
      SMALLEST_ACCEPTED,
    ).target.releaseGroup
  assert.equal(target(12, 11), 'Best')
  assert.equal(target(11, 4), 'Best')
  assert.equal(target(11, 11), 'Alt', 'Neither holds the whole part, and the alternative holds as much of it')
})

test('holding the larger best release still settles the part a smaller alternative leads, except in strict mode', () => {
  const releases = [release('Remux', 6), alternative('Encode', 1)]
  assert.equal(pickWith(releases, SMALLEST_ACCEPTED, ['Remux']).settled, true)
  assert.equal(pickWith(releases, { ...SMALLEST_ACCEPTED, strict: true }, ['Remux']).settled, false)
})

test('preferring dual audio targets a dual-audio alternative where no best release has it, and holding it settles the part', () => {
  const remux = release('Remux', 6)
  const dub = alternative('Dub', 2, { dual_audio: true })
  const pick = (releases: ReleaseCandidate[], preferences: Partial<ReleasePreferences> = {}, owned: string[] = []) =>
    pickWith(releases, { dual_audio: true, ...preferences }, owned)
  const listed = pick([remux, dub])
  assert.equal(listed.target, dub)
  assert.equal(listed.rows()[0].kind, 'alt', "SeaDex's own label is kept")
  const dualBest = release('DualBest', 3, { dual_audio: true })
  assert.equal(pick([remux, dub, dualBest]).target, dualBest, 'A best release with dual audio comes first')
  assert.equal(pick([remux, dub, dualBest], SMALLEST_ACCEPTED).target, dub, 'Unless smaller alternatives are wanted')
  assert.equal(
    pick([remux, dub], { ignored_groups: ['Dub'] }).target.releaseGroup,
    'Remux',
    'An ignored release is never targeted',
  )
  const releases = [remux, dub, alternative('Other', 1)]
  assert.equal(pick(releases, {}, ['Dub']).settled, true)
  assert.equal(pick(releases, {}, ['Remux']).settled, true, 'Any best release still counts')
  assert.equal(pick(releases, {}, ['Other']).settled, false, 'Another alternative does not')
  assert.equal(pick(releases, { strict: true }, ['Remux']).settled, false)
})

test('an alternative replaces an unreachable target when the preferences rule out every best release that can be fetched', () => {
  const releases = [privateRelease('Vault', 3, 'BeyondHD'), release('Remux', 6), alternative('Mini', 1)]
  for (const preferences of [{ max_episode_gb: 4 }, { ignored_groups: ['Remux'] }]) {
    const options = { settings: settings('reachable', preferences, ['ab']) }
    const rows = marked(releases, options)
    assert.deepEqual(rows[0], ['alt', 'Mini', true, undefined])
    assert.equal(rows.find(row => row[1] === 'Vault')?.[3], unreachableTrackerReason('BeyondHD'))
    assert.equal(pickedPart(pickWhole(releases, 12, { ...options, owned: ['Mini'] })).settled, true)
  }
  assert.equal(
    marked(releases, { settings: settings('reachable', {}, ['ab']) })[0][1],
    'Remux',
    'A best release that can be fetched comes before any alternative',
  )
})

test('where an unreachable target gives way, every best release out of reach says why it is not the target', () => {
  const unreachable = unreachableTrackerReason('BeyondHD')
  const remux = privateRelease('Remux', 6, 'BeyondHD')
  const mini = privateRelease('Mini', 2, 'AB', { is_best: false })
  const reasons = (releases: ReleaseCandidate[], preferences: Partial<ReleasePreferences>) =>
    Object.fromEntries(
      marked(releases, { settings: settings('reachable', preferences, ['ab']) }).map(row => [
        row[1],
        row[2] ? 'target' : row[3],
      ]),
    )
  // The release that would have been the target is the alternative, yet the best one is out of reach too.
  const encode = privateRelease('Encode', 1, 'BeyondHD', { is_best: false, dual_audio: true })
  for (const preferences of [SMALLEST_ACCEPTED, { dual_audio: true }])
    assert.deepEqual(reasons([remux, encode, mini], preferences), {
      Remux: unreachable,
      Encode: unreachable,
      Mini: 'target',
    })
  const second = privateRelease('Second', 3, 'BeyondHD')
  assert.deepEqual(reasons([remux, second, mini], {}), { Remux: unreachable, Second: unreachable, Mini: 'target' })
  assert.equal(
    reasons([remux, second, mini], { ignored_groups: ['Second'] }).Second,
    'Ignored release group',
    'A reason of the preferences is kept',
  )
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
  const season = { season: 1, settings: DEFAULT_ASSESSMENT }
  const part = (entry: SeaDexEntry | undefined) => ({
    label: 'Cour 2',
    entry,
    candidates: [],
    holdings: { wholeSeason: false, named: [], partial: [], size: 0 },
  })
  const entry = seadexEntry([release('Remux', 6)], { url: 'https://seadex.moe/7/' })
  assert.deepEqual(pickPart(part(undefined), season), { picked: false, label: 'Cour 2', outcome: 'not_listed' })
  assert.deepEqual(pickPart(part(seadexEntry([], { url: 'https://seadex.moe/7/' })), season), {
    picked: false,
    label: 'Cour 2',
    outcome: 'no_releases',
    url: 'https://seadex.moe/7/',
  })
  assert.deepEqual(pickPart(part(entry), season), {
    picked: false,
    label: 'Cour 2',
    outcome: 'none_in_scope',
    url: 'https://seadex.moe/7/',
  })
})
