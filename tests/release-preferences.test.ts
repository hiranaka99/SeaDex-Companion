import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { assessTitle, assessedSeason } from './support/assessment.js'
import { withoutComparedFields } from './support/results.js'
import { seadexEntry } from './support/seadex-entry.js'
import { seasonToUnmonitor } from '../server/arr-monitoring.js'
import { downloadClients } from '../server/download-clients.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { applyConfigUpdate, DEFAULT_CONFIG, publicConfig } from '../server/config.js'
import { RELEASE_CHANGES_FILE, RESULTS_FILE } from '../server/paths.js'
import { privateSearchSettings, type ProwlarrIndexer } from '../server/prowlarr.js'
import { commitResults, currentResults, loadResultSettings } from '../server/current-results.js'
import { LEGACY_REASONS, normalizeResults } from '../server/result-model.js'
import { assessmentSignature, createScanService } from '../server/scan.js'
import { buildScanHistoryEntry } from '../server/history.js'
import type { ScanComparison } from '../server/scan-comparison.js'
import { listingChanges } from '../server/seadex-listing.js'
import { SEASON_SCOPE_VERSION } from '../server/season-scope.js'
import { scanCoordinator } from '../server/scan-coordinator.js'
import { filesSourceId } from '../server/source-files.js'
import { releaseOffered, wantedParts } from '../shared/download-plan.js'
import { releaseOwned, releaseOwnership } from '../shared/release-ownership.js'
import { seasonStatus, upgradeAvailable } from '../shared/season-status.js'
import { preferencesBlockAPart, privateOnly, sameGroup, seasonPart, unnamedPartName } from '../shared/season-parts.js'
import { libraryResult } from '../server/results-view.js'
import { seasonGrowth } from '../frontend/src/utils.js'
import { releaseIdentity } from '../shared/releases.js'
import {
  DEFAULT_RELEASE_PREFERENCES,
  normalizeReleasePreferences,
  normalizeTrackerMode,
  preferencesAreDefault,
  unreachableTrackerReason,
} from '../shared/settings.js'
import { stubAniList } from './support/anilist.js'
import { resetRuntimeForTests } from './support/runtime.js'
import { sendReadiness } from '../shared/send-routes.js'
import type { PartRecord, TrackerMode } from '../shared/contracts.js'
import type {
  ChainEntry,
  Config,
  LocalItem,
  LocalSeason,
  ReleaseCandidate,
  ReleasePreferences,
  ScanScope,
  SeaDexEntry,
} from '../server/types.js'

const GB = 1024 ** 3
let created = 0
const nextHash = () => '0123456789abcdef'[created++ % 16].repeat(40)
const prefs = (changes: Partial<ReleasePreferences> = {}): ReleasePreferences => ({
  ...DEFAULT_RELEASE_PREFERENCES,
  ...changes,
})

function candidate(group: string, episodeGb: number, extra: Partial<ReleaseCandidate> = {}): ReleaseCandidate {
  const length = Math.round(episodeGb * GB)
  return {
    releaseGroup: group,
    tracker: 'Nyaa',
    quality: '1080p Blu-ray',
    tags: [],
    size: length * 12,
    file_count: 12,
    info_hashes: [nextHash()],
    is_best: true,
    source_files: Array.from({ length: 12 }, (_, index) => ({
      name: `Show - S01E${String(index + 1).padStart(2, '0')}.mkv`,
      length,
    })),
    ...extra,
  }
}

const remux = candidate('Remux', 6)
const encode = candidate('Encode', 1.5)
const dualAlt = candidate('Dub', 2, { is_best: false, dual_audio: true })
const privateBest = candidate('Vault', 7, { tracker: 'AB', info_hashes: ['<redacted>'] })

function season(groups: string[] = ['Old']): LocalSeason {
  const episodes = Array.from({ length: 12 }, (_, index) => index + 1)
  return {
    groups,
    size: 12 * GB,
    episode_numbers: episodes,
    episode_count: 12,
    missing_episode_count: 0,
    groups_by_episode: Object.fromEntries(groups.map(group => [group, episodes])),
    sizes_by_episode: {},
  }
}

const chain: ChainEntry[] = [{ season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 12 }], episodeCount: 12 }]
function assess(
  candidates: ReleaseCandidate[],
  preferences: ReleasePreferences,
  groups?: string[] | LocalSeason,
  trackers: TrackerMode = 'public',
  coveredTrackers?: string[],
) {
  const local = !groups || Array.isArray(groups) ? season(groups) : groups
  const item: LocalItem = { arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: local } }
  const catalog = new Map<number, SeaDexEntry>([
    [42, seadexEntry(candidates, { url: 'https://seadex.moe/42/', notes: '' })],
  ])
  return assessedSeason(
    assessTitle({
      item,
      chain,
      catalog,
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      settings: {
        preferences,
        verify: true,
        trackers,
        ...(coveredTrackers ? { coveredTrackers } : {}),
      },
    }),
    1,
  )
}
const targetOf = (result: ReturnType<typeof assess>) => result.releases.find(release => release.target)?.releaseGroup

function coveringOnly(release: ReleaseCandidate, from: number, to: number): ReleaseCandidate {
  const files = release.source_files!.slice(from - 1, to)
  return {
    ...release,
    source_files: files,
    file_count: files.length,
    size: files.reduce((sum, file) => sum + file.length, 0),
  }
}

const offers = (result: ReturnType<typeof assess>) =>
  wantedParts(result).map(part =>
    part.options.map(({ release }) => [release.releaseGroup, release.episode_selection?.wanted]),
  )

function mixedReleases(first = 'First', second = 'Whole') {
  const short = candidate(first, 3)
  short.source_files = short.source_files!.slice(0, 6)
  short.file_count = 6
  short.size = 18 * GB
  const whole = candidate(second, 1, { is_best: false })
  const local = season([first, second])
  const numbers = local.episode_numbers!
  local.groups_by_episode = sameGroup(first, second)
    ? { [first]: numbers }
    : { [first]: numbers.slice(0, 6), [second]: numbers.slice(6) }
  local.files = numbers.map(episode => ({
    episodes: [episode],
    group: episode <= 6 ? first : second,
    size: (episode <= 6 ? 3 : 1) * GB,
  }))
  return { short, whole, local }
}

test('ignoring the first six episodes’ only best release leaves the later upgrade available', () => {
  const { short, whole, local } = mixedReleases()
  const preferences = prefs({ ignored_groups: ['First'] })
  const result = assess([short, whole], preferences)
  assert.equal(upgradeAvailable(result), true)
  assert.equal(targetOf(result), 'Whole')
  assert.deepEqual(
    wantedParts(result).map(part => part.options.map(option => option.release.releaseGroup)),
    [['Whole']],
  )
  assert.equal(upgradeAvailable(assess([short, whole], preferences, local)), false)
})

test('each held episode must match its release when file sizes are known', () => {
  const { short, whole, local } = mixedReleases()
  const check = () => assess([short, whole], prefs({ strict: true }), local)
  assert.equal(upgradeAvailable(check()), false)
  local.files![7].size = 12345
  assert.equal(upgradeAvailable(check()), true)
  assert.equal(releaseOwnership(check().releases[1]), 'mismatched')
  local.files!.splice(7, 1)
  assert.equal(upgradeAvailable(check()), false, 'only a missing size falls back to the episode group')
})

test('two complete best releases can settle a part between them unless strict mode requires one', () => {
  const { local } = mixedReleases()
  const releases = [candidate('First', 3), candidate('Whole', 1)]
  assert.equal(upgradeAvailable(assess(releases, prefs(), local)), false)
  assert.equal(upgradeAvailable(assess(releases, prefs({ strict: true }), local)), true)
})

test('verifying a short release leaves the same group’s other release able to settle later episodes', () => {
  const { short, whole, local } = mixedReleases('Same', 'Same')
  const result = assess([short, whole], prefs(), local)
  assert.equal(upgradeAvailable(result), false)
  assert.deepEqual(result.releases.map(releaseOwnership), ['verified', 'partial'])
})

test('an accepted complete alternative leads an incomplete best release even in strict mode', () => {
  const { short, whole } = mixedReleases()
  const result = assess([short, whole], prefs({ strict: true, accept_alternatives: true }), ['Whole'])
  assert.equal(targetOf(result), 'Whole')
  assert.equal(upgradeAvailable(result), false)
})

test('public mode retains a private release held for all its covered episodes without targeting it', () => {
  const { short, whole, local } = mixedReleases()
  const vault = { ...short, tracker: 'AB', info_hashes: ['<redacted>'] }
  const result = assess([vault, whole], prefs(), local, 'public')
  assert.equal(targetOf(result), 'Whole')
  assert.equal(upgradeAvailable(result), false)
  assert.deepEqual(result.releases.map(releaseOwnership), ['partial', 'verified'])
  assert.equal(assess([vault, whole], prefs(), ['Other'], 'public').releases.length, 1)
})

test('a later best release covering more episodes makes those episodes an upgrade', () => {
  const { short, whole, local } = mixedReleases()
  assert.equal(upgradeAvailable(assess([short, whole], prefs(), local)), false)
  assert.equal(upgradeAvailable(assess([candidate('First', 3), whole], prefs(), local)), true)
})

function privateCandidate(
  group: string,
  episodeGb: number,
  tracker = 'AB',
  extra: Partial<ReleaseCandidate> = {},
): ReleaseCandidate {
  const release = candidate(group, episodeGb, { tracker, info_hashes: ['<redacted>'], ...extra })
  return { ...release, private_sources: [{ id: filesSourceId(release.source_files!), files: release.source_files! }] }
}
const publicAlternatives = () => [candidate('Mini', 1, { is_best: false }), candidate('Bigger', 3, { is_best: false })]
const UNREACHABLE_AB = 'On AB, which Prowlarr cannot reach'
const marked = (result: ReturnType<typeof assess>, part?: string) =>
  result.releases
    .filter(release => part === undefined || release.part === part)
    .map(release => [release.kind, release.releaseGroup, release.target === true, release.excluded_by])

function assessTwoParts(
  parts: [ReleaseCandidate[], ReleaseCandidate[]],
  trackers: TrackerMode,
  coveredTrackers?: string[],
  owned?: Record<string, number[]>,
) {
  const episodes = Array.from({ length: 24 }, (_, index) => index + 1)
  const groups = owned || { Old: episodes }
  const local: LocalSeason = {
    groups: Object.keys(groups),
    size: 24 * GB,
    episode_numbers: episodes,
    episode_count: 24,
    missing_episode_count: 0,
    groups_by_episode: groups,
    sizes_by_episode: {},
  }
  return assessedSeason(
    assessTitle({
      item: { arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: local } },
      chain: [
        {
          season: 1,
          id: 42,
          ids: [42, 43],
          parts: [
            { id: 42, episodeCount: 12 },
            { id: 43, episodeCount: 12 },
          ],
          episodeCount: 24,
        },
      ],
      catalog: new Map<number, SeaDexEntry>(
        parts.map((candidates, index) => [
          42 + index,
          seadexEntry(candidates, { url: `https://seadex.moe/${42 + index}/`, notes: '' }),
        ]),
      ),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      settings: { preferences: prefs(), verify: true, trackers, ...(coveredTrackers ? { coveredTrackers } : {}) },
    }),
    1,
  )
}

test("the default preferences keep SeaDex's own pick: the largest best release", () => {
  const result = assess([encode, remux], prefs())
  assert.equal(result.best_group, 'Remux')
  assert.equal(targetOf(result), 'Remux')
  assert.deepEqual(
    result.releases.map(release => [release.kind, release.releaseGroup]),
    [
      ['best', 'Remux'],
      ['best', 'Encode'],
    ],
  )
  assert.ok(
    result.releases.every(release => release.excluded_by === undefined),
    'Default results carry no preference markers',
  )
  assert.equal(preferencesAreDefault(prefs()), true)
})

test('the smallest release can be targeted instead, and an unknown size never wins', () => {
  const result = assess([remux, encode], prefs({ size: 'smallest' }))
  assert.equal(result.best_group, 'Encode')
  assert.equal(result.best_size, encode.size)
  assert.equal(result.releases[0].releaseGroup, 'Encode', 'The target leads the release list')
})

test('a dual-audio release becomes the target whenever one is listed', () => {
  const dualBest = candidate('DualBest', 3, { dual_audio: true })
  assert.equal(targetOf(assess([remux, dualBest], prefs({ dual_audio: true }))), 'DualBest')
  assert.equal(
    targetOf(assess([remux, encode], prefs({ dual_audio: true }))),
    'Remux',
    'Without a dual-audio release the preference changes nothing',
  )
  assert.equal(targetOf(assess([remux, dualAlt], prefs({ dual_audio: true }))), 'Dub')
  const withAlternative = assess([remux, dualAlt], prefs({ dual_audio: true, accept_alternatives: true }))
  assert.equal(targetOf(withAlternative), 'Dub')
  assert.equal(
    withAlternative.releases.find(release => release.releaseGroup === 'Dub')?.kind,
    'alt',
    "SeaDex's own label is kept",
  )
})

test('bulk download offers a private dual-audio target beside a public best release without dual audio', () => {
  const options = (preferences: ReleasePreferences, dub: Partial<ReleaseCandidate>) =>
    wantedParts(assess([remux, { ...dualAlt, ...dub }], preferences, undefined, 'private')).map(part =>
      part.options.map(option => option.release.releaseGroup),
    )
  const hidden = { tracker: 'AB', info_hashes: ['<redacted>'] }
  assert.deepEqual(options(prefs({ dual_audio: true }), hidden), [['Dub', 'Remux']], 'The target leads')
  assert.deepEqual(options(prefs(), hidden), [['Remux']])
  const partial = candidate('Partial', 2, { file_count: 10, source_files: remux.source_files!.slice(0, 10) })
  assert.ok(
    wantedParts(assess([privateBest, partial], prefs(), undefined, 'private')).every(part => part.options.length === 1),
  )
})

test('a size limit excludes larger releases from the target and from bulk download', () => {
  const result = assess([remux, encode], prefs({ max_episode_gb: 4 }))
  assert.equal(result.status, 'upgrade')
  assert.equal(result.best_group, 'Encode')
  assert.equal(result.releases.find(release => release.releaseGroup === 'Remux')?.excluded_by, 'Over 4 GB per episode')
  assert.deepEqual(
    wantedParts(result).map(part => part.options.map(option => option.release.releaseGroup)),
    [['Encode']],
  )
  assert.equal(assess([remux, encode], prefs({ max_episode_gb: 4 }), ['Remux']).status, 'best')
})

test('the per-episode limit is measured on episodes, not on the batch a cour is cut from', () => {
  const batch = candidate('Encode', 1.5, {
    file_count: 24,
    size: 36 * GB,
    source_files: Array.from({ length: 24 }, (_, index) => ({
      name: `Show - ${String(index + 1).padStart(2, '0')}.mkv`,
      length: 1.5 * GB,
    })),
  })
  const result = assess([batch], prefs({ max_episode_gb: 2 }))
  const listed = result.releases.find(release => release.releaseGroup === 'Encode')
  assert.equal(listed?.excluded_by, undefined, 'Its season takes 12 episodes of 1.5 GB')
  assert.equal(targetOf(result), 'Encode')
})

test('movies are not held to a per-episode limit', () => {
  const movie = candidate('Film', 30, {
    file_count: 1,
    size: 30 * GB,
    source_files: [{ name: 'Movie (2020).mkv', length: 30 * GB }],
  })
  const local: LocalSeason = { groups: [], size: 0 }
  const result = assessedSeason(
    assessTitle({
      item: { arr: 'Radarr', id: 5, title: 'Movie', seasons: { 0: local } },
      chain: [{ season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 1 }] }],
      catalog: new Map([[42, seadexEntry([movie], { url: 'https://seadex.moe/42/', notes: '' })]]),
      libraryKey: 'Radarr:item5',
      arrUrl: null,
      settings: { preferences: prefs({ max_episode_gb: 2 }), verify: true, trackers: 'public' },
    }),
    0,
  )
  assert.equal(result.status, 'upgrade')
  assert.equal(result.releases[0].excluded_by, undefined)
})

test('ignored groups and trackers are never targeted', () => {
  assert.equal(
    targetOf(assess([remux, encode], prefs({ ignored_groups: ['remux'] }))),
    'Encode',
    'Group names are matched without regard to case',
  )
  const result = assess([privateBest, encode], prefs({ ignored_trackers: ['ab'] }), undefined, 'private')
  assert.equal(targetOf(result), 'Encode')
  assert.equal(result.releases.find(release => release.releaseGroup === 'Vault')?.excluded_by, 'Ignored tracker')
})

test('when the preferences exclude every release the season offers nothing, but the releases stay visible', () => {
  const result = assess([remux, privateBest], prefs({ max_episode_gb: 2 }), undefined, 'private')
  assert.equal(result.status, 'uncovered')
  assert.equal(result.best_group, null)
  assert.deepEqual(
    result.parts?.map(part => [part.label, part.outcome, part.settled]),
    [['', 'outside_preferences', false]],
  )
  assert.deepEqual(
    result.releases.map(release => release.excluded_by),
    ['Over 2 GB per episode', 'Over 2 GB per episode'],
  )
  assert.ok(result.releases.every(release => !release.target))
  assert.deepEqual(
    wantedParts({ ...result, status: 'upgrade' }),
    [],
    'Even a forced upgrade status offers no excluded release',
  )
  const owned = assess([remux, privateBest], prefs({ max_episode_gb: 2 }), ['Remux'], 'private')
  assert.equal(owned.status, 'best')
  assert.deepEqual(
    owned.parts?.map(part => [part.label, part.outcome, part.settled]),
    [['', 'listed', true]],
    'A part the library settles is never outside the preferences',
  )
})

test('a season outside the preferences is not Best owned for one held episode of an excluded release', () => {
  const alternative = candidate('Mini', 2, { is_best: false })
  const shorter = coveringOnly(alternative, 1, 11)
  const local = season(['Remux', 'Old'])
  local.groups_by_episode = { Remux: [1], Old: local.episode_numbers!.slice(1) }
  Object.assign(local, { monitored: true, every_episode_has_file: true })
  for (const listed of [alternative, shorter]) {
    const result = assess([remux, listed], prefs({ max_episode_gb: 1 }), local)
    assert.equal(seasonStatus(result).precise.label, 'Outside your preferences')
    assert.equal(seasonToUnmonitor(result, local), false)
  }
})

test("a single-part season records its one part: the season's link, size and groups, and no notes when SeaDex gives none", () => {
  const result = assess([remux, encode], prefs(), ['Old'])
  assert.deepEqual(withoutComparedFields(result).parts, [
    {
      label: '',
      anilist_id: 42,
      url: 'https://seadex.moe/42/',
      outcome: 'listed',
      settled: false,
      holders: ['Old'],
      partial_holders: ['Old'],
      local_size: 12 * GB,
      ignored: false,
    },
  ])
})

test('including private trackers is the default, and the two other modes are saved when chosen', () => {
  assert.equal(DEFAULT_CONFIG.tracker_mode, 'private')
  assert.equal(applyConfigUpdate(DEFAULT_CONFIG, { tracker_mode: 'public' }).tracker_mode, 'public')
  assert.equal(applyConfigUpdate(DEFAULT_CONFIG, { tracker_mode: 'reachable' }).tracker_mode, 'reachable')
  assert.equal(applyConfigUpdate(DEFAULT_CONFIG, { tracker_mode: null }).tracker_mode, 'private')
  assert.throws(
    () => applyConfigUpdate(DEFAULT_CONFIG, { tracker_mode: 'all' }),
    /tracker_mode must be public, private or reachable/,
  )
})

test('a tracker mode is one of three values, and nothing else is accepted', () => {
  for (const mode of ['public', 'private', 'reachable'] as const) assert.equal(normalizeTrackerMode(mode), mode)
  for (const empty of [undefined, null, '']) assert.equal(normalizeTrackerMode(empty), 'private')
  for (const invalid of ['Reachable', 'all', 'prowlarr', 1, true, ['private'], {}])
    assert.throws(() => normalizeTrackerMode(invalid), /tracker_mode must be public, private or reachable/)
})

test('public-tracker mode leaves out releases that have no public torrent', () => {
  const result = assess([privateBest, encode], prefs())
  assert.deepEqual(
    result.releases.map(release => release.releaseGroup),
    ['Encode'],
  )
  assert.equal(targetOf(result), 'Encode')
  assert.equal(privateOnly(result), false)
  const listed = assess([privateBest, encode], prefs(), undefined, 'private')
  assert.deepEqual(listed.releases.map(release => release.releaseGroup).sort(), ['Encode', 'Vault'])
  assert.equal(targetOf(listed), 'Encode', 'A release nobody can send is never the target while another can be')
})

test('public-tracker mode targets the best public release when SeaDex flags only a private one', () => {
  const publicAlts = [candidate('Mini', 1, { is_best: false }), candidate('Bigger', 3, { is_best: false })]
  const result = assess([privateBest, ...publicAlts], prefs())
  assert.equal(result.status, 'upgrade')
  assert.equal(targetOf(result), 'Bigger')
  assert.equal(result.releases.find(release => release.releaseGroup === 'Bigger')?.kind, 'best')
  assert.equal(assess([privateBest, ...publicAlts], prefs(), ['Bigger']).status, 'best')
})

test('a season SeaDex lists only on private trackers has no public release in public-tracker mode', () => {
  const result = assess([privateBest], prefs())
  assert.equal(result.status, 'uncovered')
  assert.equal(privateOnly(result), true)
  assert.equal(preferencesBlockAPart(result), false)
  assert.deepEqual(result.releases, [])
  assert.deepEqual(
    result.parts?.map(part => [part.label, part.outcome, part.url]),
    [['', 'private_only', 'https://seadex.moe/42/']],
  )
  const listed = assess([privateBest], prefs(), undefined, 'private')
  assert.equal(privateOnly(listed), false)
  assert.deepEqual(
    listed.releases.map(release => release.releaseGroup),
    ['Vault'],
  )
})

test('public-tracker mode keeps a private release the library owns, marked but never targeted', () => {
  const vaultBest = candidate('Vault', 7, { tracker: 'AB', info_hashes: ['<redacted>'] })
  const raws = candidate('Raws', 1.4, { is_best: false })
  const ownedPrivate = candidate('-ZR-', 1.5, { is_best: false, tracker: 'AB', info_hashes: ['<redacted>'] })
  const result = assess([vaultBest, raws, ownedPrivate], prefs(), ['-ZR-'])
  assert.deepEqual(
    result.releases.map(release => [release.releaseGroup, release.torrent_available, release.target === true]),
    [
      ['Raws', true, true],
      ['-ZR-', false, false],
    ],
    'The unowned private best stays out; the owned private release is listed without a magnet',
  )
  assert.ok(releaseOwned(result.releases[1]))
  const ownsBest = assess([vaultBest, raws], prefs(), ['Vault'])
  assert.equal(ownsBest.status, 'best')
  assert.equal(targetOf(ownsBest), 'Raws')
  const onlyPrivate = assess([vaultBest], prefs(), ['Vault'])
  assert.equal(onlyPrivate.status, 'best')
  assert.equal(privateOnly(onlyPrivate), false)
  assert.equal(targetOf(onlyPrivate), undefined)
})

test("reachable-tracker mode targets the public release when Prowlarr has no indexer for the best release's tracker", () => {
  const vault = privateCandidate('Vault', 7)
  const listing = [vault, ...publicAlternatives()]
  assert.equal(targetOf(assess(listing, prefs(), undefined, 'private')), 'Vault')
  const result = assess(listing, prefs(), undefined, 'reachable', [])
  assert.equal(result.status, 'upgrade')
  assert.equal(result.best_group, 'Bigger')
  assert.equal(result.best_size, 3 * 12 * GB)
  assert.deepEqual(
    marked(result),
    [
      ['alt', 'Bigger', true, undefined],
      ['best', 'Vault', false, UNREACHABLE_AB],
      ['alt', 'Mini', false, undefined],
    ],
    'Every release keeps the kind SeaDex gives it, and the passed-over best release says why',
  )
  const [target, unreachable] = result.releases
  assert.equal(unreachable.excluded_by, unreachableTrackerReason('AB'))
  assert.equal(unreachable.torrent_available, false)
  assert.deepEqual(
    unreachable.private_sources,
    vault.private_sources,
    'Its files stay known, so a Usenet copy can still be searched from its details',
  )
  assert.equal(releaseOffered(unreachable), false)
  assert.deepEqual(
    wantedParts(result).map(part => part.options.map(option => option.release.releaseGroup)),
    [['Bigger']],
  )
  assert.equal(target.target, true)
  assert.equal(assess(listing, prefs(), ['Bigger'], 'reachable', []).status, 'best')
  assert.equal(assess(listing, prefs(), ['Mini'], 'reachable', []).status, 'upgrade')

  const flagged = [privateCandidate('Vault', 7, 'AB', { dual_audio: true }), remux, ...publicAlternatives()]
  const preferDual = prefs({ dual_audio: true })
  assert.equal(targetOf(assess(flagged, preferDual, undefined, 'private')), 'Vault')
  assert.deepEqual(marked(assess(flagged, preferDual, undefined, 'reachable', [])), [
    ['best', 'Remux', true, undefined],
    ['best', 'Vault', false, UNREACHABLE_AB],
    ['alt', 'Mini', false, undefined],
    ['alt', 'Bigger', false, undefined],
  ])
})

test('reachable-tracker mode judges exactly like private-tracker mode where Prowlarr covers the tracker', () => {
  const vault = privateCandidate('Vault', 7)
  const listings = [[vault, ...publicAlternatives()], [vault], [vault, remux, encode], [remux, encode, dualAlt]]
  const libraries: [ReleasePreferences, string[] | undefined][] = [
    [prefs(), undefined],
    [prefs(), ['Vault']],
    [prefs({ size: 'smallest', strict: true }), ['Vault']],
    [prefs({ accept_alternatives: true, dual_audio: true }), ['Mini']],
    [prefs({ ignored_trackers: ['AB'] }), undefined],
  ]
  for (const listing of listings)
    for (const [preferences, groups] of libraries)
      assert.deepEqual(
        assess(listing, preferences, groups, 'reachable', ['ab']),
        assess(listing, preferences, groups, 'private'),
      )
  assert.deepEqual(
    assess(listings[0], prefs(), undefined, 'reachable', [' AB ']),
    assess(listings[0], prefs(), undefined, 'private'),
    'Tracker names are compared without regard to case or surrounding spaces',
  )
})

test('a season with nothing else to download keeps its private target in reachable-tracker mode', () => {
  const vault = privateCandidate('Vault', 7)
  const result = assess([vault], prefs(), undefined, 'reachable', [])
  assert.equal(result.status, 'upgrade')
  assert.deepEqual(marked(result), [['best', 'Vault', true, undefined]])
  const mini = candidate('Mini', 1, { is_best: false })
  const unchanged: [ReleaseCandidate[], ReleasePreferences][] = [
    [[vault], prefs()],
    [[vault, privateCandidate('Crypt', 5, 'BeyondHD')], prefs()],
    [[vault, mini], prefs({ ignored_groups: ['Mini'] })],
    [[vault, mini], prefs({ max_episode_gb: 0.5 })],
  ]
  for (const [listing, preferences] of unchanged)
    assert.deepEqual(
      assess(listing, preferences, undefined, 'reachable', []),
      assess(listing, preferences, undefined, 'private'),
    )
})

test('a release on a tracker Prowlarr covers is targeted before a public alternative', () => {
  const vault = privateCandidate('Vault', 7)
  const mini = candidate('Mini', 1, { is_best: false })
  const result = assess([vault, privateCandidate('Crypt', 5, 'BeyondHD'), mini], prefs(), undefined, 'reachable', [
    'beyondhd',
  ])
  assert.deepEqual(marked(result), [
    ['best', 'Crypt', true, undefined],
    ['best', 'Vault', false, UNREACHABLE_AB],
    ['alt', 'Mini', false, undefined],
  ])
  assert.equal(result.best_group, 'Crypt')
  const mirrored = assess([vault, { ...vault, tracker: 'BeyondHD' }, mini], prefs(), undefined, 'reachable', [
    'beyondhd',
  ])
  assert.deepEqual(
    mirrored.releases.map(release => [release.releaseGroup, release.tracker, release.target === true]),
    [
      ['Vault', 'BeyondHD', true],
      ['Mini', 'Nyaa', false],
    ],
  )
  assert.ok(mirrored.releases.every(release => release.excluded_by === undefined))
})

test("a release's tracker name is matched without regard to case or spaces, and a release without one is never reachable", () => {
  const vault = privateCandidate('Vault', 7)
  const mini = candidate('Mini', 1, { is_best: false })
  const result = assess([vault, privateCandidate('Crypt', 5, ' beyondHD '), mini], prefs(), undefined, 'reachable', [
    'BeyondHD',
  ])
  assert.deepEqual(marked(result), [
    ['best', 'Crypt', true, undefined],
    ['best', 'Vault', false, UNREACHABLE_AB],
    ['alt', 'Mini', false, undefined],
  ])

  for (const tracker of ['', undefined])
    assert.deepEqual(
      marked(
        assess(
          [{ ...vault, tracker: tracker as string }, privateCandidate('Crypt', 5, 'BeyondHD'), mini],
          prefs(),
          undefined,
          'reachable',
          ['BeyondHD'],
        ),
      ).map(([kind, group, target]) => [kind, group, target]),
      [
        ['best', 'Crypt', true],
        ['best', 'Vault', false],
        ['alt', 'Mini', false],
      ],
    )
})

test('a season with two parts changes only the part whose target Prowlarr cannot reach', () => {
  const first = [privateCandidate('Vault', 7), candidate('Mini', 1, { is_best: false })]
  const second = [privateCandidate('Crypt', 5, 'BeyondHD'), candidate('Small', 1, { is_best: false })]
  const listed = assessTwoParts([first, second], 'private')
  const result = assessTwoParts([first, second], 'reachable', ['beyondhd'])
  assert.equal(listed.best_group, 'Vault + Crypt')
  assert.equal(result.best_group, 'Mini + Crypt')
  assert.equal(result.status, 'upgrade')
  assert.deepEqual(marked(result, 'Cour 1'), [
    ['alt', 'Mini', true, undefined],
    ['best', 'Vault', false, UNREACHABLE_AB],
  ])
  assert.deepEqual(
    result.releases.filter(release => release.part === 'Cour 2'),
    listed.releases.filter(release => release.part === 'Cour 2'),
    'The part on a covered tracker reads as it does in private-tracker mode',
  )
  assert.deepEqual(
    wantedParts(result).map(part => [part.part, part.options.map(option => option.release.releaseGroup)]),
    [
      ['Cour 1', ['Mini']],
      ['Cour 2', ['Crypt']],
    ],
  )
  const firstPart = Array.from({ length: 12 }, (_, index) => index + 1)
  const secondPart = firstPart.map(episode => episode + 12)
  const owning = (groups: Record<string, number[]>) =>
    assessTwoParts([first, second], 'reachable', ['beyondhd'], groups).status
  assert.equal(owning({ Mini: firstPart, Crypt: secondPart }), 'best')
  assert.equal(owning({ Vault: firstPart, Crypt: secondPart }), 'best')
  assert.equal(owning({ Mini: firstPart, Small: secondPart }), 'upgrade')
  assert.equal(owning({ Old: firstPart, Crypt: secondPart }), 'upgrade')
})

test('an owned release on a tracker Prowlarr cannot reach still settles its season, unless only the target counts', () => {
  const listing = [privateCandidate('Vault', 7), ...publicAlternatives()]
  const relaxed = assess(listing, prefs(), ['Vault'], 'reachable', [])
  assert.equal(relaxed.status, 'best', 'As in private-tracker mode, and as an excluded best release does')
  assert.equal(targetOf(relaxed), 'Bigger', 'The owned release is still never the target')
  const owned = relaxed.releases.find(release => release.releaseGroup === 'Vault')!
  assert.deepEqual([owned.kind, owned.ownership, owned.excluded_by], ['best', 'named', UNREACHABLE_AB])
  assert.equal(seasonPart(relaxed, owned.part)?.settled, true)
  assert.deepEqual(wantedParts(relaxed), [])

  const strict = assess(listing, prefs({ strict: true }), ['Vault'], 'reachable', [])
  assert.equal(strict.status, 'upgrade')
  assert.equal(strict.best_group, 'Bigger')
  assert.equal(releaseOwned(strict.releases.find(release => release.releaseGroup === 'Vault')!), true)
  assert.deepEqual(
    strict.parts?.filter(part => part.settled).map(part => part.label),
    [],
    'Holding it does not settle the part',
  )
  assert.deepEqual(
    wantedParts(strict).map(part => part.options.map(option => option.release.releaseGroup)),
    [['Bigger']],
  )
  assert.equal(assess(listing, prefs({ strict: true }), ['Bigger'], 'reachable', []).status, 'best')
})

test('the reachable-tracker note is saved once with its release, and private-tracker results reload as before', () => {
  const listing = [privateCandidate('Vault', 7), ...publicAlternatives()]
  const reload = (result: ReturnType<typeof assess>) => normalizeResults(JSON.parse(JSON.stringify([result])))[0]
  const result = assess(listing, prefs(), undefined, 'reachable', [])
  const saved = reload(result)
  assert.deepEqual(marked(saved), marked(result))
  assert.deepEqual(
    saved.releases.map(release => [release.ownership, release.private_sources]),
    result.releases.map(release => [release.ownership, release.private_sources]),
  )
  assert.deepEqual(saved.parts, result.parts)
  assert.equal(JSON.stringify(saved).split(UNREACHABLE_AB).length - 1, 1, 'No second field repeats the note')
  assert.deepEqual(reload(saved), saved)

  const listed = reload(assess(listing, prefs(), undefined, 'private'))
  assert.deepEqual(reload(assess(listing, prefs(), undefined, 'reachable', ['ab'])), listed)
  assert.deepEqual(marked(listed), [
    ['best', 'Vault', true, undefined],
    ['alt', 'Mini', false, undefined],
    ['alt', 'Bigger', false, undefined],
  ])
  assert.deepEqual(
    listed.parts?.filter(part => part.settled).map(part => part.label),
    [],
  )
})

test('bulk review refuses a release Prowlarr cannot reach and says why, while a single download stays possible', async () => {
  const result = assess([privateCandidate('Vault', 7), ...publicAlternatives()], prefs(), undefined, 'reachable', [])
  const index = result.releases.findIndex(release => release.releaseGroup === 'Vault')
  const config: Config = { ...DEFAULT_CONFIG, qbittorrent_url: '', tracker_mode: 'reachable' }
  const pick = (key: string) => ({ key, release: index, identity: releaseIdentity(result.releases[index]) })
  const bulk = await buildDownloadPlan(config, [pick('row'), pick('other')], {
    kind: 'bulk',
    results: [
      { ...result, key: 'row' },
      { ...result, key: 'other' },
    ],
    clients: downloadClients(config),
  })
  assert.ok('review' in bulk)
  assert.deepEqual(
    bulk.review.blocked.map(row => [row.key, row.code, row.reason]),
    [
      ['row', 'invalid', `Your release preferences exclude this release. (${UNREACHABLE_AB})`],
      ['other', 'invalid', `Your release preferences exclude this release. (${UNREACHABLE_AB})`],
    ],
  )
  const single = await buildDownloadPlan(config, [pick('row')], {
    kind: 'single',
    results: [{ ...result, key: 'row' }],
    clients: downloadClients(config),
  })
  assert.ok('review' in single)
  assert.equal(
    single.review.blocked.some(row => row.code === 'invalid'),
    false,
    "An explicit single download is the person's own choice",
  )
})

test('reachable-tracker mode lets Prowlarr look for private-tracker releases, as private-tracker mode does', () => {
  const config: Config = {
    ...DEFAULT_CONFIG,
    prowlarr_enabled: true,
    prowlarr_url: 'http://prowlarr.test',
    prowlarr_key: 'key',
  }
  for (const tracker_mode of ['private', 'reachable'] as const) {
    assert.deepEqual(privateSearchSettings({ ...config, tracker_mode }), {
      baseUrl: 'http://prowlarr.test',
      apiKey: 'key',
    })
    assert.equal(sendReadiness(publicConfig({ ...config, tracker_mode })).privateSearch, true)
  }
  assert.equal(privateSearchSettings({ ...config, tracker_mode: 'public' }), null)
  assert.equal(sendReadiness(publicConfig({ ...config, tracker_mode: 'public' })).privateSearch, false)
})

test('every tracker mode signs its results with its settings and then the season scope’s version, and reachable-tracker mode adds what Prowlarr covers', () => {
  const settings = { release_preferences: DEFAULT_RELEASE_PREFERENCES, verify_release_files: true }
  // The settings keep the positions results were signed with before the season scope had a version; the version
  // comes last, so results signed under the season scope that counted episodes, without it, make a baseline.
  const preferences =
    '{"size":"largest","dual_audio":false,"max_episode_gb":0,"ignored_groups":[],"ignored_trackers":[],"accept_alternatives":false,"strict":false}'
  const scope = `{"season_scope":${SEASON_SCOPE_VERSION}}`
  assert.equal(assessmentSignature(settings), `[${preferences},true,${scope}]`)
  assert.equal(assessmentSignature({ ...settings, tracker_mode: 'private' }), `[${preferences},true,${scope}]`)
  assert.equal(assessmentSignature({ ...settings, tracker_mode: 'public' }), `[${preferences},true,"public",${scope}]`)
  assert.equal(
    assessmentSignature({ ...settings, verify_release_files: false, tracker_mode: 'public' }, ['ab']),
    `[${preferences},false,"public",${scope}]`,
    'What Prowlarr covers is no part of the other modes',
  )
  assert.equal(assessmentSignature({ ...settings, tracker_mode: 'private' }, ['ab']), `[${preferences},true,${scope}]`)

  const reachable = { ...settings, tracker_mode: 'reachable' as const }
  assert.equal(assessmentSignature(reachable), `[${preferences},true,"reachable",[],${scope}]`)
  assert.equal(
    assessmentSignature(reachable, ['BeyondHD', ' ab', 'AB']),
    `[${preferences},true,"reachable",["ab","beyondhd"],${scope}]`,
    'Covered trackers are sorted and named once, so their order never changes the signature',
  )
})

test('results saved under an earlier season scope make the next scan a baseline', async () => {
  const files = [RESULTS_FILE, RELEASE_CHANGES_FILE].map(
    file => [file, existsSync(file) ? readFileSync(file) : null] as const,
  )
  const baselines: boolean[] = []
  const local = season()
  const service = createScanService({
    seadexBest: async () =>
      new Map([[42, seadexEntry(publicAlternatives(), { url: 'https://seadex.moe/42/', notes: '' })]]),
    localItems: async () => [{ arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: local } }],
    anilist: stubAniList({ chain }),
    loadUserRules: () => ({ mappings: {}, exclusions: [] }),
    autoNotifyNew: async () => 0,
    onScanFinished: () => {},
    recordScanHistory: async () => ({}) as never,
    recordReleaseChanges: async comparison => {
      baselines.push(comparison.seasons[0].baseline && !comparison.firstScan)
    },
  })
  const preferences = JSON.stringify(normalizeReleasePreferences(DEFAULT_CONFIG.release_preferences))
  try {
    resetRuntimeForTests()
    for (const [file] of files) rmSync(file, { force: true })
    await service.run(DEFAULT_CONFIG)
    const { results } = currentResults()
    assert.ok(results.length)
    await commitResults(results, new Date().toISOString(), { assessment: `[${preferences},true]` })
    resetRuntimeForTests()
    await service.run(DEFAULT_CONFIG)
    resetRuntimeForTests()
    await service.run(DEFAULT_CONFIG)
    await commitResults(currentResults().results, new Date().toISOString(), {
      assessment: `[${preferences},true,{"season_scope":${SEASON_SCOPE_VERSION - 1}}]`,
    })
    resetRuntimeForTests()
    await service.run(DEFAULT_CONFIG)
    assert.deepEqual(baselines, [false, true, false, true])
  } finally {
    for (const [file, content] of files) {
      if (content) writeFileSync(file, content)
      else rmSync(file, { force: true })
    }
    resetRuntimeForTests()
  }
})

function savedBeforePartRecords({ parts = [], ...result }: Record<string, unknown> & { parts?: PartRecord[] }) {
  const byLabel = <Value>(value: (part: PartRecord) => Value) =>
    Object.fromEntries(parts.map(part => [part.label, value(part)]))
  const resolved = parts.filter(part => part.outcome === 'listed' || part.outcome === 'outside_preferences')
  return {
    ...result,
    anilist_ids: parts.map(part => part.anilist_id),
    have_by_part: byLabel(part => part.partial_holders),
    owned_by_part: byLabel(part => part.holders),
    settled_parts: parts.filter(part => part.settled).map(part => part.label),
    local_size_by_part: byLabel(part => part.local_size),
    notes_by_part: Object.fromEntries(resolved.map(part => [part.label, part.notes || '-'])),
    urls: parts.flatMap(part => (part.url ? [{ label: part.label || 'seadex.moe', url: part.url }] : [])),
    unavailable_parts: parts.flatMap(part =>
      part.outcome === 'listed'
        ? []
        : [
            {
              label:
                part.label || unnamedPartName({ season: typeof result.season === 'number' ? result.season : null }),
              reason: LEGACY_REASONS[part.outcome],
            },
          ],
    ),
  }
}

test('results saved before seasons carried part records work without a scan, and the next scan is compared with them', async () => {
  const files = [RESULTS_FILE, RELEASE_CHANGES_FILE].map(
    file => [file, existsSync(file) ? readFileSync(file) : null] as const,
  )
  const comparisons: ScanComparison[] = []
  const listing = publicAlternatives()
  const service = createScanService({
    seadexBest: async () =>
      new Map([[42, seadexEntry(listing, { url: 'https://seadex.moe/42/', notes: 'Use the BD.' })]]),
    localItems: async () => [{ arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: season(['Mini']) } }],
    anilist: stubAniList({ chain }),
    loadUserRules: () => ({ mappings: {}, exclusions: [] }),
    autoNotifyNew: async () => 0,
    onScanFinished: () => {},
    recordScanHistory: async () => ({}) as never,
    recordReleaseChanges: async comparison => {
      comparisons.push(comparison)
    },
  })
  try {
    resetRuntimeForTests()
    await service.run(DEFAULT_CONFIG)
    const scanned = currentResults().results
    assert.ok(scanned[0].parts?.length)
    const saved = JSON.parse(readFileSync(RESULTS_FILE, 'utf8')) as { results: Record<string, unknown>[] }
    saved.results = saved.results.map(savedBeforePartRecords)
    writeFileSync(RESULTS_FILE, JSON.stringify(saved))
    resetRuntimeForTests()
    assert.deepEqual(
      currentResults().results.map(result => result.parts),
      scanned.map(result => withoutComparedFields(result).parts),
      'The saved results read as the scan wrote them',
    )
    await service.run(DEFAULT_CONFIG)
    const comparison = comparisons.at(-1)!
    assert.ok(
      comparison.seasons.every(season => !season.baseline),
      'Not a baseline scan',
    )
    assert.deepEqual(
      comparison.seasons.flatMap(({ releaseChanges }) => releaseChanges),
      [],
      'Nothing changed, notes included',
    )
    assert.deepEqual(buildScanHistoryEntry(comparison, new Date().toISOString()).changes, [])
  } finally {
    for (const [file, content] of files) {
      if (content) writeFileSync(file, content)
      else rmSync(file, { force: true })
    }
    resetRuntimeForTests()
  }
})

test('a change in the trackers Prowlarr covers makes the next scan a baseline, and an unreadable Prowlarr keeps the saved coverage', async () => {
  const files = [RESULTS_FILE, RELEASE_CHANGES_FILE].map(
    file => [file, existsSync(file) ? readFileSync(file) : null] as const,
  )
  const animeBytes: ProwlarrIndexer = {
    id: 1,
    name: 'AnimeBytes',
    protocol: 'torrent',
    privacy: 'private',
    aliases: ['animebytes'],
    tvSearchParams: [],
    movieSearchParams: [],
  }
  let indexers: ProwlarrIndexer[] | null = [animeBytes]
  const reads: unknown[] = []
  const saves: { baseline: boolean | undefined; assessment: string | undefined }[] = []
  let baseline: boolean | undefined
  const local = season()
  const listing = [privateCandidate('Vault', 7), ...publicAlternatives()]
  const service = createScanService({
    seadexBest: async () => new Map([[42, seadexEntry(listing, { url: 'https://seadex.moe/42/', notes: '' })]]),
    localItems: async () => [{ arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: local } }],
    anilist: stubAniList({ chain }),
    loadUserRules: () => ({ mappings: {}, exclusions: [] }),
    autoNotifyNew: async () => 0,
    onScanFinished: () => {},
    recordScanHistory: async () => ({}) as never,
    prowlarrIndexers: async (_settings, _fetch, fresh) => {
      reads.push(fresh)
      if (!indexers) throw new Error('Prowlarr is not answering')
      return indexers
    },
    recordReleaseChanges: async comparison => {
      baseline = comparison.seasons[0].baseline && !comparison.firstScan
    },
  })
  const config: Config = {
    ...DEFAULT_CONFIG,
    tracker_mode: 'reachable',
    prowlarr_enabled: true,
    prowlarr_url: 'http://prowlarr.test',
    prowlarr_key: 'key',
  }
  const scan = async (changes: Partial<Config> = {}, scope: ScanScope = {}) => {
    await service.run({ ...config, ...changes }, 'manual', scope)
    assert.equal(scanCoordinator().statusFields().error, null)
    saves.push({ baseline, assessment: loadResultSettings().settings?.assessment })
    return {
      ...saves.at(-1),
      target: currentResults().results[0].releases.find(release => release.target)?.releaseGroup,
    }
  }
  const covered = assessmentSignature(config, ['ab'])
  const uncovered = assessmentSignature(config, [])
  try {
    resetRuntimeForTests()
    for (const [file] of files) rmSync(file, { force: true })
    assert.deepEqual(
      await scan(),
      { baseline: false, assessment: covered, target: 'Vault' },
      'A first scan has no earlier results to set apart',
    )
    assert.deepEqual(await scan(), { baseline: false, assessment: covered, target: 'Vault' })

    indexers = []
    assert.deepEqual(await scan(), { baseline: true, assessment: uncovered, target: 'Bigger' })
    assert.deepEqual(await scan(), { baseline: false, assessment: uncovered, target: 'Bigger' })
    assert.deepEqual(reads, [true, true, true, true], 'Every scan of the library reads a fresh indexer list, once')
    assert.deepEqual(await scan({}, { sonarrIds: [1] }), { baseline: false, assessment: uncovered, target: 'Bigger' })
    assert.equal(reads.pop(), false)

    indexers = null
    assert.deepEqual(await scan(), { baseline: false, assessment: uncovered, target: 'Bigger' })
    indexers = [animeBytes]
    assert.deepEqual(await scan(), { baseline: true, assessment: covered, target: 'Vault' })
    indexers = null
    assert.deepEqual(await scan(), { baseline: false, assessment: covered, target: 'Vault' })
    assert.equal(reads.length, 7)
    const keyLost = { prowlarr_key: '', lost_credentials: ['prowlarr_key' as const] }
    assert.deepEqual(await scan(keyLost), { baseline: false, assessment: covered, target: 'Vault' })
    assert.equal(reads.length, 7)

    const listed = assessmentSignature({ ...config, tracker_mode: 'private' })
    assert.deepEqual(await scan({ tracker_mode: 'private' }), { baseline: true, assessment: listed, target: 'Vault' })
    assert.equal(reads.length, 7)
    assert.deepEqual(await scan(), { baseline: true, assessment: uncovered, target: 'Bigger' })
    assert.equal(reads.length, 8)
    assert.deepEqual(await scan({ prowlarr_enabled: false }), {
      baseline: false,
      assessment: uncovered,
      target: 'Bigger',
    })
    assert.equal(reads.length, 8)
  } finally {
    for (const [file, content] of files) {
      if (content) writeFileSync(file, content)
      else rmSync(file, { force: true })
    }
    resetRuntimeForTests()
  }
})

test('owning any best release settles a season unless only the target counts', () => {
  const relaxed = assess([remux, encode], prefs({ size: 'smallest' }), ['Remux'])
  assert.equal(relaxed.status, 'best', 'Preferences only choose what to download')
  const strict = assess([remux, encode], prefs({ size: 'smallest', strict: true }), ['Remux'])
  assert.equal(strict.status, 'upgrade')
  assert.equal(strict.best_group, 'Encode')
  const owned = strict.releases.find(release => release.releaseGroup === 'Remux')!
  assert.equal(releaseOwned(owned), true)
  assert.equal(seasonPart(strict, owned.part)?.settled, false)
  assert.deepEqual(
    wantedParts(strict).map(part => part.options.map(option => option.release.releaseGroup)),
    [['Encode']],
    'The owned release is not offered again',
  )
  assert.equal(assess([remux, encode], prefs({ size: 'smallest', strict: true }), ['Encode']).status, 'best')
})

test('an owned alternative counts as best only when alternatives are accepted', () => {
  const alternative = candidate('Alt', 1, { is_best: false })
  assert.equal(assess([remux, alternative], prefs(), ['Alt']).status, 'upgrade')
  const accepted = assess([remux, alternative], prefs({ accept_alternatives: true }), ['Alt'])
  assert.equal(accepted.status, 'best')
  const release = accepted.releases.find(item => item.releaseGroup === 'Alt')!
  assert.equal(release.kind, 'alt')
  assert.equal(releaseOwned(release) && seasonPart(accepted, release.part)?.settled, true)
})

test('preference markers survive saving and reloading results', () => {
  const result = assess([remux, encode, dualAlt], prefs({ max_episode_gb: 4, accept_alternatives: true, strict: true }))
  const [saved] = normalizeResults(JSON.parse(JSON.stringify([result])))
  assert.deepEqual(
    saved.releases.map(release => [
      release.releaseGroup,
      release.target === true,
      release.ownership,
      release.excluded_by,
    ]),
    result.releases.map(release => [
      release.releaseGroup,
      release.target === true,
      release.ownership,
      release.excluded_by,
    ]),
  )
  assert.equal(saved.releases.filter(release => release.target).length, 1)
})

test('bulk review refuses a release the preferences exclude, while a single download stays possible', async () => {
  const result = { ...assess([remux, encode], prefs({ max_episode_gb: 4 })), key: 'row' }
  const remuxIndex = result.releases.findIndex(release => release.releaseGroup === 'Remux')
  const encodeIndex = result.releases.findIndex(release => release.releaseGroup === 'Encode')
  assert.equal(releaseOffered(result.releases[remuxIndex]), false)
  const config = { ...DEFAULT_CONFIG, qbittorrent_url: '' }
  const pick = (index: number) => ({ key: 'row', release: index, identity: releaseIdentity(result.releases[index]) })
  const other = { ...result, key: 'other' }
  assert.equal(releaseOffered(result.releases[encodeIndex]), true)
  const bulk = await buildDownloadPlan(config, [pick(remuxIndex), { ...pick(remuxIndex), key: 'other' }], {
    kind: 'bulk',
    results: [result, other],
    clients: downloadClients(config),
  })
  assert.ok('review' in bulk)
  assert.deepEqual(
    bulk.review.blocked.map(row => [row.key, row.code, row.reason]),
    [
      ['row', 'invalid', 'Your release preferences exclude this release. (Over 4 GB per episode)'],
      ['other', 'invalid', 'Your release preferences exclude this release. (Over 4 GB per episode)'],
    ],
  )
  const single = await buildDownloadPlan(config, [pick(remuxIndex)], {
    kind: 'single',
    results: [result],
    clients: downloadClients(config),
  })
  assert.ok('review' in single)
  assert.equal(
    single.review.blocked.some(row => row.code === 'invalid'),
    false,
    "An explicit single download is the person's own choice",
  )
})

test('preferences are validated and normalized', () => {
  assert.deepEqual(normalizeReleasePreferences(null), DEFAULT_RELEASE_PREFERENCES)
  assert.deepEqual(
    normalizeReleasePreferences({
      size: 'smallest',
      max_episode_gb: '2.456',
      ignored_groups: ' A, a ,B\nC ',
      ignored_trackers: ['AB', 'ab', ''],
    }),
    {
      ...DEFAULT_RELEASE_PREFERENCES,
      size: 'smallest',
      max_episode_gb: 2.46,
      ignored_groups: ['A', 'B', 'C'],
      ignored_trackers: ['AB'],
    },
  )
  assert.throws(() => normalizeReleasePreferences({ size: 'medium' }), /largest or smallest/)
  assert.throws(() => normalizeReleasePreferences({ max_episode_gb: -1 }), /between 0 and 1000/)
  assert.throws(() => normalizeReleasePreferences({ strict: 'yes' }), /must be a boolean/)
  assert.throws(() => normalizeReleasePreferences({ ignored_groups: [1] }), /only text values/)
  assert.equal(preferencesAreDefault(prefs({ dual_audio: true })), false)
})

test('a gapped upgrade sizes only its replacement files and leaves catalog comparisons unchanged', () => {
  const best = candidate('First', 3)
  const other = candidate('Next', 2)
  const local = season(['First', 'Old'])
  local.groups_by_episode = { First: [1, 3, 4, 5, 7, 8, 9, 10, 11, 12], Old: [2, 6] }
  local.sizes_by_episode = { 1: 3 * GB, 2: GB, 6: 2 * GB }
  const result = assess([best, other], prefs(), local)
  const [target] = wantedParts(result)
  assert.deepEqual(
    target.options.map(({ release }) => release.episode_selection?.wanted),
    [
      [2, 6],
      [2, 6],
    ],
  )
  assert.deepEqual(target.options[0].release.selected_files, ['Show - S01E02.mkv', 'Show - S01E06.mkv'])
  assert.equal(seasonGrowth(libraryResult(result)), 3 * GB)
  assert.deepEqual(
    listingChanges(assess([best, other], prefs()), result, { publicOnly: true, settingsChanged: false }).changes,
    [],
  )
  const saved = JSON.parse(JSON.stringify(result))
  assert.deepEqual(wantedParts(normalizeResults([saved])[0]), wantedParts(result))
  delete saved.releases[0].selected_files
  assert.equal(normalizeResults([saved])[0].releases[0].episode_selection?.scope, 'inseparable')
})

test('a two-episode video may not silently overwrite an episode that is settled', () => {
  const best = candidate('First', 3)
  best.source_files!.splice(0, 2, { name: 'Show.S01E01E02.1080p.BluRay.mkv', length: 6 * GB })
  best.file_count = 11
  const local = season(['First', 'Old'])
  local.groups_by_episode = { First: [1], Old: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] }
  const result = assess([best], prefs(), local)
  assert.equal(upgradeAvailable(result), true)
  assert.equal(result.releases[0].episode_selection?.scope, 'inseparable')
  assert.deepEqual(wantedParts(result), [])
})

test('accepting alternatives assigns every episode to the complete release in one bulk row', () => {
  const { short, whole } = mixedReleases()
  const result = assess([short, whole], prefs({ accept_alternatives: true }))
  const wanted = wantedParts(result)
  assert.equal(wanted.length, 1)
  assert.equal(wanted[0].options[0].release.releaseGroup, 'Whole')
  assert.equal(wanted[0].options[0].release.episode_selection?.wanted.length, 12)
  assert.equal(wanted[0].options[0].release.episode_selection?.scope, undefined)
})

test('a public replacement on one stretch keeps the private target where it is the only release', () => {
  const { short } = mixedReleases()
  const result = assess([privateBest, short], prefs(), ['Old'], 'reachable', [])
  assert.deepEqual(
    wantedParts(result).map(({ options }) => {
      const { release } = options[0]
      return [release.releaseGroup, release.episode_selection?.wanted]
    }),
    [
      ['First', [1, 2, 3, 4, 5, 6]],
      ['Vault', [7, 8, 9, 10, 11, 12]],
    ],
  )
})

test('a longer batch from the same group keeps its own files for the later episodes', () => {
  const { short, whole } = mixedReleases('Same', 'Same')
  whole.source_files!.splice(0, 6, ...short.source_files!)
  whole.size = 24 * GB
  for (const release of [short, whole])
    release.torrent_files = [{ hash: release.info_hashes[0], files: release.source_files! }]
  const local = season(['Same'])
  local.groups_by_episode = { Same: [1, 2, 3, 4, 5, 6] }
  const result = assess([short, whole], prefs(), local)
  for (const listing of [result, normalizeResults([result])[0]]) {
    const wanted = wantedParts(listing)
    assert.equal(wanted.length, 1)
    const { release } = wanted[0].options[0]
    assert.deepEqual(release.info_hashes, whole.info_hashes)
    assert.deepEqual(
      release.selected_files,
      whole.source_files!.slice(6).map(file => file.name),
    )
  }
})

test('the size of another episode in the same release cannot verify a local file', () => {
  const { short, whole, local } = mixedReleases()
  whole.source_files![7].length += 123
  whole.size += 123
  const result = assess([short, whole], prefs(), local)
  assert.deepEqual(
    wantedParts(result).map(part => part.options[0].release.episode_selection?.wanted),
    [[8]],
  )
})

test('public mode keeps the held episodes of a partial private best without offering the private release', () => {
  const { short, whole, local } = mixedReleases()
  const vault = { ...short, tracker: 'AB', info_hashes: ['<redacted>'] }
  local.files!.splice(5, 1)
  local.groups_by_episode!.First.pop()
  const result = assess([vault, whole], prefs(), local)
  assert.deepEqual(
    wantedParts(result).map(part =>
      part.options.map(({ release }) => [release.releaseGroup, release.episode_selection?.wanted]),
    ),
    [[['Whole', [6]]]],
  )
  local.groups_by_episode!.Whole.push(6)
  assert.equal(upgradeAvailable(assess([vault, whole], prefs(), local)), false)
})

test('public mode claims no upgrade for an episode that only a private copy of the owned release has', () => {
  const episodes = season().episode_numbers!
  const others = episodes.filter(episode => episode !== 7)
  const vault = candidate('Crow', 1, { tracker: 'AB', info_hashes: ['<redacted>'], is_best: false })
  vault.source_files = vault.source_files!.map((file, index) => ({ ...file, length: GB + index }))
  const files = vault.source_files.filter((_, index) => index !== 6)
  const onNyaa = candidate('Crow', 1, { source_files: files, file_count: 11 })
  const heldBy = (groupOf7: string) => {
    const local = season(['Crow'])
    local.groups_by_episode = groupOf7 === 'Crow' ? { Crow: episodes } : { Crow: others, [groupOf7]: [7] }
    local.files = episodes.map(episode => ({
      episodes: [episode],
      group: episode === 7 ? groupOf7 : 'Crow',
      size: episode === 7 && groupOf7 !== 'Crow' ? 5 : GB + episode - 1,
    }))
    return assess([onNyaa, vault], prefs(), local)
  }
  const missing = heldBy('Old')
  assert.equal(upgradeAvailable(missing), false)
  assert.deepEqual(offers(missing), [])
  assert.deepEqual(seasonPart(missing, '')?.uncoveredEpisodes, [7])
  assert.equal(seasonStatus(missing).label, 'Partially on SeaDex')
  assert.equal(heldBy('Crow').status, 'best', 'The private copy still settles the episode once it is held')
})

test('when only the target counts, a release is not offered for episodes the library already holds from it', () => {
  const target = candidate('Holomux', 3)
  const other = candidate('UDF', 1)
  const local = season(['Holomux', 'UDF'])
  const episodes = local.episode_numbers!
  const strict = prefs({ strict: true })
  local.groups_by_episode = { Holomux: episodes.slice(0, 6), UDF: episodes.slice(6) }
  assert.deepEqual(offers(assess([target, other], strict, local)), [[['Holomux', episodes.slice(6)]]])

  local.groups_by_episode = { Holomux: episodes.slice(0, 6), UDF: episodes.slice(7) }
  assert.deepEqual(
    offers(assess([target, other], strict, local)),
    [
      [
        ['Holomux', episodes.slice(6)],
        ['UDF', episodes.slice(6)],
      ],
    ],
    'A release holding only some of them can still fetch the rest',
  )

  const onAB = { ...target, tracker: 'AB', info_hashes: ['<redacted>'] }
  local.groups_by_episode = { Holomux: episodes.slice(0, 11), UDF: [12] }
  assert.deepEqual(
    offers(assess([onAB, coveringOnly(other, 7, 12)], strict, local, 'private')),
    [[['Holomux', [12]]]],
    'A private target is not dropped for a public release the library holds',
  )
})

test('two best releases remain choices for the same missing episodes when one already settles its own stretch', () => {
  const left = candidate('Left', 3)
  const right = candidate('Right', 2)
  left.source_files = left.source_files!.slice(0, 8)
  right.source_files = right.source_files!.slice(4)
  left.file_count = right.file_count = 8
  left.size = 24 * GB
  right.size = 16 * GB
  const local = season(['Left', 'Right'])
  local.groups_by_episode = { Left: [1, 2, 3, 4], Right: [9, 10, 11, 12] }
  for (const size of ['largest', 'smallest'] as const) {
    const result = assess([left, right], prefs({ size }), local)
    const wanted = wantedParts(result)
    assert.equal(wanted.length, 1)
    assert.deepEqual(
      wanted[0].options.map(({ release }) => release.releaseGroup),
      size === 'largest' ? ['Left', 'Right'] : ['Right', 'Left'],
    )
    for (const { release } of wanted[0].options) assert.deepEqual(release.episode_selection?.wanted, [5, 6, 7, 8])
  }
})

test('the replacement size stays unknown when a held episode has no reported size', () => {
  const { short, whole, local } = mixedReleases()
  local.sizes_by_episode = { 1: 3 * GB }
  local.groups_by_episode!.First.splice(1, 1)
  local.groups_by_episode!.Old = [2]
  local.files!.splice(1, 1)
  const result = assess([short, whole], prefs(), local)
  assert.equal(wantedParts(result)[0].options[0].release.episode_selection?.local_size, undefined)
  assert.equal(seasonGrowth(libraryResult(result)), null)
})
