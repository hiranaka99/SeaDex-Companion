import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const directory = mkdtempSync(join(tmpdir(), 'seadex-runtime-'))
const measurements = {}
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

async function measure(name, work) {
  const times = []
  for (let run = 0; run < 6; run++) {
    const start = performance.now()
    await work()
    if (run) times.push(performance.now() - start)
  }
  measurements[name] = Number(times.sort((a, b) => a - b)[2].toFixed(3))
}

async function fixture(build = new URL('../dist/', import.meta.url)) {
  process.env.DATA_DIR = mkdtempSync(join(directory, 'scan-'))
  const { createScanService } = await import(new URL('server/scan.js', build))
  const { createAniList } = await import(new URL('server/anilist.js', build))
  const { DEFAULT_CONFIG } = await import(new URL('server/config.js', build))
  const { seadexBest } = await import(new URL('server/catalog.js', build))
  const { committedResults } = await import(new URL('server/current-results.js', build))
  const ids = Array.from({ length: 1000 }, (_, i) => i + 1)
  const numbers = ids.slice(0, 17)
  const items = ids.map(id => ({
    id,
    arr: 'Sonarr',
    title: `Benchmark Series ${id}`,
    episodes: numbers.map(episode => ({ season: 1, episode, absolute: episode, air_date: '2024-01-01' })),
    seasons: {
      1: {
        groups: ['Local'],
        size: 8500000000,
        monitored: true,
        every_episode_has_file: true,
        episode_numbers: numbers,
        episode_count: 17,
        groups_by_episode: { Local: numbers },
        files: numbers.map(e => ({ group: 'Local', episodes: [e], size: 500000000 })),
      },
    },
  }))
  const media = items.map(({ id, title }) => [
    id,
    {
      id,
      type: 'ANIME',
      format: 'TV',
      episodes: 17,
      title: { romaji: title },
      relations: { edges: [] },
    },
  ])
  const listed = items.slice(0, 600).map(({ id, title }) => ({
    alID: id,
    expand: {
      trs: ['Best', 'Alternate', 'Other'].map((releaseGroup, index) => ({
        releaseGroup,
        tracker: 'Nyaa',
        isBest: index === 0,
        url: `https://nyaa.si/view/${id * 10 + index}`,
        infoHash: (id * 10 + index).toString(16).padStart(40, '0'),
        files: numbers.map(e => ({
          name: `[${releaseGroup}] ${title} - ${String(e).padStart(2, '0')} (BD 1080p HEVC FLAC) [A1B2C3D4].mkv`,
          length: 510000000 + e,
        })),
      })),
    },
  }))
  const catalog = await seadexBest({ loadPage: async () => ({ items: listed, totalPages: 1 }) })
  const rules = { mappings: Object.fromEntries(ids.map(id => [`Sonarr:item${id}`, id])), exclusions: [] }
  const service = createScanService({
    localItems: async () => items,
    seadexBest: async () => catalog,
    loadUserRules: () => rules,
    anilist: createAniList({ offlineMedia: Object.fromEntries(media), cacheFile: null }),
    onScanFinished() {},
    settleImports() {},
    autoNotifyNew: async () => 0,
  })
  return { items, run: () => service.run(DEFAULT_CONFIG), results: () => committedResults().results }
}

async function compareScans(baseline) {
  assert.notEqual(
    realpathSync(baseline),
    realpathSync(new URL('../dist/', import.meta.url)),
    'Use a separate compiled build for the baseline',
  )
  const before = await fixture(pathToFileURL(resolve(baseline) + sep))
  const after = await fixture()
  const pairs = []
  for (let i = 0; i < 16; i++) {
    const pair = {}
    for (const scan of i % 2 ? [after, before] : [before, after]) {
      const key = scan === before ? 'before' : 'after'
      const cpu = process.cpuUsage()
      const start = performance.now()
      await scan.run()
      pair[key] = performance.now() - start
      const delta = process.cpuUsage(cpu)
      pair[key + 'Cpu'] = (delta.user + delta.system) / 1000
    }
    if (i >= 2) pairs.push(pair)
  }
  assert.equal(after.results().length, 1000)
  assert.equal(digest(before.results()), digest(after.results()))
  for (const key of ['before', 'after', 'beforeCpu', 'afterCpu']) {
    const times = pairs.map(pair => pair[key]).sort((a, b) => a - b)
    measurements[key] = (times[6] + times[7]) / 2
  }
  measurements.pairs = pairs
}

async function benchmark() {
  const scan = await fixture()
  const { items } = scan
  const { DEFAULT_CONFIG } = await import('../dist/server/config.js')
  const { scopeHashes } = await import('../dist/server/season-scope.js')
  const { libraryResults } = await import('../dist/server/results-view.js')
  const { groupResults } = await import('../dist/frontend/src/utils.js')
  const { libraryTitles, libraryUpgradeSummary } = await import('../dist/frontend/src/library-view.js')
  const { PersistentUsenetCache, USENET_CACHE_LIMIT } = await import('../dist/server/usenet-cache.js')
  const { staticFiles } = await import('../dist/server/static-files.js')
  const { unmonitorBestOwned } = await import('../dist/server/arr-monitoring.js')
  const { readNzbDocument } = await import('../dist/server/newznab-xml.js')
  const { seasonResult } = await import('../dist/tests/support/results.js')
  await measure('rescan', scan.run)
  const results = scan.results()
  assert.equal(results.length, 1000)
  const releases = results.flatMap(result => result.releases).filter(r => !r.selected_files?.length)
  measurements.wholeReleases = releases.length
  await measure('scopeHashes', () => releases.map(scopeHashes))
  let view = libraryResults(results)
  await measure('projectOneEdit', () => {
    const changed = results.with(0, { ...results[0], excluded: true })
    view = libraryResults(changed)
  })
  let groups = groupResults(view)
  let titles = libraryTitles(groups)
  await measure('groupOneEdit', () => {
    const changed = view.with(0, { ...view[0], excluded: false })
    const next = groupResults(changed)
    measurements.reusedCards = next.filter((card, i) => card === groups[i]).length
    groups = next
    titles = libraryTitles(next)
  })
  measurements.output = digest([results, view, groups, libraryUpgradeSummary(titles), releases.map(scopeHashes)])
  const cache = new PersistentUsenetCache(join(directory, 'lookups.json'))
  let n = 0
  const insert = () =>
    cache.set(
      {
        provider: 'animetosho',
        hash: (++n).toString(16).padStart(40, '0'),
        fingerprint: 'a'.repeat(64),
        checkedAt: n,
        lastAttemptAt: n,
        retryAt: 0,
        failure: { kind: 'failed', code: 'network', message: 'offline' },
      },
      { baseUrl: 'https://example.invalid' },
    )
  while (n < USENET_CACHE_LIMIT) insert()
  await measure('insert600AtCapacity', () => {
    for (let i = 0; i < 600; i++) insert()
  })
  assert.equal(cache.size, USENET_CACHE_LIMIT)
  cache.reset()
  const segments = Array.from(
    { length: 3000 },
    (_, i) => `<segment bytes="750000" number="${i + 1}">part-${i}@example.test</segment>`,
  ).join('\n')
  const file = `<file subject="video.mkv (1/3000)"><segments>${segments}</segments></file>`
  const bytes = Buffer.from(`<nzb>${file.repeat(24)}</nzb>`)
  await measure('parseNzb', () => {
    const { files } = readNzbDocument(bytes)
    assert.equal(files.length, 24)
    assert.ok(files.every(f => f.bytes === 2250000000))
  })
  const monitored = items.slice(0, 12)
  const owned = monitored.map(({ id, title }) =>
    seasonResult({
      key: String(id),
      library_key: `Sonarr:item${id}`,
      title,
      season: 1,
      arr: 'Sonarr',
      status: 'best',
      match_status: 'matched',
      best_group: 'Local',
      have: ['Local'],
      parts: [{ settled: true, holders: ['Local'] }],
      releases: [{ ...releases[0], releaseGroup: 'Local' }],
    }),
  )
  let writes = 0
  globalThis.fetch = async (input, init) => {
    if (new URL(input).pathname === '/api') return Response.json({ current: 'v3' })
    await pause(10)
    if (init?.method === 'PUT') writes++
    return Response.json({ seasons: [{ seasonNumber: 1, monitored: true }] })
  }
  await measure('unmonitor12', async () => {
    writes = 0
    await unmonitorBestOwned(
      { ...DEFAULT_CONFIG, sonarr_url: 'http://sonarr', sonarr_key: 'test', arr_unmonitor_best_owned: true },
      { items: monitored, results: owned, outOfScope: [], sourceErrors: {} },
    )
    assert.equal(writes, 12)
  })
  const assets = resolve(process.argv[2] || 'static')
  realpathSync(join(assets, 'index.html'))
  await measure('warmAssets', () => staticFiles(assets).warm())
}

try {
  if (process.argv[2] === '--compare-scans') await compareScans(process.argv[3])
  else await benchmark()
  console.log(JSON.stringify(measurements))
} finally {
  rmSync(directory, { recursive: true, force: true })
}
