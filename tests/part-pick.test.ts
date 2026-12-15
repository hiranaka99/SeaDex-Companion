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

test('an accepted alternative leads a larger best release when the smallest release is preferred', () => {
  const remux = release('CRUCiBLE', 6)
  const encode = release('YURASUKA', 1.2, { is_best: false })
  const rows = (preferences: Partial<ReleasePreferences>) =>
    marked([remux, encode], { settings: settings('private', preferences) })
  assert.deepEqual(rows({ size: 'smallest', accept_alternatives: true }), [
    ['alt', 'YURASUKA', true, undefined],
    ['best', 'CRUCiBLE', false, undefined],
  ])
  assert.deepEqual(rows({ size: 'smallest' })[0], ['best', 'CRUCiBLE', true, undefined])
})

test('an accepted alternative leads a best release on size only as the smaller one', () => {
  const target = (releases: ReleaseCandidate[], size: ReleasePreferences['size']) =>
    pickedPart(pickWhole(releases, 12, { settings: settings('private', { size, accept_alternatives: true }) })).target
      .releaseGroup
  const alternative = (episodeGb: number) => release('Alt', episodeGb, { is_best: false })
  assert.equal(target([release('Best', 2), alternative(6)], 'largest'), 'Best')
  assert.equal(target([release('Best', 2), alternative(6)], 'smallest'), 'Best')
  assert.equal(target([release('Best', 2), alternative(0)], 'smallest'), 'Best', 'An unknown size is not smaller')
  // A public torrent comes before a smaller release without one, but being public makes no alternative smaller.
  assert.equal(target([privateRelease('Best', 2), alternative(3)], 'smallest'), 'Best')
  assert.equal(target([privateRelease('Best', 6), alternative(3)], 'smallest'), 'Alt')
  assert.equal(target([release('Best', 6), privateRelease('Alt', 3, 'AB', { is_best: false })], 'smallest'), 'Best')
})

test('an alternative that is smaller for holding fewer episodes does not lead the best release', () => {
  const target = (bestEpisodes: number, alternativeEpisodes: number) =>
    pickedPart(
      pickWhole(
        [
          release('Best', 6, { file_count: bestEpisodes }),
          release('Alt', 1, { is_best: false, file_count: alternativeEpisodes }),
        ],
        12,
        { settings: settings('private', { size: 'smallest', accept_alternatives: true }) },
      ),
    ).target.releaseGroup
  assert.equal(target(12, 11), 'Best')
  assert.equal(target(11, 4), 'Best')
  assert.equal(target(11, 11), 'Alt', 'Neither holds the whole part, and the alternative holds as much of it')
})

test('holding the larger best release still settles the part a smaller alternative leads, except in strict mode', () => {
  const releases = [release('Remux', 6), release('Encode', 1, { is_best: false })]
  const settled = (strict: boolean) =>
    pickedPart(
      pickWhole(releases, 12, {
        settings: settings('private', { size: 'smallest', accept_alternatives: true, strict }),
        owned: ['Remux'],
      }),
    ).settled
  assert.equal(settled(false), true)
  assert.equal(settled(true), false)
})

test('preferring dual audio targets a dual-audio alternative where no best release has it, and holding it settles the part', () => {
  const remux = release('Remux', 6)
  const dub = release('Dub', 2, { is_best: false, dual_audio: true })
  const rows = (releases: ReleaseCandidate[], preferences: Partial<ReleasePreferences> = {}) =>
    marked(releases, { settings: settings('private', { dual_audio: true, ...preferences }) })
  assert.deepEqual(rows([remux, dub]), [
    ['alt', 'Dub', true, undefined],
    ['best', 'Remux', false, undefined],
  ])
  const dualBest = release('DualBest', 1, { dual_audio: true })
  assert.equal(rows([remux, dub, dualBest])[0][1], 'DualBest', 'A best release with dual audio comes first')
  assert.equal(rows([remux, dub], { ignored_groups: ['Dub'] })[0][1], 'Remux', 'An ignored release is never targeted')
  const settled = (owned: string, preferences: Partial<ReleasePreferences> = {}) =>
    pickedPart(
      pickWhole([remux, dub, release('Other', 1, { is_best: false })], 12, {
        settings: settings('private', { dual_audio: true, ...preferences }),
        owned: [owned],
      }),
    ).settled
  assert.equal(settled('Dub'), true)
  assert.equal(settled('Remux'), true, 'Any best release still counts')
  assert.equal(settled('Other'), false, 'Another alternative does not')
  assert.equal(settled('Remux', { strict: true }), false)
})

test('an alternative replaces an unreachable target when the preferences rule out every best release that can be fetched', () => {
  const vault = privateRelease('Vault', 3, 'BeyondHD')
  const remux = release('Remux', 6)
  const mini = release('Mini', 1, { is_best: false })
  for (const preferences of [{ max_episode_gb: 4 }, { ignored_groups: ['Remux'] }]) {
    const options = { settings: settings('reachable', preferences, ['ab']) }
    const rows = marked([vault, remux, mini], options)
    assert.deepEqual(rows[0], ['alt', 'Mini', true, undefined])
    assert.equal(rows.find(row => row[1] === 'Vault')?.[3], unreachableTrackerReason('BeyondHD'))
    assert.equal(pickedPart(pickWhole([vault, remux, mini], 12, { ...options, owned: ['Mini'] })).settled, true)
  }
  assert.equal(
    marked([vault, remux, mini], { settings: settings('reachable', {}, ['ab']) })[0][1],
    'Remux',
    'A best release that can be fetched comes before any alternative',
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
