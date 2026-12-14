import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { DEFAULT_CONFIG } from '../server/config.js'
import { currentResults } from '../server/current-results.js'
import { buildScanHistoryEntry } from '../server/history.js'
import { autoNotifyNew, type NotifiedResult } from '../server/notifications.js'
import { RELEASE_CHANGES_FILE, RESULTS_FILE, USER_RULES_FILE } from '../server/paths.js'
import { createScanService } from '../server/scan.js'
import { scanCoordinator } from '../server/scan-coordinator.js'
import { loadUserRules, saveUserRules, setExclusion } from '../server/user-rules.js'
import { ignoreTargets } from '../shared/ignore-targets.js'
import { seasonIgnoreKind } from '../shared/season-parts.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import { stubAniList } from './support/anilist.js'
import { resetRuntimeForTests } from './support/runtime.js'
import { seadexEntry } from './support/seadex-entry.js'
import type { ScanHistoryEntry } from '../shared/contracts.js'
import type { ChainEntry, Config, LocalItem, ReleaseCandidate, ScanScope } from '../server/types.js'

// An ignore set "until SeaDex changes" ends once a scan finds other targets for its season or part (see **Ignored**
// in GLOSSARY.md and ADR 0005). These scans run with a stubbed SeaDex catalog and library and the real ignore rules.

const GB = 1024 ** 3

/** A twelve-episode release of Show whose episodes have the given size, and its own torrent hash. */
function candidate(group: string, episodeGb: number, hash: string, extra: Partial<ReleaseCandidate> = {}) {
  const length = Math.round(episodeGb * GB)
  return {
    releaseGroup: group,
    tracker: 'Nyaa',
    quality: '1080p Blu-ray',
    tags: [],
    size: length * 12,
    file_count: 12,
    info_hashes: [hash.repeat(40)],
    is_best: true,
    source_files: Array.from({ length: 12 }, (_, index) => ({
      name: `Show - S01E${String(index + 1).padStart(2, '0')}.mkv`,
      length,
    })),
    ...extra,
  } satisfies ReleaseCandidate
}

/** SeaDex's two best releases: the default "largest" preference picks Remux, "smallest" picks Encode. */
const remux = candidate('Remux', 6, 'a')
const encode = candidate('Encode', 1.5, 'b')

const episodes = Array.from({ length: 12 }, (_, index) => index + 1)
/** A library title whose twelve episodes are an older release, so SeaDex's best is an upgrade. */
const libraryTitle = (id: number, title: string): LocalItem => ({
  arr: 'Sonarr',
  id,
  title,
  seasons: {
    1: {
      groups: ['Old'],
      size: 12 * GB,
      episode_numbers: episodes,
      episode_count: 12,
      missing_episode_count: 0,
      groups_by_episode: { Old: episodes },
      sizes_by_episode: {},
    },
  },
})
const chainOf = (id: number): ChainEntry[] => [
  { season: 1, id, ids: [id], parts: [{ id, episodeCount: 12 }], episodeCount: 12 },
]

/** Show (Sonarr item 1, AniList 42) and Other (item 2, AniList 43), each listed with SeaDex's releases given here. */
function library() {
  const listings = new Map<number, ReleaseCandidate[]>([
    [42, [remux, encode]],
    [43, [remux, encode]],
  ])
  let clock = 0
  /** Saving the scan's release changes fails, so the scan fails after it assessed every title. */
  let failSaving = false
  const notified = new Set<string>()
  const announced: NotifiedResult[][] = []
  const history: ScanHistoryEntry[] = []
  const service = createScanService({
    seadexBest: async () =>
      new Map([...listings].map(([id, releases]) => [id, seadexEntry(releases, { url: `https://seadex.moe/${id}/` })])),
    localItems: async (_config, scope: ScanScope = {}) =>
      [libraryTitle(1, 'Show'), libraryTitle(2, 'Other')].filter(
        item => !scope.sonarrIds || scope.sonarrIds.includes(item.id),
      ),
    anilist: stubAniList({ chain: title => chainOf(title === 'Show' ? 42 : 43) }),
    // A scan of single titles reuses a catalog loaded in the last 15 minutes; every scan here reads SeaDex anew.
    now: () => (clock += 60 * 60_000),
    onScanFinished: () => {},
    syncArrTags: async () => ({ updated: 0, errors: {} }) as never,
    unmonitorBestOwned: async () => ({ updated: 0, errors: {} }) as never,
    settleImports: () => 0,
    recordReleaseChanges: async () => {
      if (failSaving) throw new Error('The disk is full')
    },
    recordScanHistory: async (comparison, runAt, _file, trigger, metadata) => {
      const entry = buildScanHistoryEntry(comparison, runAt, trigger, metadata)
      history.unshift(entry)
      return entry
    },
    autoNotifyNew: (config, results, comparison) =>
      autoNotifyNew(config, results, comparison, {
        load: () => new Set(notified),
        save: keys => {
          notified.clear()
          for (const key of keys) notified.add(key)
        },
        send: async (_webhook, results, onSent) => {
          announced.push(results)
          for (const result of results) onSent?.(result)
          return results.length
        },
      }),
  })
  const config: Config = {
    ...DEFAULT_CONFIG,
    sonarr_url: 'http://sonarr/api/v3',
    notify_enabled: true,
    webhook: 'https://discord.example/webhook',
  }
  const season = (title: string) => {
    const found = currentResults().results.find(result => result.title === title)
    assert.ok(found, `${title} is in the results`)
    return found
  }
  return {
    listings,
    history,
    announced,
    season,
    async scan(changes: Partial<Config> = {}, scope: ScanScope = {}) {
      announced.length = 0
      await service.run({ ...config, ...changes }, 'manual', scope)
      await scanCoordinator().postScanSettled()
      assert.equal(scanCoordinator().statusFields().error, null, 'The scan finished')
    },
    /** A scan that fails once it has assessed every title, while it saves what it found. */
    async failedScan() {
      announced.length = 0
      failSaving = true
      try {
        await service.run(config, 'manual')
        await scanCoordinator().postScanSettled()
      } finally {
        failSaving = false
      }
      assert.equal(scanCoordinator().statusFields().error, 'The disk is full', 'The scan failed')
    },
    /** Ignores the title's season until SeaDex changes, as the ignore route sets it: against its targets now. */
    ignoreUntilChanged(title: string) {
      const result = season(title)
      return setExclusion(result.library_key!, 1, '', true, ignoreTargets(result, ''))
    },
    /** Ignores a season the title had until SeaDex changes, as a rule saved when the season was in the results. */
    ignoreGoneSeason(title: string, seasonNumber: number) {
      const result = season(title)
      return setExclusion(result.library_key!, seasonNumber, '', true, ignoreTargets(result, ''))
    },
    ignoreAlways(title: string) {
      return setExclusion(season(title).library_key!, 1, '', true)
    },
    /** The kind of ignore the current results read for the title's season, or null when it is not ignored. */
    ignored(title: string) {
      return seasonIgnoreKind(season(title)) ?? null
    },
    /** The latest scan's history lines that end an ignore. */
    endedLines() {
      return (history[0]?.changes ?? []).flatMap(change =>
        (change.details ?? [])
          .filter(line => line.includes('no longer ignored'))
          .map(line => `${change.title}: ${line}`),
      )
    },
  }
}

describe('an ignore until SeaDex changes', () => {
  const saved = [RESULTS_FILE, USER_RULES_FILE, RELEASE_CHANGES_FILE].map(
    file => [file, existsSync(file) ? readFileSync(file) : null] as const,
  )
  beforeEach(async () => {
    resetRuntimeForTests()
    for (const [file] of saved) rmSync(file, { force: true })
    await saveUserRules({ mappings: {}, exclusions: [] })
  })
  afterEach(async () => {
    await saveUserRules({ mappings: {}, exclusions: [] })
    for (const [file, content] of saved) {
      if (content) writeFileSync(file, content)
      else rmSync(file, { force: true })
    }
    resetRuntimeForTests()
  })

  test('ends when SeaDex marks a new best release that becomes the target, and scan history says why', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    await show.scan()
    assert.equal(show.ignored('Show'), 'until_targets_change', 'Nothing changed, so the ignore holds')
    assert.deepEqual(show.endedLines(), [])

    show.listings.set(42, [{ ...remux, is_best: false }, { ...encode, is_best: false }, candidate('Newer', 8, 'c')])
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
  })

  test("ends when the target's torrent is replaced, such as by a v2", async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.listings.set(42, [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode])
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
  })

  test('ends when SeaDex leaves the season no target', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.listings.delete(42)
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
  })

  test('ends when changed release preferences pick another release, and scan history says so', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    await show.scan({ release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, size: 'smallest' } })
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ['Show: S01 no longer ignored: your preferences now pick another release'])
  })

  test('holds when only a release that is not a target changes', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.listings.set(42, [remux, encode, candidate('Dub', 2, 'e', { is_best: false, dual_audio: true })])
    await show.scan()
    assert.equal(show.ignored('Show'), 'until_targets_change', 'A new alternative the app would not pick')
    show.listings.set(42, [remux, { ...encode, info_hashes: ['f'.repeat(40)] }])
    await show.scan()
    assert.equal(show.ignored('Show'), 'until_targets_change', 'A replaced torrent of a release that is no target')
    assert.deepEqual(show.endedLines(), [])
  })

  test("a scan of a single title ends that title's ignore and leaves other titles' ignores alone", async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    await show.ignoreUntilChanged('Other')
    const replaced = [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode]
    show.listings.set(42, replaced)
    show.listings.set(43, replaced)
    await show.scan({}, { sonarrIds: [1] })
    assert.equal(show.ignored('Show'), null)
    assert.equal(show.ignored('Other'), 'until_targets_change', 'Other was not assessed')
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
    await show.scan()
    assert.equal(show.ignored('Other'), null, 'The next scan that assesses Other ends its ignore')
    assert.deepEqual(show.endedLines(), ["Other: S01 no longer ignored: SeaDex's target changed"])
  })

  test('an ended ignore comes back as wanted and is announced again, with what changed', async () => {
    const show = library()
    await show.scan()
    assert.deepEqual(
      show.announced.flat().map(result => result.title),
      ['Show', 'Other'],
      'The upgrades are announced once',
    )
    await show.ignoreUntilChanged('Show')
    await show.scan()
    assert.equal(show.announced.flat().length, 0, 'Nothing is announced')
    show.listings.set(42, [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode])
    await show.scan()
    assert.deepEqual(
      show.announced.flat().map(result => [result.title, result.change_details]),
      [['Show', ['Remux (Nyaa) · Torrent changed']]],
    )
  })

  test('an ended ignore with no upgrade left announces nothing', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.listings.delete(42)
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.equal(show.announced.flat().length, 0, 'Nothing is announced')
  })

  test('ends when the season is no longer in the results of its title, and announces nothing', async () => {
    const show = library()
    await show.scan()
    await show.ignoreGoneSeason('Show', 2)
    assert.ok(loadUserRules().exclusions.includes('Sonarr:item1:2:*'), 'The rule on the gone season is stored')
    await show.scan()
    assert.deepEqual(loadUserRules().exclusions, [], 'No stale rule lingers')
    assert.equal(loadUserRules().ignore_targets, undefined)
    assert.equal(show.announced.flat().length, 0, 'Nothing is announced')
  })

  test('a scan that fails after assessing its titles ends no ignore, and the next scan ends it as usual', async () => {
    const show = library()
    await show.scan()
    await show.ignoreUntilChanged('Show')
    show.listings.set(42, [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode])
    await show.failedScan()
    assert.equal(show.ignored('Show'), 'until_targets_change', 'The failed scan ended nothing')
    await show.scan()
    assert.equal(show.ignored('Show'), null)
    assert.deepEqual(show.endedLines(), ["Show: S01 no longer ignored: SeaDex's target changed"])
    assert.deepEqual(
      show.announced.flat().map(result => [result.title, result.change_details]),
      [['Show', ['Remux (Nyaa) · Torrent changed']]],
    )
  })

  test('an ignore always never ends', async () => {
    const show = library()
    await show.scan()
    await show.ignoreAlways('Show')
    show.listings.set(42, [{ ...remux, info_hashes: ['d'.repeat(40)] }, encode])
    await show.scan()
    await show.scan({ release_preferences: { ...DEFAULT_RELEASE_PREFERENCES, size: 'smallest' } })
    show.listings.delete(42)
    await show.scan()
    assert.equal(show.ignored('Show'), 'always')
    assert.deepEqual(show.endedLines(), [])
  })
})
