import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { libraryKeyScope, loadLocalLibrary } from '../server/library.js'
import { CONFIG_FILE, RESULTS_FILE, SECRETS_KEY_FILE } from '../server/paths.js'
import { ANILIST_CACHE_TTL, createAniList, type AniListTitleRequest } from '../server/anilist.js'
import { DEFAULT_CONFIG, loadConfig, saveConfig } from '../server/config.js'
import { buildScanHistoryEntry } from '../server/history.js'
import { assessmentSignature, createScanService, type ScanDependencies } from '../server/scan.js'
import {
  beginScanResults,
  committedResults,
  currentResults,
  discardScanResults,
  loadResultSettings,
} from '../server/current-results.js'
import { createScanCoordinator, scanCoordinator } from '../server/scan-coordinator.js'
import { scanRequests } from '../server/http.js'
import { recentLog } from '../server/logging.js'
import type { ProwlarrIndexer } from '../server/prowlarr.js'
import type { ScanHistoryEntry } from '../shared/contracts.js'
import type { Config, JsonObject, LocalItem, ReleaseCandidate, ResultItem } from '../server/types.js'
import { metadataPages, parseGraphQL, stubAniList, testAniListRuntime } from './support/anilist.js'
import { resultItem, seedResults } from './support/results.js'
import { seadexEntry } from './support/seadex-entry.js'
import { withEpisodes } from './support/library-items.js'

function media(id: number, sequels: number[] = []): JsonObject {
  return {
    id,
    type: 'ANIME',
    format: 'TV',
    episodes: 2,
    title: { english: `Anime ${id}` },
    relations: { edges: sequels.map(next => ({ relationType: 'SEQUEL', node: { id: next, type: 'ANIME' } })) },
  }
}

function scanFixture(overrides: ScanDependencies) {
  return createScanService({
    seadexBest: async () => new Map(),
    loadUserRules: () => ({ mappings: {}, exclusions: [] }),
    recordReleaseChanges: async () => {},
    autoNotifyNew: async () => 0,
    recordScanHistory: async (comparison, at, _file, trigger, metadata) =>
      buildScanHistoryEntry(comparison, at, trigger, metadata),
    ...overrides,
  })
}

function hundredTitleScan(cacheFile?: string) {
  createScanCoordinator()
  const requests: number[][] = []
  const clock = { now: 1_000_000 }
  const items: LocalItem[] = Array.from({ length: 100 }, (_, index) => ({
    arr: 'Sonarr',
    id: index + 1,
    title: `Anime ${index + 1}`,
    seasons: { 1: { groups: [], size: 0 } },
  }))
  if (cacheFile) {
    const seeded: JsonObject = {}
    for (const item of items) seeded[`lookup:v3:${item.title}`] = { id: item.id, format: 'TV' }
    writeFileSync(cacheFile, JSON.stringify(seeded))
  }
  const anilist = createAniList({
    cacheFile,
    now: () => clock.now,
    sleep: async delay => {
      clock.now += delay
    },
    fetch: async (_url, init) => {
      const { pages } = parseGraphQL(init)
      requests.push(pages.map(ids => ids.length))
      return Response.json({ data: metadataPages(pages, media) })
    },
  })
  return { items, anilist, requests, clock }
}

test('a 100-title scan refreshes two pages in one request and reuses them on the next scan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seadex-scan-100-'))
  const { items, anilist, requests, clock } = hundredTitleScan(join(dir, 'anilist_cache.json'))
  const service = scanFixture({
    localItems: async () => items,
    anilist,
  })
  try {
    await seedResults([])
    await service.run(DEFAULT_CONFIG)
    assert.equal(scanCoordinator().statusFields().error, null)
    assert.equal(currentResults().results.length, 100)
    assert.ok(currentResults().results.every(result => result.match_status === 'matched'))
    assert.deepEqual(requests, [[50, 50]])
    assert.equal(clock.now, 1_000_000)
    await service.run(DEFAULT_CONFIG)
    assert.equal(requests.length, 1, 'The warm scan needs no additional AniList requests')
    clock.now += ANILIST_CACHE_TTL
    await service.run(DEFAULT_CONFIG)
    assert.equal(scanCoordinator().statusFields().error, null)
    assert.deepEqual(
      requests,
      [
        [50, 50],
        [50, 50],
      ],
      'Daily expiry still refreshes all metadata',
    )
  } finally {
    anilist.discard()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('metadata expiring while the catalog loads refreshes together before resolving any title', async () => {
  const { items, anilist, requests, clock } = hundredTitleScan()
  const service = scanFixture({
    anilist,
    localItems: async () => items,
    loadUserRules: () => ({
      mappings: Object.fromEntries(items.slice(1).map(item => [`Sonarr:item${item.id}`, item.id])),
      season_mappings: { 'Sonarr:item1:1': [1] },
      exclusions: [],
    }),
    seadexBest: async () => {
      await new Promise(resolve => setImmediate(resolve))
      clock.now += 3000
      return new Map()
    },
  })
  await seedResults([])
  await service.run(DEFAULT_CONFIG)
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.deepEqual(requests, [[50, 50]])
  clock.now = 1_000_000 + ANILIST_CACHE_TTL - 1000
  await service.run(DEFAULT_CONFIG)
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.deepEqual(requests, [
    [50, 50],
    [50, 50],
  ])
  assert.equal(currentResults().results.length, 100)
  assert.equal(clock.now, 1_000_000 + ANILIST_CACHE_TTL + 2000)
})

test('a cold scan of multi-season titles loads their sequels in batches across titles', async () => {
  createScanCoordinator()
  const batches: number[][] = []
  const searches: string[] = []
  const items: LocalItem[] = Array.from({ length: 60 }, (_, index) => ({
    arr: 'Sonarr',
    id: index + 1,
    title: `Anime ${index + 1}`,
    seasons: { 1: { groups: [], size: 0 }, 2: { groups: [], size: 0 }, 3: { groups: [], size: 0 } },
  }))
  const sequelOf = (id: number) => (id < 1000 ? [id + 1000] : id < 2000 ? [id + 1000] : [])
  const anilist = createAniList({
    cacheFile: null,
    now: () => 1_000_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { variables, pages } = parseGraphQL(init)
      if (!pages.length) {
        const title = String(variables.t)
        searches.push(title)
        return Response.json({ data: { Page: { media: [media(Number(title.split(' ')[1]))] } } })
      }
      batches.push(...pages)
      return Response.json({ data: metadataPages(pages, id => media(id, sequelOf(id))) })
    },
  })
  const service = scanFixture({
    localItems: async () => items,
    loadUserRules: () => ({ mappings: { 'Sonarr:item1': 61 }, exclusions: [] }),
    anilist,
  })
  await seedResults([])
  await service.run(DEFAULT_CONFIG)
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.equal(searches.length, 59, 'Each title without an override is looked up once')
  assert.deepEqual(
    batches.map(batch => batch.length),
    [1, 50, 9, 50, 10, 50, 10],
    "After the override's entry, each level of sequels loads in pages of 50 shared by all titles",
  )
  const seasons = (title: string) =>
    currentResults()
      .results.filter(result => result.title === title)
      .map(result => [result.season, result.anilist_id])
  assert.deepEqual(seasons('Anime 7'), [
    [1, 7],
    [2, 1007],
    [3, 2007],
  ])
  assert.deepEqual(seasons('Anime 1'), [
    [1, 61],
    [2, 1061],
    [3, 2061],
  ])
})

test('a running scan publishes each title once and keeps the results it already published', async () => {
  createScanCoordinator()
  const items: LocalItem[] = Array.from({ length: 4 }, (_, index) => ({
    arr: 'Sonarr',
    id: index + 1,
    title: `Anime ${index + 1}`,
    seasons: { 1: { groups: [], size: 0 }, 2: { groups: [], size: 0 } },
  }))
  const snapshots: ResultItem[][] = []
  const service = scanFixture({
    localItems: async () => items,
    anilist: stubAniList({
      chain: () => {
        snapshots.push(currentResults().results)
        return []
      },
    }),
  })
  await seedResults([])
  await service.run(DEFAULT_CONFIG)
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.deepEqual(
    snapshots.map(snapshot => snapshot.length),
    [0, 2, 4, 6],
    'Every title publishes its seasons before the next title starts',
  )
  for (const [index, snapshot] of snapshots.entries())
    for (const [position, result] of snapshot.entries())
      assert.equal(
        snapshots.at(-1)![position],
        result,
        `Result ${position} published after title ${index} is not normalized again`,
      )
  assert.equal(currentResults().results.length, 8)
  assert.deepEqual(
    snapshots.map(snapshot => snapshot.length),
    [0, 2, 4, 6],
    'A snapshot a reader holds does not grow with later titles',
  )
  const committed = committedResults().results
  for (const [position, result] of snapshots.at(-1)!.entries())
    assert.equal(committed[position], result, `Result ${position} is committed without being normalized again`)
})

test('a scan copies its results for readers only when they read, and never changes what they hold', async () => {
  await seedResults([
    { key: 'kept', library_key: 'Sonarr:item1' },
    { key: 'dropped', library_key: 'Sonarr:item2' },
  ])
  const kept = committedResults().results[0]
  const scan = beginScanResults(result => result.key === 'kept')
  try {
    assert.equal(currentResults().results.length, 2, 'Readers see the committed results until the first title')
    scan.add([resultItem({ key: 'a1' })])
    scan.add([resultItem({ key: 'a2' }), resultItem({ key: 'a3' })])
    const first = currentResults().results
    assert.deepEqual(
      first.map(result => result.key),
      ['kept', 'a1', 'a2', 'a3'],
    )
    assert.equal(first[0], kept, 'A retained result is passed through as it is')
    assert.equal(currentResults().results, first, 'A read without new titles shares the snapshot')
    scan.add([resultItem({ key: 'a4' })])
    const second = currentResults().results
    assert.deepEqual(
      second.map(result => result.key),
      ['kept', 'a1', 'a2', 'a3', 'a4'],
    )
    assert.equal(first.length, 4, 'The earlier snapshot stays as it was read')
    assert.equal(second[1], first[1], 'A title added earlier is not read again')
  } finally {
    discardScanResults()
  }
  assert.deepEqual(
    currentResults().results.map(result => result.key),
    ['kept', 'dropped'],
  )
})

test('a scan of one library key assesses only that title and reuses a catalog loaded in the last 15 minutes', async () => {
  createScanCoordinator()
  let clock = 5_000_000
  let catalogLoads = 0
  const assessed: string[] = []
  const items: LocalItem[] = [1, 2].map(id => ({
    arr: 'Sonarr',
    id,
    title: `Anime ${id}`,
    seasons: { 1: { groups: [], size: 0 } },
  }))
  const service = scanFixture({
    now: () => clock,
    seadexBest: async () => {
      catalogLoads += 1
      return new Map()
    },
    localItems: async (_config, scope = {}) =>
      items.filter(item => !scope.sonarr || scope.sonarr.includes(Number(item.id))),
    anilist: stubAniList({
      chain: title => {
        assessed.push(title)
        return []
      },
    }),
  })
  await seedResults([])
  await service.run(DEFAULT_CONFIG)
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.deepEqual(assessed, ['Anime 1', 'Anime 2'])
  const untouched = currentResults().results.filter(result => result.library_key === 'Sonarr:item1')
  assessed.length = 0

  clock += 14 * 60_000
  await service.run(DEFAULT_CONFIG, 'manual', libraryKeyScope(DEFAULT_CONFIG, 'Sonarr:item2')!)
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.deepEqual(assessed, ['Anime 2'], 'Only the named title is assessed again')
  assert.equal(catalogLoads, 1, 'A catalog loaded 14 minutes ago is reused')
  assert.deepEqual(
    currentResults().results.filter(result => result.library_key === 'Sonarr:item1'),
    untouched,
    "Other titles' saved results stay as they were",
  )
  assert.equal(
    currentResults().results.find(result => result.library_key === 'Sonarr:item1'),
    untouched[0],
    'A retained result is committed as it was, not normalized again',
  )
  assert.equal(currentResults().results.length, 2)

  clock += 2 * 60_000
  await service.run(DEFAULT_CONFIG, 'manual', libraryKeyScope(DEFAULT_CONFIG, 'Sonarr:item2')!)
  assert.equal(catalogLoads, 2, 'A catalog loaded 16 minutes ago is loaded again')
  await service.run(DEFAULT_CONFIG)
  assert.equal(catalogLoads, 3, 'A full scan always loads the catalog')
})

const REACHABLE: Config = {
  ...DEFAULT_CONFIG,
  tracker_mode: 'reachable',
  prowlarr_enabled: true,
  prowlarr_url: 'http://prowlarr.test',
  prowlarr_key: 'key',
}
const ANIMEBYTES: ProwlarrIndexer = {
  id: 1,
  name: 'AnimeBytes',
  protocol: 'torrent',
  privacy: 'private',
  aliases: ['animebytes'],
}
const privateCatalog = () =>
  new Map([
    [
      42,
      seadexEntry(
        (['AB', 'Nyaa'] as const).map(tracker => ({
          releaseGroup: tracker,
          tracker,
          quality: '1080p',
          tags: [],
          size: 1,
          file_count: 1,
          info_hashes: [tracker === 'AB' ? '<redacted>' : 'a'.repeat(40)],
          is_best: true,
        })),
      ),
    ],
  ])

const untilStopped = (signal: AbortSignal | undefined, stopped: string[], stage: string) =>
  new Promise<never>((_resolve, reject) => {
    assert.ok(signal, `${stage} runs under the scan's signal`)
    signal.addEventListener('abort', () => {
      stopped.push(stage)
      reject(signal.reason)
    })
  })

test("a scan loads the catalog, the library and Prowlarr's indexers at once, and works out coverage once all are in", async () => {
  createScanCoordinator()
  const started: string[] = []
  let finishedBeforeAllStarted = false
  let allStarted!: () => void
  const together = new Promise<void>(resolve => (allStarted = resolve))
  const stage = async <T>(name: string, value: T): Promise<T> => {
    started.push(name)
    if (started.length === 3) allStarted()
    await Promise.race([together, new Promise(resolve => setTimeout(resolve, 200))])
    if (started.length < 3) finishedBeforeAllStarted = true
    return value
  }
  const service = scanFixture({
    seadexBest: () => stage('catalog', privateCatalog()),
    localItems: () =>
      stage('library', [{ arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: { groups: [], size: 0 } } }]),
    prowlarrIndexers: () => stage('prowlarr', [ANIMEBYTES]),
    anilist: stubAniList({ chain: () => [] }),
  })
  await seedResults([])
  await service.run(REACHABLE)
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.deepEqual([...started].sort(), ['catalog', 'library', 'prowlarr'])
  assert.equal(finishedBeforeAllStarted, false, 'No stage waits for another to finish before it starts')
  assert.equal(currentResults().results.length, 1)
  assert.equal(
    loadResultSettings().settings?.assessment,
    assessmentSignature(REACHABLE, ['ab']),
    "The catalog's private trackers that Prowlarr covers are judged against",
  )
})

test('AniList warms the library requests while the catalog and indexers load, then resolves those same requests', async () => {
  createScanCoordinator()
  const warming = Promise.withResolvers<void>()
  const catalog = Promise.withResolvers<ReturnType<typeof privateCatalog>>()
  const indexers = Promise.withResolvers<ProwlarrIndexer[]>()
  const season = { groups: [], size: 0 }
  const episodes = [
    { season: 0, episode: 1, air_date: '2011-02-01' },
    { season: 1, episode: 1 },
    { season: 1, episode: 2, air_date: '2015-04-16' },
    { season: 2, episode: 1, air_date: '2014-01-01' },
  ]
  let warmed: AniListTitleRequest | undefined
  let resolved: AniListTitleRequest | undefined
  const service = scanFixture({
    seadexBest: () => catalog.promise,
    prowlarrIndexers: () => indexers.promise,
    localItems: async () => [{ arr: 'Sonarr', id: 1, title: 'Show', episodes, seasons: { 1: season, 2: season } }],
    loadUserRules: () => ({ mappings: {}, season_mappings: { 'Sonarr:item1:2': [42] }, exclusions: [] }),
    anilist: stubAniList({
      onWarm(requests, onLookup) {
        warmed = requests[0]
        onLookup?.(warmed.title, 0, 1)
        warming.resolve()
      },
      chain(_title, request) {
        resolved = request
        return []
      },
    }),
  })
  await seedResults([])
  const pending = service.run(REACHABLE)
  await warming.promise
  const { message, progress, total } = scanCoordinator().statusFields()
  assert.deepEqual([message, progress, total], ['Looking up on AniList: Show', 0, 1])
  assert.deepEqual(warmed?.requiredSeasons, [1])
  assert.deepEqual(warmed?.manualSeasons, new Map([[2, [42]]]))
  assert.equal(warmed?.firstSeasonYear, 2015)
  assert.equal(resolved, undefined)
  catalog.resolve(privateCatalog())
  indexers.resolve([ANIMEBYTES])
  await pending
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.equal(resolved, warmed)
  assert.equal(loadResultSettings().settings?.assessment, assessmentSignature(REACHABLE, ['ab']))
})

test('an AniList failure stops the catalog and indexers and names the metadata stage', async () => {
  createScanCoordinator()
  const stopped: string[] = []
  const service = scanFixture({
    seadexBest: () => untilStopped(scanRequests.getStore(), stopped, 'catalog'),
    prowlarrIndexers: settings => untilStopped(settings.signal, stopped, 'prowlarr'),
    localItems: async () => [{ arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: { groups: [], size: 0 } } }],
    anilist: stubAniList({
      onWarm() {
        throw new Error('AniList is down')
      },
    }),
  })
  await seedResults([])
  await service.run(REACHABLE)
  assert.deepEqual(stopped.sort(), ['catalog', 'prowlarr'])
  assert.equal(scanCoordinator().statusFields().error, 'AniList is down')
  assert.match(
    recentLog().lines.findLast(line => line.includes('Scan failed'))!,
    /Scan failed while refreshing AniList metadata after [\d.]+s: AniList is down/,
  )
})

test('a catalog failure stops AniList warming and keeps the original failure', async () => {
  createScanCoordinator()
  const stopped: string[] = []
  const warming = Promise.withResolvers<void>()
  const service = scanFixture({
    seadexBest: async () => {
      await warming.promise
      throw new Error('SeaDex is down')
    },
    localItems: async () => [{ arr: 'Sonarr', id: 1, title: 'Show', seasons: { 1: { groups: [], size: 0 } } }],
    anilist: stubAniList({
      onWarm() {
        warming.resolve()
        return untilStopped(scanRequests.getStore(), stopped, 'anilist')
      },
    }),
  })
  await seedResults([])
  await service.run(DEFAULT_CONFIG)
  assert.deepEqual(stopped, ['anilist'])
  assert.equal(scanCoordinator().statusFields().error, 'SeaDex is down')
  assert.match(
    recentLog().lines.findLast(line => line.includes('Scan failed'))!,
    /Scan failed while loading the SeaDex catalog after [\d.]+s: SeaDex is down/,
  )
})

test(
  'cancelling a scan while it loads the catalog, the library and Prowlarr stops all three',
  { timeout: 5000 },
  async () => {
    createScanCoordinator()
    const stopped: string[] = []
    let history: ScanHistoryEntry | undefined
    let started = 0
    let allStarted!: () => void
    const together = new Promise<void>(resolve => (allStarted = resolve))
    const stage = (signal: AbortSignal | undefined, name: string) => {
      if (++started === 3) allStarted()
      return untilStopped(signal, stopped, name)
    }
    const service = scanFixture({
      seadexBest: () => stage(scanRequests.getStore(), 'catalog'),
      localItems: () => stage(scanRequests.getStore(), 'library'),
      prowlarrIndexers: settings => stage(settings.signal, 'prowlarr'),
      recordScanHistory: async (comparison, at, _file, trigger, metadata) =>
        (history = buildScanHistoryEntry(comparison, at, trigger, metadata)),
    })
    try {
      await seedResults([{ key: 'existing', title: 'Existing results' }], 'previous successful scan')
      const previous = committedResults()
      const pending = service.run(REACHABLE)
      await together
      await assert.rejects(service.run(REACHABLE), /already running/)
      assert.equal(scanCoordinator().cancel(), true)
      await pending
      assert.deepEqual(stopped.sort(), ['catalog', 'library', 'prowlarr'])
      assert.equal(scanCoordinator().statusFields().cancelled, true)
      assert.equal(history?.outcome, 'cancelled')
      assert.deepEqual(committedResults(), previous, 'Nothing is committed')
    } finally {
      await seedResults([])
    }
  },
)

test(
  'a scan stage that fails while the others load stops them and fails the scan, naming the stage',
  { timeout: 5000 },
  async () => {
    createScanCoordinator()
    const stopped: string[] = []
    let history: ScanHistoryEntry | undefined
    let started = 0
    let allStarted!: () => void
    const together = new Promise<void>(resolve => (allStarted = resolve))
    const begin = () => {
      if (++started === 3) allStarted()
    }
    const service = scanFixture({
      seadexBest: () => {
        begin()
        return untilStopped(scanRequests.getStore(), stopped, 'catalog')
      },
      localItems: async () => {
        begin()
        await together
        throw new Error('Sonarr is down')
      },
      prowlarrIndexers: settings => {
        begin()
        return untilStopped(settings.signal, stopped, 'prowlarr')
      },
      recordScanHistory: async (comparison, at, _file, trigger, metadata) =>
        (history = buildScanHistoryEntry(comparison, at, trigger, metadata)),
    })
    try {
      await seedResults([{ key: 'existing', title: 'Existing results' }], 'previous successful scan')
      const previous = committedResults()
      await service.run(REACHABLE)
      assert.deepEqual(stopped.sort(), ['catalog', 'prowlarr'], 'The other stages are stopped')
      assert.equal(scanCoordinator().statusFields().cancelled, false)
      assert.equal(scanCoordinator().statusFields().error, 'Sonarr is down')
      assert.equal(history?.outcome, 'failed')
      assert.match(
        recentLog().lines.findLast(line => line.includes('Scan failed'))!,
        /Scan failed while loading the Sonarr\/Radarr library after [\d.]+s: Sonarr is down/,
      )
      assert.deepEqual(committedResults(), previous, 'Nothing is committed')
    } finally {
      await seedResults([])
    }
  },
)

test('a library key reads back as a scan scope of that one item, or nothing when it names no title', () => {
  const config: Config = {
    ...DEFAULT_CONFIG,
    arr_instances: [
      {
        id: 'uhd4k',
        kind: 'sonarr',
        name: 'UHD',
        url: 'http://uhd.test',
        key: 'k',
        category: '',
        sabnzbd_category: '',
        scope: DEFAULT_CONFIG.sonarr_scope,
      },
    ],
  }
  assert.deepEqual(libraryKeyScope(config, 'Sonarr:item2'), { sonarr: [2] })
  assert.deepEqual(libraryKeyScope(config, 'Radarr:item7'), { radarr: [7] })
  assert.deepEqual(libraryKeyScope(config, 'Sonarr@uhd4k:item3'), { uhd4k: [3] })
  assert.equal(libraryKeyScope(config, 'Radarr@uhd4k:item3'), null, 'The instance is a Sonarr instance')
  assert.equal(libraryKeyScope(config, 'Sonarr@gone:item3'), null, 'No such instance')
  assert.equal(libraryKeyScope(config, 'Sonarr:item'), null)
  assert.equal(libraryKeyScope(config, 'anything'), null)
})

test('fully manual seasons skip automatic lookup and retain continuous episode ranges and show anchor', async () => {
  createScanCoordinator()
  const files = Array.from({ length: 4 }, (_, index) => ({
    name: `Anime - ${String(index + 1).padStart(2, '0')}.mkv`,
    length: 100,
  }))
  const release: ReleaseCandidate = {
    releaseGroup: 'Best',
    tracker: 'Nyaa',
    quality: '1080p',
    tags: [],
    size: 400,
    file_count: 4,
    info_hashes: ['a'.repeat(40)],
    is_best: true,
    source_files: files,
  }
  let calls = 0
  const service = scanFixture({
    localItems: async () => [
      withEpisodes({
        arr: 'Sonarr',
        id: 1,
        title: 'Unknown title',
        seasons: {
          1: { groups: [], size: 0, episode_count: 2 },
          2: { groups: [], size: 0, episode_count: 2 },
        },
      }),
    ],
    loadUserRules: () => ({
      mappings: { 'Sonarr:item1': 900 },
      season_mappings: { 'Sonarr:item1:1': [1], 'Sonarr:item1:2': [1] },
      exclusions: [],
    }),
    seadexBest: async () => new Map([[1, seadexEntry([release], { url: 'https://seadex.moe/1' })]]),
    anilist: createAniList({
      sleep: async () => {},
      fetch: async (_url, init) => {
        const { variables } = parseGraphQL(init)
        if (variables.t) assert.fail('Full manual coverage must skip automatic title and sequel lookup')
        calls++
        return Response.json({ data: { Page: { media: [{ ...media(1, [999]), episodes: 4 }] } } })
      },
    }),
  })
  await seedResults([])
  await service.run(DEFAULT_CONFIG)
  const state = { ...scanCoordinator().statusFields(), ...currentResults() }
  assert.equal(state.error, null)
  assert.equal(calls, 1, 'Repeated manual IDs are requested only once; unrelated sequels are never traversed')
  assert.deepEqual(
    state.results.map(result => result.group_id),
    [900, 900],
  )
  assert.deepEqual(
    state.results.map(result => result.anilist_id),
    [1, 1],
  )
  assert.deepEqual(
    state.results.map(result => result.releases[0].selected_files),
    [files.slice(0, 2).map(file => file.name), files.slice(2).map(file => file.name)],
  )
})

test('unrelated fully manual matches are batched without inferring a continuous split', async () => {
  createScanCoordinator()
  const batches: number[][] = []
  const files = Array.from({ length: 4 }, (_, index) => ({
    name: `Anime - ${String(index + 1).padStart(2, '0')}.mkv`,
    length: 100,
  }))
  const candidate: ReleaseCandidate = {
    releaseGroup: 'Best',
    tracker: 'Nyaa',
    quality: '1080p',
    tags: [],
    size: 400,
    file_count: 4,
    info_hashes: ['a'.repeat(40)],
    is_best: true,
    source_files: files,
  }
  const service = scanFixture({
    localItems: async () => [
      withEpisodes({
        arr: 'Sonarr',
        id: 1,
        title: 'Manual title',
        seasons: {
          1: { groups: [], size: 0, episode_count: 2 },
          2: { groups: [], size: 0, episode_count: 2 },
        },
      }),
    ],
    loadUserRules: () => ({
      mappings: {},
      season_mappings: { 'Sonarr:item1:1': [1], 'Sonarr:item1:2': [2] },
      exclusions: [],
    }),
    seadexBest: async () =>
      new Map([1, 2].map(id => [id, seadexEntry([candidate], { url: `https://seadex.moe/${id}` })])),
    anilist: createAniList({
      sleep: async () => {},
      fetch: async (_url, init) => {
        const { variables } = parseGraphQL(init)
        if (variables.t) assert.fail('Full manual coverage must not use automatic lookup')
        const ids = variables.ids as number[]
        batches.push(ids)
        return Response.json({
          data: { Page: { media: ids.map(id => ({ ...media(id), episodes: id === 1 ? 4 : 2 })) } },
        })
      },
    }),
  })
  await seedResults([])
  await service.run(DEFAULT_CONFIG)
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.deepEqual(batches, [[1, 2]])
  assert.deepEqual(
    currentResults().results.map(result => result.anilist_id),
    [1, 2],
  )
  assert.deepEqual(
    currentResults().results.map(result => result.split_seasons),
    [undefined, undefined],
    'Unrelated manual matches are not read as one entry split across seasons',
  )
  assert.deepEqual(
    currentResults().results[0].releases[0].selected_files,
    files.slice(0, 2).map(file => file.name),
  )
})

test('a failed metadata batch preserves the previous scan results and failure outcome', async () => {
  createScanCoordinator()
  let outcome: string | undefined
  const service = scanFixture({
    localItems: async () => [{ arr: 'Sonarr', id: 1, title: 'Anime', seasons: { 1: { groups: [], size: 0 } } }],
    anilist: createAniList({
      sleep: async () => {},
      fetch: async (_url, init) => {
        const { variables } = parseGraphQL(init)
        if (variables.t) return Response.json({ data: { Page: { media: [media(1)] } } })
        throw new Error('Batch unavailable')
      },
    }),
    recordReleaseChanges: async () => {},
    recordScanHistory: async (comparison, at, _file, trigger, metadata) => {
      outcome = metadata?.outcome
      return buildScanHistoryEntry(comparison, at, trigger, metadata)
    },
  })
  await seedResults([{ key: 'existing', title: 'Existing' }], 'previous successful scan')
  const previous = committedResults()
  await service.run(DEFAULT_CONFIG)
  assert.deepEqual(committedResults(), previous, 'Nothing is committed')
  assert.equal(outcome, 'failed')
  assert.match(scanCoordinator().statusFields().error!, /Batch unavailable/)
  assert.equal(currentResults().last_run, previous.last_run)
  assert.deepEqual(currentResults().results, previous.results)
})

test('scan history records torrent replacements once and ignores private-tracker hash placeholders', async () => {
  createScanCoordinator()
  const config = { ...DEFAULT_CONFIG, tracker_mode: 'private' as const }
  const history: ReturnType<typeof buildScanHistoryEntry>[] = []
  let hash = 'restricted'
  const service = scanFixture({
    localItems: async () => [{ arr: 'Sonarr', id: 1, title: 'Anime', seasons: { 1: { groups: [], size: 0 } } }],
    anilist: stubAniList({
      chain: [{ id: 1, ids: [1], season: 1, episodeCount: 2, parts: [{ id: 1, episodeCount: 2 }] }],
    }),
    seadexBest: async () =>
      new Map([
        [
          1,
          seadexEntry(
            [
              {
                releaseGroup: 'Best',
                tracker: 'AB',
                quality: '1080p',
                tags: [],
                size: 400,
                file_count: 2,
                info_hashes: [hash],
                is_best: true,
              },
            ],
            { url: 'https://seadex.moe/1' },
          ),
        ],
      ]),
    recordReleaseChanges: async () => {},
    recordScanHistory: async (comparison, at, _file, trigger, metadata) => {
      const entry = buildScanHistoryEntry(comparison, at, trigger, metadata)
      history.push(entry)
      return entry
    },
  })
  await seedResults([])
  await service.run(config)
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.equal(history[0].changes[0].type, 'new')
  await service.run(config)
  assert.deepEqual(history[1].changes, [], 'An unchanged private-tracker release must not report a new torrent')
  const saved = (JSON.parse(readFileSync(RESULTS_FILE, 'utf8')) as { results: ResultItem[] }).results
  const stored = (results: ResultItem[]) =>
    results.map(({ unseen_changes: _changes, excluded: _ignored, ...result }) => result)
  assert.deepEqual(stored(saved), stored(currentResults().results), 'Persistence and history use the same results')

  hash = 'a'.repeat(40)
  await service.run(config)
  assert.match(history[2].changes[0].details!.join('; '), /Torrent changed/)
  hash = 'b'.repeat(40)
  await service.run(config)
  assert.match(history[3].changes[0].details!.join('; '), /Torrent changed/)
  await service.run(config)
  assert.deepEqual(history[4].changes, [])

  await seedResults((JSON.parse(readFileSync(RESULTS_FILE, 'utf8')) as { results: ResultItem[] }).results)
  await service.run(config)
  assert.deepEqual(history[5].changes, [], 'Reloading the saved baseline must not repeat the replacement')
})

test('AniList metadata is written when a scan ends instead of after every title', async t => {
  createScanCoordinator()
  const env = testAniListRuntime(t, {
    sleep: async () => {},
    fetch: async () => Response.json({ data: { Page: { media: [media(1)] } } }),
  })
  writeFileSync(env.cacheFile, JSON.stringify({ 'lookup:v3:Anime': { id: 1, format: 'TV' } }))
  env.restart()
  const service = scanFixture({
    localItems: async () => [{ arr: 'Sonarr', id: 1, title: 'Anime', seasons: { 1: { groups: [], size: 0 } } }],
  })
  await seedResults([])
  await service.run(DEFAULT_CONFIG)
  assert.equal(scanCoordinator().statusFields().error, null)
  const saved = JSON.parse(readFileSync(env.cacheFile, 'utf8')) as JsonObject
  assert.ok(saved['chain:v10:1'], 'The finished scan left its metadata on disk')
})

test('Sonarr series are read eight at a time and keep the library order', async () => {
  const originalFetch = globalThis.fetch
  let active = 0,
    peak = 0
  globalThis.fetch = async (input: string | URL | Request) => {
    const url = new URL(String(input))
    if (url.pathname === '/api') return Response.json({ current: 'v3' })
    if (url.pathname.endsWith('/series'))
      return Response.json(
        Array.from({ length: 20 }, (_, index) => ({
          id: index + 1,
          title: `Show ${index + 1}`,
          titleSlug: `show-${index + 1}`,
          seasons: [{ seasonNumber: 1, statistics: {} }],
        })),
      )
    if (!url.pathname.endsWith('/episode')) return Response.json([])
    active += 1
    peak = Math.max(peak, active)
    await new Promise(resolve => setTimeout(resolve, Number(url.searchParams.get('seriesId')) % 8 === 1 ? 20 : 2))
    active -= 1
    return Response.json([{ seasonNumber: 1, episodeNumber: 1, episodeFileId: 0, airDate: '2024-01-05T09:00:00Z' }])
  }
  try {
    const { items } = await loadLocalLibrary({ ...DEFAULT_CONFIG, sonarr_url: 'http://sonarr', sonarr_key: 'key' })
    assert.deepEqual(
      items.map(item => item.id),
      Array.from({ length: 20 }, (_, index) => index + 1),
    )
    assert.equal(peak, 8)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('a scan asks AniList for each Sonarr series with its TVDB ID', async () => {
  createScanCoordinator()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input: string | URL | Request) => {
    const url = new URL(String(input))
    if (url.pathname === '/api') return Response.json({ current: 'v3' })
    if (url.pathname.endsWith('/series'))
      return Response.json(
        [76885, 0].map((tvdbId, index) => ({
          id: index + 1,
          tvdbId,
          title: `Show ${index + 1}`,
          seasons: [{ seasonNumber: 1, statistics: {} }],
        })),
      )
    return Response.json([{ seasonNumber: 1, episodeNumber: 1, episodeFileId: 0, airDate: '2024-01-05T09:00:00Z' }])
  }
  const asked: Array<[string, number | undefined]> = []
  try {
    const { items } = await loadLocalLibrary({ ...DEFAULT_CONFIG, sonarr_url: 'http://sonarr', sonarr_key: 'key' })
    await scanFixture({
      localItems: async () => items,
      anilist: stubAniList({
        onWarm: requests => {
          for (const { title, tvdbId } of requests) asked.push([title, tvdbId])
        },
      }),
    }).run(DEFAULT_CONFIG)
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.deepEqual(asked, [
    ['Show 1', 76885],
    ['Show 2', undefined],
  ])
})

test('the configuration is read once per file version and every reader gets its own copy', () => {
  const files = [CONFIG_FILE, SECRETS_KEY_FILE]
  const saved = files.map(file => (existsSync(file) ? readFileSync(file) : null))
  try {
    saveConfig({ ...DEFAULT_CONFIG, sonarr_url: 'http://first', sonarr_key: 'secret' })
    const first = loadConfig()
    assert.equal(first.sonarr_key, 'secret')
    first.sonarr_scope.include_tags.push('changed by a caller')
    assert.deepEqual(loadConfig().sonarr_scope.include_tags, [], 'One reader cannot change what another reads')
    saveConfig({ ...loadConfig(), sonarr_url: 'http://second' })
    assert.equal(loadConfig().sonarr_url, 'http://second', 'A saved change is read at once')
    writeFileSync(CONFIG_FILE, JSON.stringify({ sonarr_url: 'http://edited-by-hand' }))
    assert.equal(loadConfig().sonarr_url, 'http://edited-by-hand', 'A file changed outside the app is read again')
  } finally {
    files.forEach((file, index) => {
      const data = saved[index]
      if (data) writeFileSync(file, data)
      else rmSync(file, { force: true })
    })
  }
})

test('a scan resolves its titles after the warm-up without a paced lookup, and the lookups advance the progress', async () => {
  createScanCoordinator()
  const season = { groups: [], size: 0 }
  const items: LocalItem[] = [
    { arr: 'Sonarr', id: 1, title: 'Show A', seasons: { 1: season, 2: season } },
    { arr: 'Sonarr', id: 2, title: 'Mapped', seasons: { 1: season, 2: season } },
    { arr: 'Sonarr', id: 3, title: 'Half Manual', seasons: { 2: season, 1: season } },
    { arr: 'Sonarr', id: 4, title: 'Show B', seasons: { 1: season } },
  ]
  const titleIds: Record<string, number> = { 'Show A': 100, 'Half Manual': 600, 'Show B': 200 }
  const sequels: Record<number, number[]> = { 100: [101], 500: [501], 600: [601] }
  const sent: Array<string | number[]> = []
  const lookups: Array<[string, number, number]> = []
  const real = createAniList({
    cacheFile: null,
    now: () => 1_000_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { variables } = parseGraphQL(init)
      if (Array.isArray(variables.ids)) {
        const ids = variables.ids as number[]
        sent.push(ids)
        return Response.json({ data: { Page: { media: ids.map(id => media(id, sequels[id])) } } })
      }
      const title = String(variables.t)
      sent.push(title)
      const { message, progress, total } = scanCoordinator().statusFields()
      lookups.push([message, progress, total])
      const found = { ...media(titleIds[title], sequels[titleIds[title]]), title: { english: title } }
      return Response.json({ data: { Page: { media: [found] } } })
    },
  })
  let afterWarm: number | undefined
  const resolved: Record<string, { chain: number[][]; manual: number[][] }> = {}
  await scanFixture({
    localItems: async () => items,
    loadUserRules: () => ({
      mappings: { 'Sonarr:item2': 500 },
      season_mappings: { 'Sonarr:item3:1': [700, 701] },
      exclusions: [],
    }),
    anilist: {
      async warm(requests, onLookup) {
        await real.warm(requests, onLookup)
        afterWarm = sent.length
      },
      async resolveTitle(request) {
        const resolution = await real.resolveTitle(request)
        resolved[request.title] = {
          chain: resolution.chain.map(entry => entry.ids),
          manual: [...resolution.matches.values()].map(match => match.entry?.ids ?? []),
        }
        return resolution
      },
      save: real.save,
    },
  }).run(DEFAULT_CONFIG)
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.deepEqual(resolved, {
    'Show A': { chain: [[100], [101]], manual: [] },
    Mapped: { chain: [[500], [501]], manual: [] },
    'Half Manual': { chain: [[600], [601]], manual: [[700, 701]] },
    'Show B': { chain: [[200]], manual: [] },
  })
  assert.ok(afterWarm, 'The scan warms AniList before resolving')
  assert.equal(sent.length, afterWarm, 'No title, override or manual season needs a request after the warm-up')
  assert.deepEqual(lookups, [
    ['Looking up on AniList: Show A', 0, 3],
    ['Looking up on AniList: Half Manual', 1, 3],
    ['Looking up on AniList: Show B', 2, 3],
  ])
  assert.equal(scanCoordinator().statusFields().total, items.length, 'Resolving the titles counts the library again')
})
