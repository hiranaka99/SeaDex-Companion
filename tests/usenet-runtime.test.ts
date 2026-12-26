import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { DEFAULT_CONFIG, readOnlyConfig } from '../server/config.js'
import { saveSettings } from '../server/config-service.js'
import type { OwnedDownloadRecord } from '../server/download-store.js'
import { CONFIG_FILE, RESULTS_FILE, USER_RULES_FILE } from '../server/paths.js'
import { prowlarrCoverage, prowlarrFingerprint, prowlarrIndexers } from '../server/prowlarr.js'
import { clearResults, committedResults } from '../server/current-results.js'
import { createScanService } from '../server/scan.js'
import { setExclusion } from '../server/user-rules.js'
import { seedResults } from './support/results.js'
import type { Config, Release, ResultItem } from '../server/types.js'
import { HASH_LOOKUP_PACING, resolveUsenetHash, usenetProviderPauses } from '../server/usenet.js'
import type { SearchRecord } from '../server/usenet-search-store.js'
import { scheduleStartupSweep } from '../server/usenet-runtime.js'
import { stubAniList } from './support/anilist.js'
import { resetRuntimeForTests } from './support/runtime.js'
import { heldTitle, seasonCandidate } from './support/scanned-library.js'
import { seadexEntry } from './support/seadex-entry.js'
import { cachedHashState, testUsenetRuntime } from './support/usenet-runtime.js'

const HASH = 'c'.repeat(40)
const OTHER = 'd'.repeat(40)
const LEDGER_HASH = 'e'.repeat(40)
const ALIAS = `files:${'f'.repeat(40)}`
const PRIVATE = `files:${'a'.repeat(40)}`
const ANIMETOSHO = 'https://runtime-tosho.test'
const PROWLARR = 'http://runtime-prowlarr.test:9696'
const KEY = 'runtime-prowlarr-key'
const DAY = 24 * 60 * 60_000

function config(overrides: Partial<Config> = {}): Config {
  return {
    ...DEFAULT_CONFIG,
    animetosho_url: ANIMETOSHO,
    animetosho_enabled: true,
    amenzb_enabled: false,
    ...overrides,
  }
}

function toshoMatch(hash: string): Response {
  return Response.json({
    id: 7,
    info_hash: hash,
    nzb_url: '/nzb/7',
    title: 'Release 7',
    num_files: 1,
    files: [{ name: 'Show.mkv', size: 100 }],
    total_size: 100,
  })
}

test('a fresh runtime looks hashes up through its own fetch and writes its cache to its own path', async t => {
  const calls: URL[] = []
  const { runtime: usenet, paths } = testUsenetRuntime(t, {
    fetch: async input => {
      const url = new URL(String(input))
      calls.push(url)
      return toshoMatch(url.searchParams.get('hash') || HASH)
    },
  })
  const answer = await resolveUsenetHash(config(), HASH)
  assert.equal(answer.state, 'available')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].origin, ANIMETOSHO)
  assert.equal(usenet.flush(), true)
  assert.ok(fs.existsSync(paths.cache), 'the cache is written to the runtime path')
})

test('a fresh runtime measures freshness on its own clock', async t => {
  let now = 1_800_000_000_000
  let calls = 0
  testUsenetRuntime(t, {
    now: () => now,
    fetch: async input => {
      calls++
      return toshoMatch(new URL(String(input)).searchParams.get('hash') || HASH)
    },
  })
  await resolveUsenetHash(config(), HASH)
  await resolveUsenetHash(config(), HASH)
  assert.equal(calls, 1, 'a fresh observation is not asked again')
  now += 8 * DAY
  await resolveUsenetHash(config(), HASH)
  assert.equal(calls, 2, 'an observation older than a week is asked again')
})

function heldTosho() {
  const held: (() => void)[] = []
  const state = {
    calls: 0,
    hold: false,
    release: () => held.splice(0).forEach(resume => resume()),
    fetch: async (input: RequestInfo | URL) => {
      state.calls++
      const url = new URL(String(input))
      if (state.hold) await new Promise<void>(resolve => held.push(resolve))
      return toshoMatch(url.searchParams.get('hash') || HASH)
    },
  }
  return state
}

async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 200 && !condition(); turn++) await nextTurn()
  assert.ok(condition(), 'the condition was never met')
}

for (const refresh of [false, true])
  test(`changed hash indexer settings cancel running ${refresh ? 'refreshes' : 'lookups'} and drop observations of the old settings`, async t => {
    const tosho = heldTosho()
    const { runtime: usenet } = testUsenetRuntime(t, { fetch: tosho.fetch })
    const moved = config({ animetosho_url: 'https://runtime-tosho-mirror.test' })
    await resolveUsenetHash(config(), OTHER)
    tosho.hold = true
    const running = [resolveUsenetHash(config(), HASH, refresh), resolveUsenetHash(config(), HASH, refresh)]
    await until(() => tosho.calls === 2)
    usenet.configChanged(config(), moved)
    const cancelled = await Promise.all(running)
    tosho.release()
    assert.deepEqual(
      cancelled.map(answer => [answer.state, answer.error]),
      [
        ['lookup_failed', 'lookup cancelled'],
        ['lookup_failed', 'lookup cancelled'],
      ],
    )
    tosho.hold = false
    usenet.configChanged(moved, config())
    assert.equal(cachedHashState(config(), OTHER), 'not_checked', 'the observation of the old settings is gone')
    assert.equal(cachedHashState(config(), HASH), 'not_checked', 'a cancelled lookup leaves no observation')
    assert.equal((await resolveUsenetHash(config(), HASH)).state, 'available')
    assert.equal(tosho.calls, 3, 'the next request asks again')
  })

test('an unrelated settings change cancels nothing and keeps every observation', async t => {
  const tosho = heldTosho()
  const { runtime: usenet } = testUsenetRuntime(t, { fetch: tosho.fetch })
  await resolveUsenetHash(config(), OTHER)
  tosho.hold = true
  const running = resolveUsenetHash(config(), HASH)
  await until(() => tosho.calls === 2)
  usenet.configChanged(
    config(),
    config({ notify_enabled: !DEFAULT_CONFIG.notify_enabled, webhook: 'https://hook.test' }),
  )
  tosho.release()
  assert.equal((await running).state, 'available')
  assert.equal(cachedHashState(config(), OTHER), 'available')
})

const AMENZB = 'https://runtime-amenzb.test'
const hashOf = (index: number) => index.toString(16).padStart(40, '0')

function bothIndexers(overrides: Partial<Config> = {}): Config {
  return config({ amenzb_enabled: true, amenzb_url: AMENZB, amenzb_key: 'runtime-amenzb-key', ...overrides })
}

async function pausedIndexers(t: TestContext) {
  const state = { failing: true, asked: [] as string[] }
  const { runtime: usenet } = testUsenetRuntime(t, {
    now: () => 1_800_000_000_000,
    fetch: async input => {
      const url = new URL(String(input))
      state.asked.push(url.origin)
      if (state.failing) throw new TypeError('fetch failed')
      return url.origin === AMENZB
        ? new Response('<rss><channel/></rss>')
        : toshoMatch(url.searchParams.get('hash') || HASH)
    },
  })
  for (const index of [1, 2, 3]) await resolveUsenetHash(bothIndexers(), hashOf(index))
  assert.deepEqual(pausedLabels(), ['AnimeTosho', 'AmeNZB'])
  state.failing = false
  state.asked = []
  return { usenet, state }
}

const pausedLabels = () => usenetProviderPauses().map(pause => pause.label)

test("a corrected address or key ends that indexer's pause, and the next lookup asks it at once", async t => {
  const { usenet, state } = await pausedIndexers(t)
  const moved = bothIndexers({ animetosho_url: 'https://runtime-tosho-mirror.test' })
  usenet.configChanged(bothIndexers(), moved)
  assert.deepEqual(pausedLabels(), ['AmeNZB'], 'the other indexer stays paused')
  assert.equal((await resolveUsenetHash(moved, HASH)).state, 'available')
  assert.deepEqual(state.asked, ['https://runtime-tosho-mirror.test'])

  const rekeyed = { ...moved, amenzb_key: 'corrected-amenzb-key' }
  usenet.configChanged(moved, rekeyed)
  assert.deepEqual(pausedLabels(), [])
})

test("switching a paused indexer off ends its pause and its failure count, and keeps the other's", async t => {
  const { usenet, state } = await pausedIndexers(t)
  const off = bothIndexers({ animetosho_enabled: false })
  usenet.configChanged(bothIndexers(), off)
  assert.deepEqual(pausedLabels(), ['AmeNZB'])

  usenet.configChanged(off, bothIndexers())
  state.failing = true
  for (const index of [4, 5]) await resolveUsenetHash(bothIndexers(), hashOf(index))
  assert.deepEqual(pausedLabels(), ['AmeNZB'], 'two failures after switching it on again are too few for a pause')
  usenet.configChanged(bothIndexers(), off)
  usenet.configChanged(off, bothIndexers())
  await resolveUsenetHash(bothIndexers(), hashOf(6))
  assert.deepEqual(pausedLabels(), ['AmeNZB'], 'the failures before switching it off no longer count')
})

test('a settings change that leaves both connections alone keeps their pauses', async t => {
  const { usenet, state } = await pausedIndexers(t)
  usenet.configChanged(
    bothIndexers(),
    bothIndexers({ webhook: 'https://hook.test', prowlarr_enabled: true, prowlarr_url: PROWLARR, prowlarr_key: KEY }),
  )
  assert.deepEqual(pausedLabels(), ['AnimeTosho', 'AmeNZB'])
  assert.equal((await resolveUsenetHash(bothIndexers(), HASH)).state, 'lookup_failed')
  assert.deepEqual(state.asked, [])
})

function searchRecord(sourceId: string, fingerprint = prowlarrFingerprint({ baseUrl: PROWLARR, apiKey: KEY })) {
  return {
    source_id: sourceId,
    fingerprint,
    searched_at: 1_800_000_000_000,
    last_attempt_at: 1_800_000_000_000,
    retry_at: 0,
    indexers: [],
    candidates: [],
  } satisfies SearchRecord
}

function prowlarrConfig(overrides: Partial<Config> = {}): Config {
  return config({ prowlarr_enabled: true, prowlarr_url: PROWLARR, prowlarr_key: KEY, ...overrides })
}

test('changed Prowlarr settings drop the indexer list and what other connections found', async t => {
  let listed = 0
  const { runtime: usenet } = testUsenetRuntime(t, {
    fetch: async input => {
      if (new URL(String(input)).pathname === '/api/v1/indexer') listed++
      return Response.json([])
    },
  })
  const settings = { baseUrl: PROWLARR, apiKey: KEY }
  const fingerprint = prowlarrFingerprint(settings)
  usenet.searchStore.put(searchRecord(HASH))
  await prowlarrIndexers(settings)
  usenet.configChanged(prowlarrConfig(), prowlarrConfig({ prowlarr_search_limit: 5, webhook: 'https://hook.test' }))
  await prowlarrIndexers(settings)
  assert.equal(listed, 1, 'a limit or unrelated change keeps the indexer list')
  usenet.configChanged(prowlarrConfig(), prowlarrConfig({ prowlarr_enabled: false }))
  await prowlarrIndexers(settings)
  assert.equal(listed, 2, 'turning Prowlarr off reads the indexer list again')
  assert.ok(usenet.searchStore.get(fingerprint, HASH), 'turning Prowlarr off alone keeps its results')
  usenet.configChanged(prowlarrConfig(), prowlarrConfig({ prowlarr_key: 'another-key' }))
  assert.equal(usenet.searchStore.get(fingerprint, HASH), undefined, 'another key drops the old results')
})

test('Prowlarr coverage asks through the runtime fetch and fills its indexer list', async t => {
  const asked: string[] = []
  testUsenetRuntime(t, {
    fetch: async input => {
      const url = new URL(String(input))
      asked.push(url.pathname)
      return Response.json([
        { id: 3, name: 'AnimeBytes', protocol: 'torrent', privacy: 'private' },
        { id: 4, name: 'NZBgeek', protocol: 'usenet', privacy: 'private' },
      ])
    },
  })
  const settings = { baseUrl: PROWLARR, apiKey: KEY }
  assert.deepEqual(await prowlarrCoverage(settings, ['AB', 'Nyaa']), { trackers: ['AB'], usenet: true })
  assert.deepEqual(asked, ['/api/v1/indexer'])
  await prowlarrIndexers(settings)
  assert.equal(asked.length, 1, 'the list coverage read is the one the runtime keeps')
})

function release(hash: string, privateSource?: string): Release {
  return {
    kind: 'best',
    releaseGroup: 'Group',
    tracker: 'Nyaa',
    torrent_available: true,
    info_hashes: [hash],
    size: 100,
    ...(privateSource ? { private_sources: [{ id: privateSource, tracker: 'AB', files: [] }] } : {}),
  } as Release
}

const result = (releases: Release[]) => ({ key: 'runtime-show', status: 'missing', releases }) as unknown as ResultItem

function ledgerRecord(overrides: Partial<OwnedDownloadRecord>): OwnedDownloadRecord {
  return { source_hash: LEDGER_HASH, last_phase: 'downloading', ...overrides } as OwnedDownloadRecord
}

test('new results keep what they and active downloads name, and drop the rest', async t => {
  const { runtime: usenet } = testUsenetRuntime(t, {
    sweep: true,
    fetch: async input => toshoMatch(new URL(String(input)).searchParams.get('hash') || HASH),
  })
  const fingerprint = prowlarrFingerprint({ baseUrl: PROWLARR, apiKey: KEY })
  await resolveUsenetHash(config(), HASH)
  await resolveUsenetHash(config(), OTHER)
  const settled = `files:${'b'.repeat(40)}`
  for (const source of [HASH, OTHER, PRIVATE, LEDGER_HASH, ALIAS, settled]) usenet.searchStore.put(searchRecord(source))
  const ledger = [
    ledgerRecord({ source_alias: ALIAS }),
    ledgerRecord({ source_hash: OTHER, last_phase: 'complete' }),
    ledgerRecord({ source_hash: 'b'.repeat(40), source_alias: settled, removed_at: '2026-01-01T00:00:00Z' }),
  ]
  usenet.resultsChanged(config(), [result([release(HASH, PRIVATE)])], ledger, 'test')
  assert.equal(cachedHashState(config(), HASH), 'available')
  assert.equal(cachedHashState(config(), OTHER), 'not_checked', 'a hash no result names is forgotten')
  const kept = [HASH, OTHER, PRIVATE, LEDGER_HASH, ALIAS, settled].filter(source =>
    usenet.searchStore.get(fingerprint, source),
  )
  assert.deepEqual(kept, [HASH, PRIVATE, LEDGER_HASH, ALIAS])
})

test('without a readable ledger no search record is dropped', async t => {
  const { runtime: usenet } = testUsenetRuntime(t, { sweep: true })
  const fingerprint = prowlarrFingerprint({ baseUrl: PROWLARR, apiKey: KEY })
  usenet.searchStore.put(searchRecord(OTHER))
  usenet.resultsChanged(config(), [result([release(HASH)])], undefined, 'test')
  assert.ok(usenet.searchStore.get(fingerprint, OTHER))
  usenet.resultsChanged(config(), [result([release(HASH)])], [], 'test')
  assert.equal(usenet.searchStore.get(fingerprint, OTHER), undefined)
})

test('a runtime without sweeps prunes nothing', async t => {
  const { runtime: usenet } = testUsenetRuntime(t)
  const fingerprint = prowlarrFingerprint({ baseUrl: PROWLARR, apiKey: KEY })
  usenet.searchStore.put(searchRecord(OTHER))
  usenet.resultsChanged(config(), [result([release(HASH)])], [], 'test')
  assert.ok(usenet.searchStore.get(fingerprint, OTHER))
})

test('a replaced runtime can no longer be used', t => {
  const { runtime: first } = testUsenetRuntime(t)
  testUsenetRuntime(t)
  assert.throws(() => first.shutdown(), /replaced/)
})

test('changed Usenet eligibility sweeps the saved results again, and an unrelated change does not', async t => {
  const swept: string[] = []
  const { runtime: usenet } = testUsenetRuntime(t, {
    sweep: true,
    fetch: async input => {
      const hash = new URL(String(input)).searchParams.get('hash') || HASH
      swept.push(hash)
      return toshoMatch(hash)
    },
  })
  const saved = fs.existsSync(RESULTS_FILE) ? fs.readFileSync(RESULTS_FILE) : undefined
  t.after(() => {
    if (saved) fs.writeFileSync(RESULTS_FILE, saved)
    else fs.rmSync(RESULTS_FILE, { force: true })
  })
  await seedResults([result([release(HASH)])], '2026-11-27T00:00:00Z')
  const torrents = config({
    sabnzbd_url: 'http://sab.test:8080/',
    sabnzbd_key: 'sab-key',
    download_mode: 'torrent_only',
  })
  const either: Config = { ...torrents, download_mode: 'choose' }
  usenet.configChanged(either, { ...either, webhook: 'https://hook.test' })
  await nextTurn()
  assert.deepEqual(swept, [], 'an unrelated change starts no sweep')
  usenet.configChanged(torrents, either)
  await until(() => swept.length === 1)
  assert.deepEqual(swept, [HASH])
})

test('a season restored after the last scan is swept again without a rescan', async t => {
  const swept: string[] = []
  const { runtime: usenet } = testUsenetRuntime(t, {
    sweep: true,
    fetch: async input => {
      const hash = new URL(String(input)).searchParams.get('hash') || HASH
      swept.push(hash)
      return toshoMatch(hash)
    },
  })
  const kept = [RESULTS_FILE, USER_RULES_FILE].map(file => [file, fs.existsSync(file) ? fs.readFileSync(file) : null])
  t.after(() => {
    for (const [file, content] of kept) {
      if (content) fs.writeFileSync(file as string, content)
      else fs.rmSync(file as string, { force: true })
    }
  })
  const ignored = { ...result([release(HASH)]), library_key: 'Sonarr:item1', season: 1, excluded: true }
  fs.writeFileSync(RESULTS_FILE, JSON.stringify({ results: [ignored], last_run: '2026-11-27T00:00:00Z' }))
  await setExclusion('Sonarr:item1', 1, '', true)
  assert.equal(committedResults().results[0].excluded, true)
  await setExclusion('Sonarr:item1', 1, '', false)
  assert.equal(committedResults().results[0].excluded, false, 'the rules decide, not the saved flag')

  const torrents = config({
    sabnzbd_url: 'http://sab.test:8080/',
    sabnzbd_key: 'sab-key',
    download_mode: 'torrent_only',
  })
  usenet.configChanged(torrents, { ...torrents, download_mode: 'choose' })
  await until(() => swept.length === 1)
  assert.deepEqual(swept, [HASH], 'saving settings sweeps the restored season')
})

test('a replaced runtime writes nothing it had pending, as a process that exits', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { runtime: first, paths } = testUsenetRuntime(t)
  first.searchStore.put(searchRecord(HASH))
  testUsenetRuntime(t)
  t.mock.timers.tick(5 * 60_000)
  assert.equal(fs.existsSync(paths.search), false, 'the pending write of the replaced runtime is dropped')
})

function sweptOrigins(t: TestContext): string[] {
  resetRuntimeForTests()
  clearResults()
  t.after(() => {
    fs.rmSync(CONFIG_FILE, { force: true })
    clearResults()
    resetRuntimeForTests()
  })
  const asked: string[] = []
  testUsenetRuntime(t, {
    sweep: true,
    fetch: async input => {
      asked.push(new URL(String(input)).origin)
      return new Response('missing', { status: 404 })
    },
  })
  saveSettings({
    download_mode: 'usenet_only',
    sabnzbd_url: 'http://runtime-sab.test',
    sabnzbd_key: 'runtime-sab-key',
    animetosho_url: ANIMETOSHO,
  })
  return asked
}
const MOVED = 'https://runtime-tosho-mirror.test'

test('settings saved while a scan runs hold for the sweep that follows it', async t => {
  const asked = sweptOrigins(t)
  await createScanService({
    seadexBest: async () => new Map([[42, seadexEntry([seasonCandidate('Group', 1, 'a')])]]),
    localItems: async () => {
      saveSettings({ animetosho_url: MOVED })
      return [heldTitle(1, 'Show')]
    },
    anilist: stubAniList({
      chain: () => [{ season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 12, titles: ['Show'] }] }],
    }),
    recordReleaseChanges: async () => {},
    recordScanHistory: async () => ({}) as never,
    autoNotifyNew: async () => 0,
  }).run(readOnlyConfig())
  await until(() => asked.length > 0)
  assert.deepEqual(asked, [MOVED])
})

test('settings saved and titles scanned just after a start hold for the startup sweep', async t => {
  const asked = sweptOrigins(t)
  await seedResults([result([release(HASH)])], '2026-12-01T12:00:00.000Z')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  scheduleStartupSweep()
  saveSettings({ animetosho_url: MOVED })
  await until(() => asked.length === 1)
  await seedResults([result([release(HASH), release(OTHER)])], '2026-12-01T12:00:10.000Z')
  t.mock.timers.tick(30_000)
  await until(() => asked.length === 2)
  assert.deepEqual(asked, [MOVED, MOVED], 'The title scanned since the start is looked up, at the address saved since')
})

test('a system clock set back does not hold the next lookup', async t => {
  let setBack = 0
  testUsenetRuntime(t, {
    now: () => Date.now() - setBack,
    pacing: { hashes: HASH_LOOKUP_PACING },
    fetch: async input => toshoMatch(new URL(String(input)).searchParams.get('hash') || HASH),
  })
  assert.equal((await resolveUsenetHash(config(), HASH)).state, 'available')
  setBack = 60 * 60_000
  const second = resolveUsenetHash(config(), OTHER)
  const answer = await Promise.race([second, delay(1_500, { state: 'still waiting' })])
  assert.equal(answer.state, 'available')
})

test('a lookup that failed before the system clock was set back is asked again', async t => {
  let now = 1_800_000_000_000
  let failing = true
  testUsenetRuntime(t, {
    now: () => now,
    fetch: async input =>
      failing ? new Response('', { status: 500 }) : toshoMatch(new URL(String(input)).searchParams.get('hash') || HASH),
  })
  assert.equal((await resolveUsenetHash(config(), HASH)).state, 'lookup_failed')
  failing = false
  assert.equal((await resolveUsenetHash(config(), HASH)).state, 'lookup_failed', 'a failure is kept for a minute')
  now -= 60 * 60_000
  assert.equal((await resolveUsenetHash(config(), HASH)).state, 'available')
})
