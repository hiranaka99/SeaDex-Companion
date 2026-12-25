import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { applyConfigUpdate, DEFAULT_CONFIG, readOnlyConfig, saveConfig } from '../server/config.js'
import { CONFIG_FILE, ENCRYPTED_SECRETS_FILE, SECRETS_KEY_FILE } from '../server/paths.js'
import { unmonitorBestOwned } from '../server/arr-monitoring.js'
import { recentLog } from '../server/logging.js'
import { seasonStatus } from '../shared/season-status.js'
import type { Config, JsonObject, LocalItem, LocalSeason, Release, ResultItem } from '../server/types.js'
import { seasonResult, type SeasonFields } from './support/results.js'

function keepConfigFiles(t: TestContext): void {
  const files = [CONFIG_FILE, SECRETS_KEY_FILE, ENCRYPTED_SECRETS_FILE]
  const saved = files.map(file => (existsSync(file) ? readFileSync(file) : null))
  t.after(() =>
    files.forEach((file, index) => {
      const data = saved[index]
      if (data) writeFileSync(file, data)
      else rmSync(file, { force: true })
    }),
  )
}

test('unmonitoring Best owned seasons is off until the person turns it on, and is saved and read back', t => {
  keepConfigFiles(t)
  assert.equal(DEFAULT_CONFIG.arr_unmonitor_best_owned, false, 'Nothing in Sonarr is unmonitored unless asked')
  assert.throws(() => applyConfigUpdate(DEFAULT_CONFIG, { arr_unmonitor_best_owned: 'yes' }), /must be a boolean/)
  const enabled = applyConfigUpdate(DEFAULT_CONFIG, { arr_unmonitor_best_owned: true })
  assert.equal(enabled.arr_unmonitor_best_owned, true)
  saveConfig(enabled)
  const stored = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) as Record<string, unknown>
  assert.equal(stored.arr_unmonitor_best_owned, true, 'The setting is saved')
  writeFileSync(CONFIG_FILE, JSON.stringify({ ...stored, sonarr_url: 'http://sonarr-reread' }))
  assert.deepEqual(
    [readOnlyConfig().sonarr_url, readOnlyConfig().arr_unmonitor_best_owned],
    ['http://sonarr-reread', true],
  )
  const { arr_unmonitor_best_owned: _dropped, ...older } = stored
  writeFileSync(CONFIG_FILE, JSON.stringify({ ...older, sonarr_url: 'http://sonarr-older' }))
  assert.deepEqual(
    [readOnlyConfig().sonarr_url, readOnlyConfig().arr_unmonitor_best_owned],
    ['http://sonarr-older', false],
    'A configuration saved before the setting existed reads it as off',
  )
})

const hash = 'a'.repeat(40)
const bestRelease: Release = {
  kind: 'best',
  releaseGroup: 'Best',
  tracker: 'Nyaa',
  quality: '',
  tags: [],
  size: 0,
  info_hashes: [hash],
  torrent_available: true,
}

function season(number: number, fields: SeasonFields = {}, id = 10, instance?: string): ResultItem {
  const library = instance ? `Sonarr@${instance}` : 'Sonarr'
  return seasonResult({
    key: `${library}:${id}:${number}`,
    library_key: `${library}:item${id}`,
    ...(instance ? { instance, instance_name: 'Sonarr 4K' } : {}),
    group_id: 1,
    arr: 'Sonarr',
    title: 'Frieren',
    season: number,
    status: 'best',
    match_status: 'matched',
    have: ['Best'],
    best_group: 'Best',
    releases: [bestRelease],
    parts: [{ settled: true, holders: ['Best'] }],
    ...fields,
  })
}

function show(id: number, seasons: Record<number, Partial<LocalSeason>>, instance?: string): LocalItem {
  return {
    arr: 'Sonarr',
    ...(instance ? { instance, instance_name: 'Sonarr 4K' } : {}),
    id,
    title: 'Frieren',
    seasons: Object.fromEntries(
      Object.entries(seasons).map(([number, fields]) => [
        number,
        { groups: ['Best'], size: 1, monitored: true, every_episode_has_file: true, ...fields },
      ]),
    ),
  }
}

function sonarrSeries(id: number, seasons: number[], unmonitored: number[] = []): JsonObject {
  return {
    id,
    title: 'Frieren',
    monitored: true,
    qualityProfileId: 4,
    tags: [3],
    seasons: seasons.map(number => ({
      seasonNumber: number,
      monitored: !unmonitored.includes(number),
      statistics: { episodeFileCount: 2, totalEpisodeCount: 2 },
    })),
  }
}

interface Call {
  method: string
  route: string
  body?: JsonObject
}

function fakeSonarr(series: Record<string, JsonObject>, calls: Call[]) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method || 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as JsonObject) : undefined
    calls.push({ method, route: `${url.host}${url.pathname}`, ...(body ? { body } : {}) })
    if (url.pathname === '/api') return Response.json({ current: 'v3' })
    if (url.pathname === '/api/v3/movie/editor' && method === 'PUT') return Response.json([], { status: 202 })
    const id = /^\/api\/v3\/series\/(\d+)$/.exec(url.pathname)?.[1]
    const found = id && series[`${url.host}/${id}`]
    if (!found) return new Response('not found', { status: 404 })
    if (method === 'GET') return Response.json(found)
    if (method === 'PUT') return Response.json(body, { status: 202 })
    return new Response('not allowed', { status: 405 })
  }) as typeof fetch
}

async function withFetch<T>(handler: typeof fetch, action: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = handler
  try {
    return await action()
  } finally {
    globalThis.fetch = original
  }
}

const config = (changes: Partial<Config> = {}): Config => ({
  ...DEFAULT_CONFIG,
  sonarr_url: 'http://sonarr',
  sonarr_key: 'key',
  arr_unmonitor_best_owned: true,
  ...changes,
})
const input = (items: LocalItem[], results: ResultItem[], sourceErrors: Record<string, string> = {}) => ({
  items,
  outOfScope: [],
  results,
  sourceErrors,
})
const writes = (calls: Call[]) => calls.filter(call => call.method !== 'GET')
const logSince = (before: number) => recentLog().lines.slice(before)

test('nothing is read or written while unmonitoring is off', async () => {
  const calls: Call[] = []
  await withFetch(fakeSonarr({ 'sonarr/10': sonarrSeries(10, [1]) }, calls), () =>
    unmonitorBestOwned(config({ arr_unmonitor_best_owned: false }), input([show(10, { 1: {} })], [season(1)])),
  )
  assert.deepEqual(calls, [])
})

test('Best owned seasons are unmonitored in one series write that changes nothing else', async () => {
  const calls: Call[] = []
  const fresh = sonarrSeries(10, [0, 1, 2, 3])
  const before = recentLog().lines.length
  await withFetch(fakeSonarr({ 'sonarr/10': fresh }, calls), () =>
    unmonitorBestOwned(
      config(),
      input(
        [show(10, { 1: {}, 2: {}, 3: {} })],
        [season(1), season(2), season(3, { status: 'upgrade', upgrade_available: true, parts: [{}] })],
      ),
    ),
  )
  assert.deepEqual(
    calls.map(call => `${call.method} ${call.route}`),
    ['GET sonarr/api', 'GET sonarr/api/v3/series/10', 'PUT sonarr/api/v3/series/10'],
    'One fresh read of the series and one write',
  )
  assert.deepEqual(
    writes(calls)[0].body,
    {
      ...fresh,
      seasons: [
        { seasonNumber: 0, monitored: true, statistics: { episodeFileCount: 2, totalEpisodeCount: 2 } },
        { seasonNumber: 1, monitored: false, statistics: { episodeFileCount: 2, totalEpisodeCount: 2 } },
        { seasonNumber: 2, monitored: false, statistics: { episodeFileCount: 2, totalEpisodeCount: 2 } },
        { seasonNumber: 3, monitored: true, statistics: { episodeFileCount: 2, totalEpisodeCount: 2 } },
      ],
    },
    'Only the qualifying seasons change; the series flag and every other field go back as read',
  )
  assert.deepEqual(
    logSince(before)
      .filter(line => line.includes('Unmonitored'))
      .map(line => line.replace(/^.*\] /, '')),
    ['Unmonitored Frieren Season 1 in Sonarr', 'Unmonitored Frieren Season 2 in Sonarr'],
  )
})

test('a season is left monitored unless it is Best owned, not Ignored, a regular season, complete and monitored', async () => {
  const unlisted: SeasonFields = { status: 'missing', releases: [], parts: [{ outcome: 'not_listed' }] }
  const cases: [string, ResultItem, Partial<LocalSeason>][] = [
    ['Upgrade available', season(1, { status: 'upgrade', upgrade_available: true, parts: [{}] }), {}],
    ['Partially on SeaDex', season(2, { parts: [{ settled: true, holders: ['Best'], uncoveredEpisodes: [3] }] }), {}],
    ['Not on SeaDex', season(3, unlisted), {}],
    ['Match needs review', season(4, { match_status: 'unmatched', anilist_id: null }), {}],
    [
      'Ownership unconfirmed',
      season(5, {
        releases: [
          { ...bestRelease, part: 'Part 1' },
          { ...bestRelease, part: 'Part 2' },
        ],
        parts: [
          { key: 'Part 1', settled: true, holders: ['Best'] },
          { key: 'Part 2', settled: true, holders: ['Best'] },
        ],
      }),
      {},
    ],
    ['Episodes missing', season(6, { missing_episode_count: 1 }), {}],
    ['Best owned', season(7, { excluded: true }), {}],
    ['Best owned', season(0), {}],
    ['Best owned', season(8), { every_episode_has_file: false }],
    ['Best owned', season(9), { monitored: false }],
    ['Best owned', season(10, { later_part_announced: true }), {}],
  ]
  assert.deepEqual(
    cases.map(([, result]) => seasonStatus(result).precise.label),
    cases.map(([label]) => label),
  )
  const calls: Call[] = []
  await withFetch(fakeSonarr({ 'sonarr/10': sonarrSeries(10, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) }, calls), () =>
    unmonitorBestOwned(
      config(),
      input(
        [show(10, Object.fromEntries(cases.map(([, result, fields]) => [Number(result.season), fields])))],
        cases.map(([, result]) => result),
      ),
    ),
  )
  assert.deepEqual(
    calls,
    [],
    'Also not one Ignored, season 0, short of a file, unmonitored, or with a cour still to come',
  )
})

test('a season with an ignored part stays monitored, whether one of its parts is ignored or each of them', async () => {
  const parts = ['Cour 1', 'Cour 2']
  const split = (number: number, ignored: string[]) =>
    season(number, {
      precise_part_ownership: true,
      releases: parts.map(part => ({ ...bestRelease, part })),
      parts: parts.map(key => ({ key, settled: true, holders: ['Best'], ignored: ignored.includes(key) })),
    })
  const results = [split(1, ['Cour 2']), split(2, parts), split(3, [])]
  assert.deepEqual(
    results.map(result => seasonStatus(result).precise.label),
    ['Best owned', 'Best owned', 'Best owned'],
  )
  const calls: Call[] = []
  await withFetch(fakeSonarr({ 'sonarr/10': sonarrSeries(10, [1, 2, 3]) }, calls), () =>
    unmonitorBestOwned(config(), input([show(10, { 1: {}, 2: {}, 3: {} })], results)),
  )
  assert.deepEqual(
    writes(calls).map(call => (call.body!.seasons as JsonObject[]).map(found => found.monitored)),
    [[true, true, false]],
    'Sonarr would unmonitor the episodes of the ignored part with the rest of its season',
  )
})

test('a season the fresh read shows unmonitored already is not written or logged', async () => {
  const calls: Call[] = []
  const before = recentLog().lines.length
  await withFetch(fakeSonarr({ 'sonarr/10': sonarrSeries(10, [1, 2], [1]) }, calls), () =>
    unmonitorBestOwned(config(), input([show(10, { 1: {}, 2: {} })], [season(1), season(2)])),
  )
  assert.deepEqual(
    writes(calls).map(call => (call.body!.seasons as JsonObject[]).map(found => found.monitored)),
    [[false, false]],
  )
  assert.deepEqual(
    logSince(before)
      .filter(line => line.includes('Unmonitored'))
      .map(line => line.replace(/^.*\] /, '')),
    ['Unmonitored Frieren Season 2 in Sonarr'],
  )
  calls.length = 0
  await withFetch(fakeSonarr({ 'sonarr/10': sonarrSeries(10, [1], [1]) }, calls), () =>
    unmonitorBestOwned(config(), input([show(10, { 1: {} })], [season(1)])),
  )
  assert.deepEqual(writes(calls), [], 'A series with nothing left to change gets no write')
})

test('one Sonarr overlaps up to four independent series and writes each only after its own read', async () => {
  const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9]
  const calls: Call[] = []
  const answer = fakeSonarr(Object.fromEntries(ids.map(id => [`sonarr/${id}`, sonarrSeries(id, [1])])), calls)
  const active = new Set<string>()
  let peak = 0
  const read = (async (request, init) => {
    const path = new URL(String(request)).pathname
    if (path.includes('/series/')) {
      if (init?.method === 'PUT') assert.ok(active.delete(path))
      else active.add(path)
      peak = Math.max(peak, active.size)
    }
    return answer(request, init)
  }) as typeof fetch
  await withFetch(read, () =>
    unmonitorBestOwned(
      config(),
      input(
        ids.map(id => show(id, { 1: {} })),
        ids.map(id => season(1, {}, id)),
      ),
    ),
  )
  assert.equal(peak, 4)
  assert.equal(active.size, 0)
  assert.equal(writes(calls).length, ids.length)
})

test('only titles this scan loaded are considered', async () => {
  const calls: Call[] = []
  await withFetch(fakeSonarr({ 'sonarr/10': sonarrSeries(10, [1]), 'sonarr/11': sonarrSeries(11, [1]) }, calls), () =>
    unmonitorBestOwned(config(), input([show(10, { 1: {} })], [season(1), season(1, {}, 11)])),
  )
  assert.deepEqual(
    writes(calls).map(call => call.route),
    ['sonarr/api/v3/series/10'],
    'A title whose saved result the scan kept but did not load is left alone',
  )
})

const twoInstances = () =>
  applyConfigUpdate(config(), {
    arr_instances: [{ id: 'uhd4k', kind: 'sonarr', name: 'Sonarr 4K', url: 'http://sonarr4k', key: 'second-key' }],
  })
const bothSeries = { 'sonarr/10': sonarrSeries(10, [1]), 'sonarr4k/10': sonarrSeries(10, [1]) }
const bothLibraries = () =>
  input([show(10, { 1: {} }), show(10, { 1: {} }, 'uhd4k')], [season(1), season(1, {}, 10, 'uhd4k')])

test('each instance is written only with its own titles, all at the same time', async () => {
  const calls: Call[] = []
  const base = fakeSonarr(bothSeries, calls)
  const waiting = new Map<string, number>()
  let most = 0
  const slow = (async (request: RequestInfo | URL, init?: RequestInit) => {
    const host = new URL(String(request)).host
    waiting.set(host, (waiting.get(host) || 0) + 1)
    most = Math.max(most, [...waiting.values()].filter(Boolean).length)
    await new Promise(resolve => setTimeout(resolve, 10))
    waiting.set(host, waiting.get(host)! - 1)
    return base(request, init)
  }) as typeof fetch
  const before = recentLog().lines.length
  await withFetch(slow, () => unmonitorBestOwned(twoInstances(), bothLibraries()))
  assert.equal(most, 2, 'Both instances are written together')
  assert.deepEqual(
    writes(calls)
      .map(call => call.route)
      .sort(),
    ['sonarr/api/v3/series/10', 'sonarr4k/api/v3/series/10'],
  )
  assert.deepEqual(
    logSince(before)
      .filter(line => line.includes('Unmonitored'))
      .map(line => line.replace(/^.*\] /, ''))
      .sort(),
    ['Unmonitored Frieren Season 1 in Sonarr', 'Unmonitored Frieren Season 1 in Sonarr 4K'],
  )
})

test('an instance that failed its scan is skipped, and one that rejects a write does not stop the others', async () => {
  const calls: Call[] = []
  await withFetch(fakeSonarr(bothSeries, calls), () =>
    unmonitorBestOwned(twoInstances(), { ...bothLibraries(), sourceErrors: { 'Sonarr 4K': 'HTTP 503' } }),
  )
  assert.equal(
    calls.some(call => call.route.startsWith('sonarr4k')),
    false,
    'Nothing is unmonitored on what a failed scan left out',
  )
  assert.deepEqual(
    writes(calls).map(call => call.route),
    ['sonarr/api/v3/series/10'],
  )

  calls.length = 0
  const base = fakeSonarr(bothSeries, calls)
  const rejecting = (async (request: RequestInfo | URL, init?: RequestInit) =>
    new URL(String(request)).host === 'sonarr' && init?.method === 'PUT'
      ? new Response('nope', { status: 500 })
      : base(request, init)) as typeof fetch
  const before = recentLog().lines.length
  await withFetch(rejecting, () => unmonitorBestOwned(twoInstances(), bothLibraries()))
  assert.deepEqual(
    writes(calls).map(call => call.route),
    ['sonarr4k/api/v3/series/10'],
    'Sonarr 4K is still written',
  )
  const lines = logSince(before)
  assert.ok(
    lines.some(line =>
      /\[WARNING\] Monitoring changes could not be written to Sonarr: .*rejected PUT \/api\/v3\/series\/10/.test(line),
    ),
    'The rejecting instance is named in a warning',
  )
  assert.equal(
    lines.some(line => line.includes('Unmonitored Frieren Season 1 in Sonarr') && !line.includes('4K')),
    false,
    'A rejected write is not logged as a change',
  )
})

test('a series whose read or write fails does not stop the other series of its instance', async () => {
  const calls: Call[] = []
  const base = fakeSonarr(
    { 'sonarr/10': sonarrSeries(10, [1]), 'sonarr/11': sonarrSeries(11, [1]), 'sonarr/12': sonarrSeries(12, [1]) },
    calls,
  )
  const failing = (async (request: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(request)).pathname
    const answer = await base(request, init)
    if (path === '/api/v3/series/10' && init?.method === 'PUT') return new Response('nope', { status: 500 })
    if (path === '/api/v3/series/11' && !init?.method) return new Response('down', { status: 503 })
    return answer
  }) as typeof fetch
  const before = recentLog().lines.length
  await withFetch(failing, () =>
    unmonitorBestOwned(
      config(),
      input(
        [show(10, { 1: {} }), show(11, { 1: {} }), show(12, { 1: {} })],
        [season(1), season(1, {}, 11), season(1, {}, 12)],
      ),
    ),
  )
  assert.deepEqual(
    writes(calls).map(call => call.route),
    ['sonarr/api/v3/series/10', 'sonarr/api/v3/series/12'],
    'The series after a failed one are still written',
  )
  const lines = logSince(before)
  assert.deepEqual(
    lines.filter(line => line.includes('Unmonitored')).map(line => line.replace(/^.*\] /, '')),
    ['Unmonitored Frieren Season 1 in Sonarr'],
    'Only the series written is logged as a change',
  )
  const warnings = lines.filter(line => line.includes('[WARNING]'))
  assert.equal(warnings.length, 1, 'The instance gets one warning')
  assert.match(warnings[0], /\[WARNING\] Monitoring changes could not be written to Sonarr: /)
})

test('a cancelled scan is passed on once every instance has settled', async () => {
  const cancelled = (async () => {
    throw new DOMException('Scan cancelled', 'AbortError')
  }) as unknown as typeof fetch
  await assert.rejects(() => withFetch(cancelled, () => unmonitorBestOwned(twoInstances(), bothLibraries())), {
    name: 'AbortError',
  })
})

function movieResult(id: number, fields: SeasonFields = {}, instance?: string): ResultItem {
  const library = instance ? `Radarr@${instance}` : 'Radarr'
  return season(0, {
    key: `${library}:${id}:0`,
    library_key: `${library}:item${id}`,
    ...(instance ? { instance, instance_name: 'Radarr 4K' } : {}),
    arr: 'Radarr',
    title: `Movie ${id}`,
    ...fields,
  })
}

function movie(id: number, monitored = true, instance?: string): LocalItem {
  return {
    arr: 'Radarr',
    ...(instance ? { instance, instance_name: 'Radarr 4K' } : {}),
    id,
    title: `Movie ${id}`,
    seasons: { 0: { groups: ['Best'], size: 1, monitored } },
  }
}

const radarrConfig = (changes: Partial<Config> = {}) =>
  config({ sonarr_url: '', sonarr_key: '', radarr_url: 'http://radarr', radarr_key: 'key', ...changes })

test('Best owned movies are unmonitored through the movie editor, and nothing else about them is written', async () => {
  const calls: Call[] = []
  const before = recentLog().lines.length
  await withFetch(fakeSonarr({}, calls), () =>
    unmonitorBestOwned(radarrConfig(), input([movie(3), movie(4)], [movieResult(3), movieResult(4)])),
  )
  assert.deepEqual(calls, [
    { method: 'PUT', route: 'radarr/api/v3/movie/editor', body: { movieIds: [3, 4], monitored: false } },
  ])
  assert.deepEqual(
    logSince(before)
      .filter(line => line.includes('Unmonitored'))
      .map(line => line.replace(/^.*\] /, '')),
    ['Unmonitored Movie 3 in Radarr', 'Unmonitored Movie 4 in Radarr'],
  )
})

test('a movie is left monitored unless it is Best owned, not Ignored and monitored', async () => {
  const cases: [string, ResultItem, LocalItem][] = [
    ['Upgrade available', movieResult(1, { status: 'upgrade', upgrade_available: true, parts: [{}] }), movie(1)],
    [
      'Not on SeaDex',
      movieResult(2, { status: 'missing', releases: [], parts: [{ outcome: 'not_listed' }] }),
      movie(2),
    ],
    ['Match needs review', movieResult(3, { match_status: 'unmatched', anilist_id: null }), movie(3)],
    ['Best owned', movieResult(4, { excluded: true }), movie(4)],
    ['Best owned', movieResult(5), movie(5, false)],
    ['Best owned', movieResult(6), movie(6)],
  ]
  assert.deepEqual(
    cases.map(([, result]) => seasonStatus(result).precise.label),
    cases.map(([label]) => label),
  )
  const calls: Call[] = []
  await withFetch(fakeSonarr({}, calls), () =>
    unmonitorBestOwned(
      radarrConfig(),
      input(
        cases.map(([, , item]) => item),
        cases.map(([, result]) => result),
      ),
    ),
  )
  assert.deepEqual(
    calls.map(call => call.body),
    [{ movieIds: [6], monitored: false }],
    'An Ignored movie and an unmonitored one are left alone too',
  )
})

test('many movies are unmonitored in batches, as status tags are written', async () => {
  const ids = Array.from({ length: 501 }, (_, index) => index + 1)
  const calls: Call[] = []
  await withFetch(fakeSonarr({}, calls), () =>
    unmonitorBestOwned(
      radarrConfig(),
      input(
        ids.map(id => movie(id)),
        ids.map(id => movieResult(id)),
      ),
    ),
  )
  assert.deepEqual(
    calls.map(call => (call.body!.movieIds as number[]).length),
    [500, 1],
  )
})

const sonarrAndRadarr = () =>
  applyConfigUpdate(config({ radarr_url: 'http://radarr', radarr_key: 'key' }), {
    arr_instances: [{ id: 'uhd4k', kind: 'radarr', name: 'Radarr 4K', url: 'http://radarr4k', key: 'second-key' }],
  })
const everyLibrary = () =>
  input(
    [show(10, { 1: {} }), movie(3), movie(3, true, 'uhd4k')],
    [season(1), movieResult(3), movieResult(3, {}, 'uhd4k')],
  )

test('Sonarr and Radarr instances are written at the same time', async () => {
  const calls: Call[] = []
  const base = fakeSonarr({ 'sonarr/10': sonarrSeries(10, [1]) }, calls)
  const waiting = new Map<string, number>()
  let most = 0
  const slow = (async (request: RequestInfo | URL, init?: RequestInit) => {
    const host = new URL(String(request)).host
    waiting.set(host, (waiting.get(host) || 0) + 1)
    most = Math.max(most, [...waiting.values()].filter(Boolean).length)
    await new Promise(resolve => setTimeout(resolve, 10))
    waiting.set(host, waiting.get(host)! - 1)
    return base(request, init)
  }) as typeof fetch
  const before = recentLog().lines.length
  await withFetch(slow, () => unmonitorBestOwned(sonarrAndRadarr(), everyLibrary()))
  assert.equal(most, 3, 'Every instance is written together')
  assert.deepEqual(
    writes(calls)
      .map(call => call.route)
      .sort(),
    ['radarr/api/v3/movie/editor', 'radarr4k/api/v3/movie/editor', 'sonarr/api/v3/series/10'],
  )
  assert.deepEqual(
    logSince(before)
      .filter(line => line.includes('Unmonitored'))
      .map(line => line.replace(/^.*\] /, ''))
      .sort(),
    ['Unmonitored Frieren Season 1 in Sonarr', 'Unmonitored Movie 3 in Radarr', 'Unmonitored Movie 3 in Radarr 4K'],
  )
})

test('a Radarr instance that failed its scan is skipped, and one that rejects a write does not stop the others', async () => {
  const calls: Call[] = []
  const base = fakeSonarr({ 'sonarr/10': sonarrSeries(10, [1]) }, calls)
  await withFetch(base, () =>
    unmonitorBestOwned(sonarrAndRadarr(), { ...everyLibrary(), sourceErrors: { 'Radarr 4K': 'HTTP 503' } }),
  )
  assert.deepEqual(
    writes(calls)
      .map(call => call.route)
      .sort(),
    ['radarr/api/v3/movie/editor', 'sonarr/api/v3/series/10'],
    'Nothing is unmonitored on what a failed scan left out',
  )

  calls.length = 0
  const rejecting = (async (request: RequestInfo | URL, init?: RequestInit) =>
    new URL(String(request)).host === 'radarr'
      ? new Response('nope', { status: 500 })
      : base(request, init)) as typeof fetch
  const before = recentLog().lines.length
  await withFetch(rejecting, () => unmonitorBestOwned(sonarrAndRadarr(), everyLibrary()))
  assert.deepEqual(
    writes(calls)
      .map(call => call.route)
      .sort(),
    ['radarr4k/api/v3/movie/editor', 'sonarr/api/v3/series/10'],
    'Sonarr and Radarr 4K are still written',
  )
  const lines = logSince(before)
  assert.ok(
    lines.some(line =>
      /\[WARNING\] Monitoring changes could not be written to Radarr: .*rejected PUT \/api\/v3\/movie\/editor/.test(
        line,
      ),
    ),
    'The rejecting instance is named in a warning',
  )
  assert.equal(
    lines.some(line => line.includes('Unmonitored Movie 3 in Radarr') && !line.includes('4K')),
    false,
    'A rejected write is not logged as a change',
  )
})

test('a movie deleted from Radarr during the scan does not keep the others from being unmonitored', async () => {
  const known = [3, 4]
  const unmonitored: number[] = []
  // Radarr answers HTTP 500 and changes nothing when the movie editor is given an ID it does not know.
  const radarr = (async (request: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(request)).pathname === '/api/v3/movie') return Response.json(known.map(id => ({ id })))
    assert.equal(new URL(String(request)).pathname, '/api/v3/movie/editor')
    const { movieIds } = JSON.parse(String(init?.body)) as { movieIds: number[] }
    if (!movieIds.every(id => known.includes(id)))
      return new Response('Expected query to return 3 rows', { status: 500 })
    unmonitored.push(...movieIds)
    return Response.json([], { status: 202 })
  }) as typeof fetch
  const ids = [3, 4, 5]
  const loaded = input(
    ids.map(id => movie(id)),
    ids.map(id => movieResult(id)),
  )
  const before = recentLog().lines.length
  await withFetch(radarr, () => unmonitorBestOwned(radarrConfig(), loaded))
  assert.deepEqual(unmonitored, [3, 4])
  assert.deepEqual(
    logSince(before).map(line => line.replace(/^.*\] /, '')),
    ['Unmonitored Movie 3 in Radarr', 'Unmonitored Movie 4 in Radarr'],
    'The deleted movie is not logged as a change',
  )
})
