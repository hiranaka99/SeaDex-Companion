import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { DEFAULT_CONFIG } from '../../server/config.js'
import { currentResults } from '../../server/current-results.js'
import { buildScanHistoryEntry } from '../../server/history.js'
import { autoNotifyNew, type NotifiedResult } from '../../server/notifications.js'
import { NOTIFIED_FILE, RELEASE_CHANGES_FILE, RESULTS_FILE, USER_RULES_FILE } from '../../server/paths.js'
import type { ProwlarrIndexer } from '../../server/prowlarr.js'
import type { ScanComparison } from '../../server/scan-comparison.js'
import type { ScanReading } from '../../server/import-follow.js'
import { createScanService, type ScanDependencies } from '../../server/scan.js'
import { scanCoordinator } from '../../server/scan-coordinator.js'
import { saveUserRules } from './user-rules.js'
import type { ReleaseChangeDetail, ScanHistoryChange, ScanHistoryEntry } from '../../shared/contracts.js'
import type { ChainEntry, Config, LocalItem, ReleaseCandidate, ScanScope } from '../../server/types.js'
import { stubAniList } from './anilist.js'
import { failingWrites } from './failing-writes.js'
import { resetRuntimeForTests } from './runtime.js'
import { seadexEntry } from './seadex-entry.js'
import { withEpisodes } from './library-items.js'

export const GB = 1024 ** 3
const total = (counts: readonly number[]) => counts.reduce((sum, count) => sum + count, 0)
const firstEpisodes = (count: number) => Array.from({ length: count }, (_, index) => index + 1)
const EPISODES = firstEpisodes(12)

export function seasonCandidate(
  group: string,
  episodeGb: number,
  hash: string,
  extra: Partial<ReleaseCandidate> = {},
): ReleaseCandidate {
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
    source_files: EPISODES.map(episode => ({
      name: `Show - S01E${String(episode).padStart(2, '0')}.mkv`,
      length,
    })),
    ...extra,
  }
}

export function splitCandidate(group: string, episodeGb: number, hashes: string[]): ReleaseCandidate {
  const whole = seasonCandidate(group, episodeGb, hashes[0])
  const share = 12 / hashes.length
  return {
    ...whole,
    info_hashes: hashes.map(hash => hash.repeat(40)),
    torrent_files: hashes.map((hash, index) => ({
      hash: hash.repeat(40),
      files: whole.source_files!.slice(index * share, (index + 1) * share),
    })),
  }
}

export type HeldEpisodes = Record<string, number[]>

export function heldTitle(
  id: number,
  title: string,
  groups: HeldEpisodes = { Old: EPISODES },
  episodes: readonly number[] = EPISODES,
  season = 1,
): LocalItem {
  return withEpisodes({
    arr: 'Sonarr',
    id,
    title,
    seasons: {
      [season]: {
        groups: Object.keys(groups),
        size: 12 * GB,
        episode_numbers: [...episodes],
        missing_episode_count: 0,
        groups_by_episode: groups,
        sizes_by_episode: {},
      },
    },
  })
}

const heldMovie = (id: number, title: string): LocalItem => ({
  arr: 'Radarr',
  id,
  title,
  seasons: { 0: { groups: ['Old'], size: GB } },
})

const SECOND_COUR = 1000

function chainOf(id: number, title: string, episodeCounts: readonly number[]): ChainEntry[] {
  const parts = episodeCounts.map((episodeCount, index) => ({
    id: id + index * SECOND_COUR,
    episodeCount,
    titles: [title],
  }))
  return [{ season: 1, id, ids: parts.map(part => part.id), parts, episodeCount: total(episodeCounts) }]
}

/** A season AniList can list as several entries, with the episode count it gives each. */
export interface SplitSeason {
  counts: number[]
  secondReleases: ReleaseCandidate[]
}

export interface ScannedTitle {
  title: string
  movie?: boolean
  releases: ReleaseCandidate[]
  cours?: SplitSeason
  held?: HeldEpisodes
  notes?: string
}

function sonarrAlone(titles: { id: number; title: string; held?: HeldEpisodes }[]): typeof fetch {
  const series = titles.map(({ id, title }) => ({
    id,
    title,
    titleSlug: title.toLowerCase(),
    tags: [],
    seasons: [{ seasonNumber: 1, statistics: { sizeOnDisk: 12 * GB } }],
  }))
  const episodes = (seriesId: number) => {
    const { held = { Old: EPISODES } } = titles.find(({ id }) => id === seriesId)!
    return EPISODES.map(episodeNumber => {
      const releaseGroup = Object.keys(held).find(group => held[group].includes(episodeNumber))
      return {
        seasonNumber: 1,
        episodeNumber,
        airDateUtc: '2020-01-05T09:00:00Z',
        ...(releaseGroup
          ? { episodeFileId: episodeNumber, episodeFile: { id: episodeNumber, size: GB, releaseGroup } }
          : { episodeFileId: 0 }),
      }
    })
  }
  return async input => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.host !== 'sonarr') return new Response('unavailable', { status: 400 })
    if (url.pathname === '/api') return Response.json({ current: 'v3' })
    if (url.pathname === '/api/v3/series') return Response.json(series)
    if (url.pathname === '/api/v3/episode') return Response.json(episodes(Number(url.searchParams.get('seriesId'))))
    return new Response('not found', { status: 404 })
  }
}

export function scannedLibrary(
  titles: ScannedTitle[],
  settings: Partial<Config> = {},
  indexers: ProwlarrIndexer[] = [],
) {
  const shown = new Map(titles.map((title, index) => [title.title, { id: index + 1, ...title }]))
  rmSync(NOTIFIED_FILE, { force: true })
  let clock = 0
  const announced: NotifiedResult[][] = []
  const history: ScanHistoryEntry[] = []
  const comparisons: ScanComparison[] = []
  let reading: ScanReading | undefined
  const seasons = new Map<string, number>()
  const unmatched = new Set<string>()
  const episodes = new Map(
    titles.flatMap(({ title, cours }) => (cours ? [[title, firstEpisodes(total(cours.counts))]] : [])),
  )
  const entryId = (title: string) => 41 + shown.get(title)!.id
  const dependencies: ScanDependencies = {
    seadexBest: async () =>
      new Map(
        [...shown.values()].flatMap(({ title, releases, cours, notes }) =>
          [releases, cours?.secondReleases ?? []].flatMap((listed, index) => {
            const id = entryId(title) + index * SECOND_COUR
            return listed.length
              ? [[id, seadexEntry(listed, { url: `https://seadex.moe/${id}/`, notes })] as const]
              : []
          }),
        ),
      ),
    localItems: async (_config, scope: ScanScope = {}) =>
      [...shown.values()]
        .map(({ id, title, movie, held }) =>
          movie ? heldMovie(id, title) : heldTitle(id, title, held, episodes.get(title), seasons.get(title)),
        )
        .filter(item => !scope.sonarr || scope.sonarr.includes(item.id)),
    anilist: stubAniList({
      chain: title => {
        const { movie, cours } = shown.get(title)!
        return unmatched.has(title) ? [] : chainOf(entryId(title), title, cours?.counts ?? [movie ? 1 : 12])
      },
    }),
    prowlarrIndexers: async () => indexers,
    now: () => (clock += 60 * 60_000),
    onScanFinished: () => {},
    syncArrTags: async () => ({ updated: 0, errors: {} }) as never,
    unmonitorBestOwned: async () => ({ updated: 0, errors: {} }) as never,
    settleImports: (_results, _now, { scan } = {}) => {
      reading = scan
      return 0
    },
    recordReleaseChanges: async comparison => {
      comparisons.unshift(comparison)
    },
    recordScanHistory: async (comparison, runAt, _file, trigger, metadata) => {
      const entry = buildScanHistoryEntry(comparison, runAt, trigger, metadata)
      history.unshift(entry)
      return entry
    },
    autoNotifyNew: (config, results, comparison) =>
      autoNotifyNew(config, results, comparison, async (_webhook, results, onSent) => {
        announced.push(results)
        for (const result of results) onSent?.(result)
        return results.length
      }),
  }
  const service = createScanService(dependencies)
  const config: Config = {
    ...DEFAULT_CONFIG,
    sonarr_url: 'http://sonarr/api/v3',
    notify_enabled: true,
    webhook: 'https://discord.example/webhook',
    ...settings,
  }
  const season = (title: string) => {
    const found = currentResults().results.find(result => result.title === title)
    assert.ok(found, `${title} is in the results`)
    return found
  }
  return {
    season,
    list(title: string, releases: ReleaseCandidate[]) {
      shown.get(title)!.releases = releases
    },
    hold(title: string, held: HeldEpisodes) {
      shown.get(title)!.held = held
    },
    addEpisodes(title: string, count = 1) {
      const listed = episodes.get(title) ?? EPISODES
      episodes.set(title, firstEpisodes(listed.length + count))
    },
    listEpisodes(title: string, count: number) {
      episodes.set(title, firstEpisodes(count))
    },
    countCours(title: string, counts: SplitSeason['counts']) {
      shown.get(title)!.cours!.counts = counts
    },
    onlySeason(title: string, number: number) {
      seasons.set(title, number)
    },
    unmatch(title: string) {
      unmatched.add(title)
    },
    match(title: string) {
      unmatched.delete(title)
    },
    async scan(changes: Partial<Config> = {}, scope: ScanScope = {}) {
      announced.length = 0
      await service.run({ ...config, ...changes }, 'manual', scope)
      await scanCoordinator().postScanSettled()
      assert.equal(scanCoordinator().statusFields().error, null, 'The scan finished')
    },
    async scanWithRadarrDown(changes: Partial<Config> = {}) {
      announced.length = 0
      const original = globalThis.fetch
      globalThis.fetch = sonarrAlone([...shown.values()].filter(({ movie }) => !movie))
      try {
        await createScanService({ ...dependencies, localItems: undefined }).run({
          ...config,
          ...changes,
          sonarr_key: 'key',
          radarr_url: 'http://radarr',
          radarr_key: 'key',
        })
        await scanCoordinator().postScanSettled()
      } finally {
        globalThis.fetch = original
      }
      const { error, source_errors } = scanCoordinator().statusFields()
      assert.deepEqual([error, Object.keys(source_errors)], [null, ['Radarr']], 'The scan is partial')
    },
    async failedScan() {
      announced.length = 0
      await failingWrites(RESULTS_FILE, () => service.run(config, 'manual'))
      await scanCoordinator().postScanSettled()
      assert.equal(scanCoordinator().statusFields().error, 'The disk is full', 'The scan failed')
    },
    announced: (): NotifiedResult[] => announced.flat(),
    titlesRead: () =>
      [...shown.values()]
        .map(({ id, movie }) => `${movie ? 'Radarr' : 'Sonarr'}:item${id}`)
        .filter(key => reading?.readTitle(key)),
    recordedChanges(title: string): ReleaseChangeDetail[] {
      return comparisons[0].seasons
        .filter(({ current }) => current.title === title)
        .flatMap(({ releaseChanges }) => releaseChanges)
    },
    historyChanges: (): ScanHistoryChange[] => history[0]?.changes ?? [],
  }
}

const SCAN_FILES = [RESULTS_FILE, USER_RULES_FILE, RELEASE_CHANGES_FILE, NOTIFIED_FILE]

export function isolateScans(hooks: {
  beforeEach(fn: () => Promise<void>): void
  afterEach(fn: () => Promise<void>): void
}): void {
  const saved = SCAN_FILES.map(file => [file, existsSync(file) ? readFileSync(file) : null] as const)
  hooks.beforeEach(async () => {
    resetRuntimeForTests()
    for (const file of SCAN_FILES) rmSync(file, { force: true })
    saveUserRules({ mappings: {}, exclusions: [] })
  })
  hooks.afterEach(async () => {
    saveUserRules({ mappings: {}, exclusions: [] })
    for (const [file, content] of saved) {
      if (content) writeFileSync(file, content)
      else rmSync(file, { force: true })
    }
    resetRuntimeForTests()
  })
}
