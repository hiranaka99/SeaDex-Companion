import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, test } from 'node:test'
import {
  applyConfigUpdate,
  DEFAULT_CONFIG,
  integrationConfig,
  loadConfig,
  publicConfig,
  sabnzbdCategories,
  saveConfig,
} from '../server/config.js'
import { CONFIG_FILE, ENCRYPTED_SECRETS_FILE, SECRETS_KEY_FILE } from '../server/paths.js'
import { DIRECT_READ_LIMIT, loadLocalLibrary } from '../server/library.js'
import {
  arrInstances,
  configuredArrInstances,
  downloadCategory,
  instanceCategory,
  instanceOf,
  libraryConnected,
  parseLibraryKey,
  sourceNameOf,
} from '../shared/arr-instances.js'
import { libraryItemKey, setExclusion } from '../server/user-rules.js'
import { arrScopeOptions, testIntegration } from '../server/integration-tests.js'
import { assessmentSignature, createScanService, librarySignature, resultSettingsChanged } from '../server/scan.js'
import { currentResults, loadResultSettings } from '../server/current-results.js'
import { scanCoordinator } from '../server/scan-coordinator.js'
import { stubAniList } from './support/anilist.js'
import { resetRuntimeForTests } from './support/runtime.js'
import { seedResults } from './support/results.js'
import { seadexEntry } from './support/seadex-entry.js'
import { cardKey } from '../shared/ids.js'
import { groupResults } from '../frontend/src/utils.js'
import type { Config, JsonObject, ScanScope } from '../server/types.js'
import { libraryResults } from '../server/results-view.js'
import type { ScanComparison } from '../server/scan-comparison.js'
import { ignoreTargets } from '../shared/ignore-targets.js'
import { GB, isolateScans, seasonCandidate } from './support/scanned-library.js'

function serveArr(routes: Record<string, unknown>, calls: string[] = []) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const route = `${url.host}${url.pathname}${url.search}`
    calls.push(`${init?.method || 'GET'} ${route}${typeof init?.body === 'string' ? ` ${init.body}` : ''}`)
    const found = route in routes ? route : `${url.host}${url.pathname}` in routes ? `${url.host}${url.pathname}` : null
    if (found === null) return new Response('not found', { status: 404 })
    return Response.json(routes[found])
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

const aired = '2020-01-05T09:00:00Z'
const episodes = (count: number, fileId = 0) =>
  Array.from({ length: count }, (_, index) => ({
    seasonNumber: 1,
    episodeNumber: index + 1,
    episodeFileId: fileId ? fileId + index : 0,
    airDate: aired,
  }))
const series = (id: number, title: string, extra: JsonObject = {}) => ({
  id,
  title,
  titleSlug: title.toLowerCase().replace(/ /g, '-'),
  seriesType: 'anime',
  tags: [],
  rootFolderPath: '/data/anime',
  path: `/data/anime/${title}`,
  seasons: [{ seasonNumber: 1, statistics: { sizeOnDisk: 0, releaseGroups: [] } }],
  ...extra,
})
const sonarrRoutes = (host: string, shows: JsonObject[], tags: JsonObject[] = []) => ({
  [`${host}/api`]: { current: 'v3' },
  [`${host}/api/v3/series`]: shows,
  [`${host}/api/v3/tag`]: tags,
  [`${host}/api/v3/rootfolder`]: [{ path: '/data/anime' }, { path: '/data/tv' }],
  ...Object.fromEntries(
    shows.flatMap(show => [
      [`${host}/api/v3/series/${show.id}`, show],
      [`${host}/api/v3/episode?seriesId=${show.id}&includeEpisodeFile=true`, episodes(2)],
    ]),
  ),
})
const sonarr = (changes: Partial<Config> = {}): Config => ({
  ...DEFAULT_CONFIG,
  sonarr_url: 'http://sonarr',
  sonarr_key: 'key',
  ...changes,
})

test('a library scope keeps only anime series, wanted tags, and chosen root folders', async () => {
  const shows = [
    series(1, 'Anime Kept', { tags: [5] }),
    series(2, 'Western Show', { seriesType: 'standard', tags: [5] }),
    series(3, 'Anime Elsewhere', { tags: [5], rootFolderPath: '/data/tv', path: '/data/tv/Anime Elsewhere' }),
    series(4, 'Anime Untagged'),
    series(5, 'Anime Skipped', { tags: [5, 9] }),
  ]
  const calls: string[] = []
  const config = sonarr({
    sonarr_scope: {
      anime_only: true,
      include_tags: ['seadex'],
      exclude_tags: ['skip'],
      root_folders: ['/data/anime/'],
    },
  })
  const { items, outOfScope, sourceErrors } = await withFetch(
    serveArr(
      sonarrRoutes('sonarr', shows, [
        { id: 5, label: 'SeaDex' },
        { id: 9, label: 'skip' },
      ]),
      calls,
    ),
    () => loadLocalLibrary(config),
  )
  assert.deepEqual(sourceErrors, {})
  assert.deepEqual(
    items.map(item => item.title),
    ['Anime Kept'],
  )
  assert.deepEqual(items[0].tags, [5])
  assert.deepEqual(
    outOfScope,
    [2, 3, 4, 5].map(id => ({ instance: 'sonarr', id, tags: shows.find(show => show.id === id)!.tags })),
  )
  assert.deepEqual(
    calls.filter(call => call.includes('/episode')),
    ['GET sonarr/api/v3/episode?seriesId=1&includeEpisodeFile=true'],
    'Titles outside the scope cost no episode requests',
  )
})

test('each scope rule works on its own, and an empty scope reads no tags', async () => {
  const shows = [
    series(1, 'One', { tags: [5] }),
    series(2, 'Two', { seriesType: 'standard' }),
    series(3, 'Three', { path: 'D:\\Media\\TV\\Three', rootFolderPath: 'D:\\Media\\TV\\' }),
  ]
  const load = async (scope: Config['sonarr_scope'], calls: string[] = []) =>
    (
      await withFetch(serveArr(sonarrRoutes('sonarr', shows, [{ id: 5, label: 'keep' }]), calls), () =>
        loadLocalLibrary(sonarr({ sonarr_scope: scope })),
      )
    ).items.map(item => item.id)
  const none = { anime_only: false, include_tags: [], exclude_tags: [], root_folders: [] }
  const calls: string[] = []
  assert.deepEqual(await load(none, calls), [1, 2, 3])
  assert.equal(
    calls.some(call => call.endsWith('/tag')),
    false,
  )
  assert.deepEqual(await load({ ...none, anime_only: true }), [1, 3])
  assert.deepEqual(await load({ ...none, include_tags: ['keep'] }), [1])
  assert.deepEqual(await load({ ...none, exclude_tags: ['keep'] }), [2, 3])
  assert.deepEqual(
    await load({ ...none, root_folders: ['d:/media/tv'] }),
    [3],
    'Windows paths match whatever their slashes or case',
  )
  assert.deepEqual(
    await load({ ...none, include_tags: ['missing'] }),
    [],
    'A tag the instance does not have matches nothing',
  )
})

test('Radarr movies are scoped by tag and root folder; the anime rule does not apply to them', async () => {
  const movie = (id: number, extra: JsonObject = {}) => ({
    id,
    title: `Movie ${id}`,
    titleSlug: `movie-${id}`,
    inCinemas: aired,
    tags: [],
    rootFolderPath: '/movies/anime',
    path: `/movies/anime/Movie ${id}`,
    ...extra,
  })
  const routes = {
    'radarr/api/v3/movie': [
      movie(1, { tags: [3] }),
      movie(2),
      movie(3, { tags: [3], rootFolderPath: '/movies/other', path: '/movies/other/Movie 3' }),
    ],
    'radarr/api/v3/tag': [{ id: 3, label: 'anime' }],
  }
  const config = {
    ...DEFAULT_CONFIG,
    radarr_url: 'http://radarr',
    radarr_key: 'key',
    radarr_scope: { anime_only: true, include_tags: ['anime'], exclude_tags: [], root_folders: ['/movies/anime'] },
  }
  const { items, outOfScope } = await withFetch(serveArr(routes), () => loadLocalLibrary(config))
  assert.deepEqual(
    items.map(item => item.id),
    [1],
  )
  assert.deepEqual(
    outOfScope.map(item => item.id),
    [2, 3],
  )
})

test('a scope whose tags cannot be read fails that source instead of scanning everything', async () => {
  const routes = sonarrRoutes('sonarr', [series(1, 'One')]) as Record<string, unknown>
  delete routes['sonarr/api/v3/tag']
  const config = sonarr({
    sonarr_scope: { anime_only: false, include_tags: ['seadex'], exclude_tags: [], root_folders: [] },
  })
  await assert.rejects(() => withFetch(serveArr(routes), () => loadLocalLibrary(config)), /Sonarr: HTTP 404/)
})

const additionalInstance = (changes: JsonObject = {}) => ({
  id: 'uhd4k',
  kind: 'sonarr',
  name: 'Sonarr 4K',
  url: 'http://sonarr4k/',
  key: 'second-key',
  category: 'sonarr-4k',
  sabnzbd_category: 'nzb-4k',
  ...changes,
})

test('additional instances are validated, keep their key when it is left blank, and never expose it', () => {
  const saved = applyConfigUpdate(DEFAULT_CONFIG, { arr_instances: [additionalInstance()] })
  assert.deepEqual(saved.arr_instances, [
    {
      id: 'uhd4k',
      kind: 'sonarr',
      name: 'Sonarr 4K',
      url: 'http://sonarr4k',
      key: 'second-key',
      category: 'sonarr-4k',
      sabnzbd_category: 'nzb-4k',
      scope: { anime_only: false, include_tags: [], exclude_tags: [], root_folders: [] },
    },
  ])
  const edited = applyConfigUpdate(saved, {
    arr_instances: [additionalInstance({ key: '', name: 'UHD', scope: { anime_only: true, include_tags: 'A, b' } })],
  })
  assert.equal(edited.arr_instances[0].key, 'second-key', 'A blank key keeps the stored one')
  assert.deepEqual(edited.arr_instances[0].scope, {
    anime_only: true,
    include_tags: ['a', 'b'],
    exclude_tags: [],
    root_folders: [],
  })
  assert.deepEqual(
    publicConfig(edited).arr_instances.map(instance => [instance.key, instance.key_configured]),
    [['', true]],
  )
  assert.deepEqual(applyConfigUpdate(saved, { arr_instances: [] }).arr_instances, [])
  for (const [instances, message] of [
    [[additionalInstance({ id: 'sonarr' })], /identifier/],
    [[additionalInstance({ id: 'UP' })], /identifier/],
    [[additionalInstance(), additionalInstance()], /identifiers must be unique/],
    [[additionalInstance({ name: ' ' })], /name of 1 to 40/],
    [[additionalInstance({ name: 'radarr' })], /already used/],
    [[additionalInstance(), additionalInstance({ id: 'other1', name: 'sonarr 4k' })], /already used/],
    [[additionalInstance({ kind: 'lidarr' })], /either Sonarr or Radarr/],
    [[additionalInstance({ kind: 'radarr' })], /cannot change between/],
    [
      Array.from({ length: 11 }, (_, index) => additionalInstance({ id: `inst${index}`, name: `Instance ${index}` })),
      /At most 10/,
    ],
  ] as const)
    assert.throws(() => applyConfigUpdate(saved, { arr_instances: instances }), message)
})

test('instance keys are stored encrypted with the other credentials', () => {
  const files = [CONFIG_FILE, ENCRYPTED_SECRETS_FILE, SECRETS_KEY_FILE]
  const saved = files.map(file => (existsSync(file) ? readFileSync(file) : null))
  try {
    for (const file of files) rmSync(file, { force: true })
    saveConfig(
      applyConfigUpdate(DEFAULT_CONFIG, {
        sonarr_url: 'http://sonarr',
        sonarr_key: 'first-key',
        arr_instances: [additionalInstance()],
      }),
    )
    assert.equal(readFileSync(CONFIG_FILE, 'utf8').includes('second-key'), false)
    const stored = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    assert.equal('key' in stored.arr_instances[0], false)
    const loaded = loadConfig()
    assert.equal(loaded.sonarr_key, 'first-key')
    assert.deepEqual(
      loaded.arr_instances.map(instance => [instance.id, instance.name, instance.key]),
      [['uhd4k', 'Sonarr 4K', 'second-key']],
    )
    saveConfig({ ...loaded, arr_instances: [] })
    assert.deepEqual(loadConfig().arr_instances, [])
  } finally {
    files.forEach((file, index) => {
      const data = saved[index]
      if (data) writeFileSync(file, data)
      else rmSync(file, { force: true })
    })
  }
})

test('every instance has its own identity, download categories, and webhook scope', () => {
  const config = applyConfigUpdate(sonarr({ sonarr_category: 'tv', sabnzbd_sonarr_category: 'nzb-tv' }), {
    arr_instances: [
      additionalInstance(),
      additionalInstance({ id: 'films2', kind: 'radarr', name: 'Radarr 4K', url: '', key: '' }),
    ],
  })
  assert.deepEqual(
    arrInstances(config).map(instance => [instance.id, instance.name, instance.primary]),
    [
      ['sonarr', 'Sonarr', true],
      ['radarr', 'Radarr', true],
      ['uhd4k', 'Sonarr 4K', false],
      ['films2', 'Radarr 4K', false],
    ],
  )
  assert.deepEqual(
    configuredArrInstances(config).map(instance => instance.id),
    ['sonarr', 'uhd4k'],
  )
  assert.equal(libraryItemKey({ arr: 'Sonarr', id: 10 }), 'Sonarr:item10')
  assert.equal(libraryItemKey({ arr: 'Sonarr', instance: 'uhd4k', id: 10 }), 'Sonarr@uhd4k:item10')
  assert.deepEqual(parseLibraryKey('Sonarr@uhd4k:item10'), { instanceId: 'uhd4k', arr: 'Sonarr', itemId: 10 })
  assert.deepEqual(parseLibraryKey('Radarr:item7'), { instanceId: 'radarr', arr: 'Radarr', itemId: 7 })
  assert.equal(parseLibraryKey('Sonarr:10'), null)
  assert.equal(downloadCategory(config, { arr: 'Sonarr' }, 'torrent'), 'tv')
  assert.equal(downloadCategory(config, { arr: 'Sonarr', instance: 'uhd4k' }, 'torrent'), 'sonarr-4k')
  assert.equal(downloadCategory(config, { arr: 'Sonarr', instance: 'uhd4k' }, 'usenet'), 'nzb-4k')
  assert.equal(
    downloadCategory(config, { arr: 'Sonarr', instance: 'gone' }, 'torrent'),
    '',
    'A removed instance has no category to send to',
  )
  assert.deepEqual(
    sabnzbdCategories(config),
    ['nzb-tv', 'radarr-anime', 'nzb-4k'],
    'An unconfigured instance adds no category to check',
  )
})

test('the browser sees the same instances, categories, and connection as the server', () => {
  const config = applyConfigUpdate(sonarr({ sonarr_category: 'tv', sabnzbd_sonarr_category: 'nzb-tv' }), {
    arr_instances: [
      additionalInstance(),
      additionalInstance({ id: 'films2', kind: 'radarr', name: 'Radarr 4K', url: 'http://radarr4k/', key: '' }),
    ],
  })
  const browser = publicConfig(config)
  assert.deepEqual(
    arrInstances(browser).map(instance => [instance.id, instance.configured]),
    arrInstances(config).map(instance => [instance.id, instance.configured]),
  )
  assert.deepEqual(
    configuredArrInstances(browser).map(instance => instance.id),
    ['sonarr', 'uhd4k'],
    'A saved key counts as configured although the browser never sees it',
  )
  const additional = instanceOf(browser, { arr: 'Sonarr', instance: 'uhd4k' })
  assert.equal(additional?.name, 'Sonarr 4K')
  assert.equal(additional && instanceCategory(additional, 'usenet'), 'nzb-4k')
  assert.equal(downloadCategory(browser, { arr: 'Sonarr', instance: 'uhd4k' }, 'torrent'), 'sonarr-4k')
  assert.equal(downloadCategory(browser, { arr: 'Sonarr' }, 'usenet'), 'nzb-tv')
  const blank = publicConfig(applyConfigUpdate(config, { radarr_category: '  ', sabnzbd_radarr_category: '' }))
  assert.equal(downloadCategory(blank, { arr: 'Radarr' }, 'torrent'), '', 'A blank category sends without one')
  assert.equal(downloadCategory(blank, { arr: 'Radarr' }, 'usenet'), '')
  assert.equal(sourceNameOf({ arr: 'Sonarr', instance: 'uhd4k', instance_name: 'Sonarr 4K' }), 'Sonarr 4K')
  assert.equal(sourceNameOf({ arr: 'Radarr' }), 'Radarr')
})

test('a library is connected through any instance, primary or additional', () => {
  assert.equal(libraryConnected(publicConfig(DEFAULT_CONFIG)), false)
  assert.equal(libraryConnected(publicConfig(sonarr())), true)
  assert.equal(libraryConnected(publicConfig(sonarr({ sonarr_key: '' }))), false, 'An address alone is not enough')
  const onlyAdditional = applyConfigUpdate(DEFAULT_CONFIG, { arr_instances: [additionalInstance()] })
  assert.equal(libraryConnected(onlyAdditional), true)
  assert.equal(libraryConnected(publicConfig(onlyAdditional)), true)
  assert.equal(libraryConnected(null), false)
})

test('the same anime in two instances stays two results, two cards, and two sources of errors', async () => {
  resetRuntimeForTests()
  const config = applyConfigUpdate(sonarr(), { arr_instances: [additionalInstance()] })
  const routes = {
    ...sonarrRoutes('sonarr', [series(10, 'Shared Anime')]),
    ...sonarrRoutes('sonarr4k', [series(10, 'Shared Anime')]),
  }
  const dependencies = {
    seadexBest: async () =>
      new Map([
        [
          42,
          seadexEntry(
            [
              {
                releaseGroup: 'Best',
                tracker: 'Nyaa',
                quality: '1080p',
                tags: [],
                size: 100,
                file_count: 2,
                info_hashes: ['a'.repeat(40)],
                is_best: true,
              },
            ],
            { url: 'https://seadex.moe/42/', notes: '' },
          ),
        ],
      ]),
    anilist: stubAniList({
      chain: [{ season: 1, id: 42, ids: [42], episodeCount: 2, parts: [{ id: 42, episodeCount: 2 }] }],
    }),
    recordReleaseChanges: async () => {},
    autoNotifyNew: async () => 0,
    recordScanHistory: async () => ({}) as never,
    onScanFinished: () => {},
  }
  try {
    await withFetch(serveArr(routes), () => createScanService(dependencies).run(config))
    const results = currentResults().results
    assert.equal(scanCoordinator().statusFields().error, null)
    assert.deepEqual(
      results.map(result => [result.key, result.library_key, result.instance, result.instance_name, result.arr_url]),
      [
        ['Sonarr:42:1:Best', 'Sonarr:item10', undefined, undefined, 'http://sonarr/series/shared-anime'],
        ['Sonarr@uhd4k:42:1:Best', 'Sonarr@uhd4k:item10', 'uhd4k', 'Sonarr 4K', 'http://sonarr4k/series/shared-anime'],
      ],
    )
    assert.deepEqual(results.map(cardKey), ['42', 'uhd4k:42'])
    assert.deepEqual(
      groupResults(libraryResults(results)).map(card => [card.key, card.source, card.anilist_id, card.seasons.length]),
      [
        ['42', 'Sonarr', 42, 1],
        ['uhd4k:42', 'Sonarr 4K', 42, 1],
      ],
    )

    const broken = { ...routes } as Record<string, unknown>
    delete broken['sonarr4k/api/v3/series']
    await withFetch(serveArr(broken), () => createScanService(dependencies).run(config))
    assert.deepEqual(scanCoordinator().statusFields().source_errors, { 'Sonarr 4K': 'HTTP 404' })
    assert.deepEqual(
      currentResults()
        .results.map(result => result.library_key)
        .sort(),
      ['Sonarr:item10', 'Sonarr@uhd4k:item10'],
    )

    await withFetch(serveArr(routes), () => createScanService(dependencies).run(sonarr()))
    assert.deepEqual(
      currentResults().results.map(result => result.library_key),
      ['Sonarr:item10'],
    )
  } finally {
    resetRuntimeForTests()
  }
})

test('a renamed instance that cannot be reached at the next scan keeps its results', async () => {
  resetRuntimeForTests()
  await seedResults([])
  const named = (name: string) => applyConfigUpdate(sonarr(), { arr_instances: [additionalInstance({ name })] })
  const routes: Record<string, unknown> = {
    ...sonarrRoutes('sonarr', [series(10, 'Shared Anime')]),
    ...sonarrRoutes('sonarr4k', [series(10, 'Shared Anime')]),
  }
  try {
    await scopedScan(routes, named('Sonarr 2'), {})
    assert.deepEqual(loadedTitles(), ['Sonarr:item10', 'Sonarr@uhd4k:item10'])
    delete routes['sonarr4k/api/v3/series']
    await scopedScan(routes, named('Sonarr 4K'), {})
    assert.deepEqual(scanCoordinator().statusFields().source_errors, { 'Sonarr 4K': 'HTTP 404' })
    assert.deepEqual(loadedTitles(), ['Sonarr:item10', 'Sonarr@uhd4k:item10'])
  } finally {
    await seedResults([])
    resetRuntimeForTests()
  }
})

test('an additional instance is tested and offers its tags and root folders from the unsaved draft', async () => {
  const draft = integrationConfig(DEFAULT_CONFIG, 'arr:uhd4k', {
    arr_instances: [additionalInstance()],
    sonarr_url: 'http://ignored',
  })
  assert.equal(draft.sonarr_url, '', 'Only the instance list of the draft applies')
  const routes = {
    ...sonarrRoutes(
      'sonarr4k',
      [],
      [
        { id: 2, label: 'Zeta' },
        { id: 1, label: 'alpha' },
      ],
    ),
    'sonarr4k/api/v3/system/status': { appName: 'Sonarr', version: '4.0.9' },
  }
  await withFetch(serveArr(routes), async () => {
    assert.equal(await testIntegration(draft, 'arr:uhd4k'), 'Connected to Sonarr 4.0.9')
    assert.deepEqual(await arrScopeOptions(draft, 'arr:uhd4k'), {
      tags: ['alpha', 'zeta'],
      root_folders: ['/data/anime', '/data/tv'],
    })
  })
  await assert.rejects(() => testIntegration(draft, 'arr:missing'), /Unknown Sonarr or Radarr instance/)
  await assert.rejects(
    () =>
      testIntegration(
        integrationConfig(DEFAULT_CONFIG, 'arr:uhd4k', { arr_instances: [additionalInstance({ key: '' })] }),
        'arr:uhd4k',
      ),
    /Sonarr 4K URL and API key are required/,
  )
})

const movie = (id: number, extra: JsonObject = {}) => ({
  id,
  title: `Movie ${id}`,
  titleSlug: `movie-${id}`,
  inCinemas: aired,
  tags: [],
  rootFolderPath: '/movies/anime',
  path: `/movies/anime/Movie ${id}`,
  ...extra,
})
const radarrRoutes = (host: string, movies: JsonObject[], tags: JsonObject[] = []) => ({
  [`${host}/api/v3/movie`]: movies,
  [`${host}/api/v3/tag`]: tags,
  ...Object.fromEntries(movies.map(film => [`${host}/api/v3/movie/${film.id}`, film])),
})
const radarr = (config: Config, changes: Partial<Config> = {}): Config => ({
  ...config,
  radarr_url: 'http://radarr',
  radarr_key: 'key',
  ...changes,
})

async function scopedScan(routes: Record<string, unknown>, config: Config, scope: ScanScope): Promise<string[]> {
  const calls: string[] = []
  await withFetch(serveArr(routes, calls), async () => {
    await createScanService({
      seadexBest: async () => new Map(),
      anilist: stubAniList({ chain: [] }),
      recordReleaseChanges: async () => {},
      autoNotifyNew: async () => 0,
      recordScanHistory: async () => ({}) as never,
      onScanFinished: () => {},
    }).run(config, 'manual', scope)
    await scanCoordinator().postScanSettled()
  })
  assert.equal(scanCoordinator().statusFields().error, null)
  return calls
}
const catalogReads = (calls: string[]) => calls.filter(call => /\/api\/v3\/(series|movie)$/.test(call))
const loadedTitles = () => [...new Set(currentResults().results.map(result => result.library_key))].sort()

test('a scoped scan of a few titles reads only those titles from Sonarr and Radarr', async () => {
  resetRuntimeForTests()
  await seedResults([])
  const routes = {
    ...sonarrRoutes('sonarr', [series(10, 'Named Anime'), series(11, 'Other Anime')]),
    ...radarrRoutes('radarr', [movie(20), movie(21)]),
  }
  try {
    const calls = await scopedScan(routes, radarr(sonarr()), { sonarrIds: [10], radarrIds: [20] })
    assert.deepEqual(catalogReads(calls), [], 'Neither whole catalog is downloaded')
    assert.ok(calls.includes('GET sonarr/api/v3/series/10'))
    assert.ok(calls.includes('GET radarr/api/v3/movie/20'))
    assert.deepEqual(loadedTitles(), ['Radarr:item20', 'Sonarr:item10'])
  } finally {
    await seedResults([])
    resetRuntimeForTests()
  }
})

test('a title read on its own is held to the library scope like one read from the whole catalog', async () => {
  resetRuntimeForTests()
  await seedResults([])
  const review = { id: 7, label: 'seadex-review' }
  const routes = {
    ...sonarrRoutes(
      'sonarr',
      [series(10, 'Named Anime'), series(11, 'Western Show', { seriesType: 'standard', tags: [7] })],
      [review],
    ),
    ...radarrRoutes(
      'radarr',
      [movie(20), movie(21, { tags: [7], rootFolderPath: '/movies/other', path: '/movies/other/Movie 21' })],
      [review],
    ),
    'sonarr/api/v3/series/editor': {},
    'radarr/api/v3/movie/editor': {},
  }
  const config = radarr(
    sonarr({
      arr_tags_enabled: true,
      sonarr_scope: { anime_only: true, include_tags: [], exclude_tags: [], root_folders: [] },
    }),
    {
      radarr_scope: { anime_only: false, include_tags: [], exclude_tags: [], root_folders: ['/movies/anime'] },
    },
  )
  try {
    const calls = await scopedScan(routes, config, { sonarrIds: [10, 11], radarrIds: [20, 21] })
    assert.deepEqual(catalogReads(calls), [])
    assert.deepEqual(loadedTitles(), ['Radarr:item20', 'Sonarr:item10'], 'Titles outside the scope are not scanned')
    assert.equal(
      calls.some(call => call.includes('seriesId=11')),
      false,
      'A title outside the scope costs no episode requests',
    )
    assert.deepEqual(
      calls.filter(call => call.startsWith('PUT')).sort(),
      [
        'PUT radarr/api/v3/movie/editor {"movieIds":[20],"tags":[7],"applyTags":"add"}',
        'PUT radarr/api/v3/movie/editor {"movieIds":[21],"tags":[7],"applyTags":"remove"}',
        'PUT sonarr/api/v3/series/editor {"seriesIds":[10],"tags":[7],"applyTags":"add"}',
        'PUT sonarr/api/v3/series/editor {"seriesIds":[11],"tags":[7],"applyTags":"remove"}',
      ],
      'A status tag left on a title outside the scope is removed',
    )
  } finally {
    await seedResults([])
    resetRuntimeForTests()
  }
})

test('a named title deleted from Sonarr or Radarr loses its results without failing the scan', async () => {
  resetRuntimeForTests()
  await seedResults([])
  const shows = [series(10, 'Named Anime'), series(12, 'Deleted Anime')]
  const movies = [movie(20), movie(22)]
  const config = radarr(sonarr())
  try {
    await scopedScan({ ...sonarrRoutes('sonarr', shows), ...radarrRoutes('radarr', movies) }, config, {})
    assert.deepEqual(loadedTitles(), ['Radarr:item20', 'Radarr:item22', 'Sonarr:item10', 'Sonarr:item12'])
    const routes = { ...sonarrRoutes('sonarr', shows), ...radarrRoutes('radarr', movies) } as Record<string, unknown>
    delete routes['sonarr/api/v3/series/12']
    delete routes['radarr/api/v3/movie/22']
    const calls = await scopedScan(routes, config, { sonarrIds: [10, 12], radarrIds: [20, 22] })
    assert.deepEqual(catalogReads(calls), [])
    assert.deepEqual(scanCoordinator().statusFields().source_errors, {}, 'A deleted title is no integration error')
    assert.deepEqual(loadedTitles(), ['Radarr:item20', 'Sonarr:item10'])
  } finally {
    await seedResults([])
    resetRuntimeForTests()
  }
})

test('a scoped scan naming more titles than the direct-read limit reads the whole catalog once', async () => {
  resetRuntimeForTests()
  await seedResults([])
  const ids = Array.from({ length: DIRECT_READ_LIMIT + 1 }, (_, index) => index + 1)
  const routes = {
    ...sonarrRoutes(
      'sonarr',
      ids.map(id => series(id, `Anime ${id}`)),
    ),
    ...radarrRoutes(
      'radarr',
      ids.map(id => movie(id)),
    ),
  }
  try {
    const atLimit = await scopedScan(routes, radarr(sonarr()), {
      sonarrIds: ids.slice(0, DIRECT_READ_LIMIT),
      radarrIds: ids.slice(0, DIRECT_READ_LIMIT),
    })
    assert.deepEqual(catalogReads(atLimit), [], 'Titles up to the limit are read one by one')
    const calls = await scopedScan(routes, radarr(sonarr()), { sonarrIds: ids, radarrIds: ids })
    assert.deepEqual(catalogReads(calls), ['GET sonarr/api/v3/series', 'GET radarr/api/v3/movie'].sort())
    assert.equal(
      calls.some(call => /\/(series|movie)\/\d+$/.test(call)),
      false,
      'No title is read on its own once the catalog is',
    )
    assert.equal(loadedTitles().length, ids.length * 2)
  } finally {
    await seedResults([])
    resetRuntimeForTests()
  }
})

test('an additional instance reads the titles a scoped scan names one by one too', async () => {
  resetRuntimeForTests()
  await seedResults([])
  const config = applyConfigUpdate(radarr(sonarr()), {
    arr_instances: [
      additionalInstance(),
      additionalInstance({ id: 'films2', kind: 'radarr', name: 'Radarr 2', url: 'http://radarr2/' }),
    ],
  })
  const routes = {
    ...sonarrRoutes('sonarr', [series(10, 'Primary Anime')]),
    ...sonarrRoutes('sonarr4k', [series(10, 'Named Anime'), series(11, 'Other Anime')]),
    ...radarrRoutes('radarr', [movie(20)]),
    ...radarrRoutes('radarr2', [movie(20), movie(21)]),
  }
  try {
    const calls = await scopedScan(routes, config, { instances: { uhd4k: [10], films2: [21] } })
    assert.deepEqual(catalogReads(calls), [])
    assert.ok(calls.includes('GET sonarr4k/api/v3/series/10'))
    assert.ok(calls.includes('GET radarr2/api/v3/movie/21'))
    assert.deepEqual(loadedTitles(), ['Radarr@films2:item21', 'Sonarr@uhd4k:item10'])
  } finally {
    await seedResults([])
    resetRuntimeForTests()
  }
})

test('a scoped scan naming only an instance no longer in the settings keeps every saved result', async () => {
  resetRuntimeForTests()
  await seedResults([])
  const routes = { ...sonarrRoutes('sonarr', [series(10, 'Primary Anime')]), ...radarrRoutes('radarr', [movie(20)]) }
  const config = radarr(sonarr())
  try {
    await scopedScan(routes, config, {})
    assert.deepEqual(loadedTitles(), ['Radarr:item20', 'Sonarr:item10'])
    const calls = await scopedScan(routes, config, { sonarrIds: [], radarrIds: [], instances: { uhd4k: [11] } })
    assert.deepEqual(calls, [], 'No instance in the settings is read')
    assert.deepEqual(loadedTitles(), ['Radarr:item20', 'Sonarr:item10'])
  } finally {
    await seedResults([])
    resetRuntimeForTests()
  }
})

function serveArrOverlap(routes: Record<string, unknown>, calls: string[], overlapped: Set<string>) {
  const serve = serveArr(routes, calls)
  const active = new Map<string, number>()
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const kind = /\/(series|movie)(\/\d+)?$/.test(url.pathname) ? 'titles' : url.pathname.endsWith('/tag') ? 'tags' : ''
    if (!kind) return serve(input, init)
    const key = `${url.host} ${kind}`
    active.set(key, (active.get(key) ?? 0) + 1)
    if (active.get(`${url.host} ${kind === 'tags' ? 'titles' : 'tags'}`)) overlapped.add(url.host)
    try {
      await new Promise(resolve => setTimeout(resolve, 10))
      return await serve(input, init)
    } finally {
      active.set(key, active.get(key)! - 1)
    }
  }) as typeof fetch
}

test('a library load reads titles and scope tags at the same time and returns the tags it resolved', async () => {
  const tagScope = { anime_only: false, include_tags: ['seadex'], exclude_tags: ['skip'], root_folders: [] }
  const config = applyConfigUpdate(radarr(sonarr({ sonarr_scope: tagScope }), { radarr_scope: tagScope }), {
    arr_instances: [additionalInstance()],
  })
  const tags = [
    { id: 5, label: 'SeaDex' },
    { id: 9, label: 'skip' },
  ]
  const routes = {
    ...sonarrRoutes(
      'sonarr',
      [series(10, 'Kept Anime', { tags: [5] }), series(11, 'Skipped Anime', { tags: [5, 9] })],
      tags,
    ),
    ...sonarrRoutes('sonarr4k', [series(10, 'Unscoped Anime')]),
    ...radarrRoutes('radarr', [movie(20, { tags: [5] }), movie(21)], tags),
  }
  const resolved = new Map([
    ['seadex', 5],
    ['skip', 9],
  ])
  for (const scope of [{}, { sonarrIds: [10, 11], radarrIds: [20, 21], instances: { uhd4k: [10] } }]) {
    const calls: string[] = [],
      overlapped = new Set<string>()
    const load = await withFetch(serveArrOverlap(routes, calls, overlapped), () => loadLocalLibrary(config, scope))
    assert.deepEqual(load.sourceErrors, {})
    assert.deepEqual(load.items.map(libraryItemKey).sort(), ['Radarr:item20', 'Sonarr:item10', 'Sonarr@uhd4k:item10'])
    assert.deepEqual(load.outOfScope.map(item => `${item.instance}:${item.id}`).sort(), ['radarr:21', 'sonarr:11'])
    assert.deepEqual([...overlapped].sort(), ['radarr', 'sonarr'], 'Each scope tag read overlaps its title read')
    assert.deepEqual(
      load.tags,
      { sonarr: resolved, radarr: resolved },
      'The tags each instance resolved come back with the load; an instance without a tag scope reads none',
    )
    assert.equal(
      calls.some(call => call.startsWith('GET sonarr4k/api/v3/tag')),
      false,
    )
  }
})

test("a Sonarr season carries its monitored flag and whether every episode has a file, from the series' statistics", async () => {
  const show = series(10, 'Airing Anime', {
    seasons: [
      { seasonNumber: 0, monitored: false, statistics: { episodeFileCount: 0, totalEpisodeCount: 1 } },
      { seasonNumber: 1, monitored: true, statistics: { episodeFileCount: 2, totalEpisodeCount: 2, sizeOnDisk: 9 } },
      { seasonNumber: 2, monitored: false, statistics: { episodeFileCount: 2, totalEpisodeCount: 3, sizeOnDisk: 9 } },
      { seasonNumber: 3, monitored: true },
    ],
  })
  const withFile = (season: number, episode: number, fileId: number) => ({
    seasonNumber: season,
    episodeNumber: episode,
    episodeFileId: fileId,
    episodeFile: { id: fileId, size: 100, releaseGroup: 'Group' },
    airDate: aired,
  })
  const routes = {
    ...sonarrRoutes('sonarr', [show, series(11, 'Other Anime')]),
    'sonarr/api/v3/episode?seriesId=10&includeEpisodeFile=true': [
      withFile(1, 1, 1),
      withFile(1, 2, 2),
      withFile(2, 1, 3),
      withFile(2, 2, 4),
      { seasonNumber: 2, episodeNumber: 3, episodeFileId: 0, airDate: '2999-01-01T00:00:00Z' },
      withFile(3, 1, 5),
    ],
  }
  for (const scope of [{}, { sonarrIds: [10] }]) {
    const calls: string[] = []
    const { items } = await withFetch(serveArr(routes, calls), () => loadLocalLibrary(sonarr(), scope))
    const seasons = items.find(item => item.id === 10)!.seasons
    assert.deepEqual(
      Object.entries(seasons).map(([number, season]) => [number, season.monitored, season.every_episode_has_file]),
      [
        ['1', true, true],
        ['2', false, false],
        ['3', true, false],
      ],
    )
    assert.equal(calls.filter(call => call.includes('/episode')).length, scope.sonarrIds ? 1 : 2, 'No extra request')
  }
})

test('an episode counts as aired at its UTC air time, not at the start of its local air date', async () => {
  const now = Date.now()
  const hours = (count: number) => new Date(now + count * 3_600_000).toISOString()
  const today = hours(0).slice(0, 10)
  const routes = {
    ...sonarrRoutes('sonarr', [series(30, 'Weekly Anime')]),
    'sonarr/api/v3/episode?seriesId=30&includeEpisodeFile=true': [
      { seasonNumber: 1, episodeNumber: 1, episodeFileId: 0, airDate: today, airDateUtc: hours(-24 * 7) },
      { seasonNumber: 1, episodeNumber: 2, episodeFileId: 0, airDate: today, airDateUtc: hours(30) },
    ],
  }
  const { items } = await withFetch(serveArr(routes, []), () => loadLocalLibrary(sonarr()))
  assert.equal(items.find(item => item.id === 30)!.seasons[1].missing_episode_count, 1)
})

test('a Radarr movie carries its monitored flag, from the whole list and from reads by ID', async () => {
  const routes = radarrRoutes('radarr', [movie(20, { monitored: true }), movie(21, { monitored: false }), movie(22)])
  for (const scope of [{}, { radarrIds: [20, 21, 22] }]) {
    const calls: string[] = []
    const { items } = await withFetch(serveArr(routes, calls), () => loadLocalLibrary(radarr(DEFAULT_CONFIG), scope))
    assert.deepEqual(
      items.map(item => [item.id, item.seasons[0].monitored]),
      [
        [20, true],
        [21, false],
        [22, false],
      ],
      'A movie Radarr does not say it monitors reads as unmonitored',
    )
    assert.deepEqual(
      calls.sort(),
      scope.radarrIds
        ? ['GET radarr/api/v3/movie/20', 'GET radarr/api/v3/movie/21', 'GET radarr/api/v3/movie/22']
        : ['GET radarr/api/v3/movie'],
      'No extra request',
    )
  }
})

test("a scan's status-tag sync reuses the tags its library load read", async () => {
  resetRuntimeForTests()
  const config = sonarr({
    sonarr_scope: { anime_only: false, include_tags: ['seadex'], exclude_tags: [], root_folders: [] },
    arr_tags_enabled: true,
  })
  const calls: string[] = []
  const routes = {
    ...sonarrRoutes(
      'sonarr',
      [series(10, 'Kept Anime', { tags: [5] })],
      [
        { id: 5, label: 'seadex' },
        { id: 6, label: 'seadex-best' },
        { id: 7, label: 'seadex-upgradable' },
        { id: 8, label: 'seadex-unlisted' },
        { id: 9, label: 'seadex-review' },
      ],
    ),
    'sonarr/api/v3/series/editor': [],
  }
  try {
    await withFetch(serveArr(routes, calls), async () => {
      await createScanService({
        seadexBest: async () => new Map(),
        anilist: stubAniList({ chain: [] }),
        recordReleaseChanges: async () => {},
        autoNotifyNew: async () => 0,
        recordScanHistory: () => ({}) as never,
        onScanFinished: () => {},
      }).run(config)
      await scanCoordinator().postScanSettled()
    })
    assert.equal(scanCoordinator().statusFields().error, null)
    assert.equal(
      calls.filter(call => call === 'GET sonarr/api/v3/tag').length,
      1,
      'The tags read for the library scope serve the status tags too',
    )
    assert.equal(
      calls.some(call => call.startsWith('PUT sonarr/api/v3/series/editor')),
      true,
      'The status tag is still written',
    )
  } finally {
    resetRuntimeForTests()
  }
})

test('saved results are stale once scope, instances, or release preferences change', () => {
  const config = sonarr()
  const saved = { count: 3, settings: { assessment: assessmentSignature(config), library: librarySignature(config) } }
  assert.equal(resultSettingsChanged(config, saved), false)
  assert.equal(resultSettingsChanged(config, { count: 0 }), false, 'Without results there is nothing to refresh')
  const publicOnly = { ...config, tracker_mode: 'public' as const }
  assert.equal(
    resultSettingsChanged(config, { count: 3 }),
    true,
    'Results from before these settings existed were judged by the season scope that counted episodes',
  )
  assert.equal(
    resultSettingsChanged(config, {
      count: 3,
      settings: { ...saved.settings, assessment: JSON.stringify(JSON.parse(saved.settings.assessment).slice(0, -1)) },
    }),
    true,
    'Results signed before the season scope had a version are stale',
  )
  assert.equal(
    resultSettingsChanged(publicOnly, { count: 3 }),
    true,
    'Results from before tracker modes list private releases that public-tracker mode leaves out',
  )
  assert.equal(resultSettingsChanged({ ...config, verify_release_files: false }, { count: 3 }), true)
  assert.equal(resultSettingsChanged(publicOnly, saved), true, 'Switching tracker mode makes results stale')
  const reachable = { ...config, tracker_mode: 'reachable' as const }
  const savedReachable = {
    count: 3,
    settings: { ...saved.settings, assessment: assessmentSignature(reachable, ['ab']) },
  }
  assert.equal(resultSettingsChanged(reachable, saved), true)
  assert.equal(resultSettingsChanged(reachable, { count: 3 }), true)
  assert.equal(resultSettingsChanged(reachable, savedReachable), false)
  assert.equal(resultSettingsChanged(config, savedReachable), true)
  assert.equal(
    resultSettingsChanged({ ...reachable, verify_release_files: false }, savedReachable),
    true,
    'Other settings still make reachable-tracker results stale',
  )
  assert.equal(
    resultSettingsChanged({ ...config, release_preferences: { ...config.release_preferences, strict: true } }, saved),
    true,
  )
  assert.equal(
    resultSettingsChanged({ ...config, sonarr_scope: { ...config.sonarr_scope, anime_only: true } }, saved),
    true,
  )
  assert.equal(resultSettingsChanged(applyConfigUpdate(config, { arr_instances: [additionalInstance()] }), saved), true)
  assert.equal(
    resultSettingsChanged({ ...config, sonarr_category: 'other', notify_enabled: false }, saved),
    false,
    'Unrelated settings leave the results current',
  )
})

test('a movie that leaves the library with its file loses its status tag', async () => {
  resetRuntimeForTests()
  await seedResults([])
  // TMDB has no release date for many original videos, so only the file makes such a movie part of the library.
  const undated = { inCinemas: undefined, tags: [3, 7] }
  const held = movie(20, { ...undated, tags: [3], movieFile: { id: 1, size: 5, releaseGroup: 'Best' } })
  const routes = (film: JsonObject) => ({
    ...radarrRoutes('radarr', [film, movie(21, { tags: [7] })], [{ id: 7, label: 'seadex-review' }]),
    'radarr/api/v3/movie/editor': {},
  })
  const config: Config = { ...DEFAULT_CONFIG, radarr_url: 'http://radarr', radarr_key: 'key', arr_tags_enabled: true }
  const writes = (calls: string[]) => calls.filter(call => call.startsWith('PUT'))
  try {
    assert.deepEqual(writes(await scopedScan(routes(held), config, {})), [
      'PUT radarr/api/v3/movie/editor {"movieIds":[20],"tags":[7],"applyTags":"add"}',
    ])
    const deleted = writes(await scopedScan(routes(movie(20, undated)), config, {}))
    assert.deepEqual(loadedTitles(), ['Radarr:item21'], 'The movie is no longer in the library')
    assert.deepEqual(deleted, ['PUT radarr/api/v3/movie/editor {"movieIds":[20],"tags":[7],"applyTags":"remove"}'])
  } finally {
    await seedResults([])
    resetRuntimeForTests()
  }
})

test('a series left with no file and no aired episode loses its status tag', async () => {
  resetRuntimeForTests()
  await seedResults([])
  const routes = (tags: number[], fileId: number) => ({
    ...sonarrRoutes(
      'sonarr',
      [series(10, 'Undated Anime', { tags }), series(11, 'Aired Anime', { tags: [7] })],
      [{ id: 7, label: 'seadex-review' }],
    ),
    'sonarr/api/v3/episode?seriesId=10&includeEpisodeFile=true': [
      {
        seasonNumber: 1,
        episodeNumber: 1,
        episodeFileId: fileId,
        ...(fileId ? { episodeFile: { id: fileId, size: 5, releaseGroup: 'Best' } } : {}),
      },
    ],
    'sonarr/api/v3/series/editor': {},
  })
  const config = sonarr({ arr_tags_enabled: true })
  const writes = (calls: string[]) => calls.filter(call => call.startsWith('PUT'))
  try {
    assert.deepEqual(writes(await scopedScan(routes([3], 1), config, {})), [
      'PUT sonarr/api/v3/series/editor {"seriesIds":[10],"tags":[7],"applyTags":"add"}',
    ])
    const deleted = writes(await scopedScan(routes([3, 7], 0), config, {}))
    assert.deepEqual(loadedTitles(), ['Sonarr:item11'], 'The series is no longer in the library')
    assert.deepEqual(deleted, ['PUT sonarr/api/v3/series/editor {"seriesIds":[10],"tags":[7],"applyTags":"remove"}'])
  } finally {
    await seedResults([])
    resetRuntimeForTests()
  }
})

describe('settings changed before a scan that cannot reach one instance', () => {
  isolateScans({ beforeEach, afterEach })

  const config = applyConfigUpdate(sonarr(), { arr_instances: [additionalInstance()] })
  const smallest: Config = { ...config, release_preferences: { ...config.release_preferences, size: 'smallest' } }

  function twoSonarrs() {
    const held = { sonarr: { group: 'Encode', gb: 1.5 }, sonarr4k: { group: 'Old', gb: 1 } }
    let compared!: ScanComparison
    const service = createScanService({
      seadexBest: async () =>
        new Map([[42, seadexEntry([seasonCandidate('Remux', 6, 'a'), seasonCandidate('Encode', 1.5, 'b')])]]),
      anilist: stubAniList({
        chain: [{ season: 1, id: 42, ids: [42], episodeCount: 12, parts: [{ id: 42, episodeCount: 12 }] }],
      }),
      recordReleaseChanges: async () => {},
      recordScanHistory: async comparison => {
        compared = comparison
        return {} as never
      },
      autoNotifyNew: async () => 0,
      onScanFinished: () => {},
    })
    const season = (key: string) => {
      const found = compared.seasons.find(({ current }) => current.library_key === key)
      assert.ok(found, `${key} is in the results`)
      return found
    }
    return {
      held,
      primary: () => season('Sonarr:item10'),
      additional: () => season('Sonarr@uhd4k:item10'),
      async scan(settings: Config, down = '', scope: ScanScope = {}) {
        const routes: Record<string, unknown> = {}
        for (const [host, { group, gb }] of Object.entries(held)) {
          if (host === down) continue
          const statistics = { sizeOnDisk: 12 * gb * GB, releaseGroups: [group] }
          Object.assign(
            routes,
            sonarrRoutes(host, [series(10, 'Show', { seasons: [{ seasonNumber: 1, statistics }] })]),
          )
          routes[`${host}/api/v3/episode?seriesId=10&includeEpisodeFile=true`] = episodes(12, 1).map(episode => ({
            ...episode,
            episodeFile: { id: episode.episodeFileId, size: gb * GB, releaseGroup: group },
          }))
        }
        await withFetch(serveArr(routes), () => service.run(settings, 'manual', scope))
        await scanCoordinator().postScanSettled()
        assert.equal(scanCoordinator().statusFields().error, null)
      },
    }
  }
  const outdated = (settings: Config) => resultSettingsChanged(settings, loadResultSettings())

  test('its results count as judged under the earlier settings until a scan reaches it', async () => {
    const library = twoSonarrs()
    await library.scan(config)
    const { library_key, season, releases } = library.additional().current
    await setExclusion(library_key!, season!, '', true, ignoreTargets({ releases }, ''))
    for (let scans = 0; scans < 2; scans++) {
      await library.scan(smallest, 'sonarr4k')
      assert.deepEqual(Object.keys(scanCoordinator().statusFields().source_errors), ['Sonarr 4K'])
      assert.equal(library.primary().current.best_group, 'Encode')
      assert.equal(library.additional().current.best_group, 'Remux', 'It keeps the target of the earlier preferences')
      assert.equal(outdated(smallest), true)
      assert.deepEqual(library.additional().endedIgnores, [])
    }
    await library.scan(smallest, 'sonarr4k', { sonarrIds: [10] })
    assert.equal(outdated(smallest), true, 'A scan of one title elsewhere changes nothing about it')

    await library.scan(smallest)
    assert.equal(library.additional().baseline, true)
    assert.equal(library.additional().current.best_group, 'Encode')
    assert.deepEqual(library.additional().endedIgnores, [
      { part: '', description: 'S01 no longer ignored: your preferences now pick another release' },
    ])
    assert.equal(outdated(smallest), false)
    await library.scan(smallest)
    assert.equal(library.additional().baseline, false)
  })

  test('the instances it reached are compared as usual from the next scan on', async () => {
    const library = twoSonarrs()
    await library.scan(config)
    await library.scan(smallest, 'sonarr4k')
    assert.equal(library.primary().baseline, true)
    library.held.sonarr = { group: 'Other', gb: 1 }
    await library.scan(smallest, 'sonarr4k')
    assert.equal(library.primary().baseline, false)
    assert.equal(library.primary().regression?.description, 'Your files changed: Encode → Other')
  })

  test('only its own library scope makes its results outdated', async () => {
    const library = twoSonarrs()
    const anime = { ...config.sonarr_scope, anime_only: true }
    await library.scan(config)
    await library.scan({ ...config, sonarr_scope: anime }, 'sonarr4k')
    assert.equal(outdated({ ...config, sonarr_scope: anime }), false)

    const narrowed = applyConfigUpdate(config, { arr_instances: [additionalInstance({ scope: anime })] })
    await library.scan(narrowed, 'sonarr4k')
    assert.equal(outdated(narrowed), true)
    await library.scan(config, 'sonarr4k')
    assert.equal(outdated(config), false, 'Settings put back are those its results were judged under')
  })

  test('an instance without results leaves nothing outdated', async () => {
    const library = twoSonarrs()
    await library.scan(sonarr())
    await library.scan(smallest, 'sonarr4k')
    assert.equal(outdated(smallest), false)
  })
})

describe('a scan of one title before any whole scan', () => {
  isolateScans({ beforeEach, afterEach })

  test('leaves results that reflect the current settings', async () => {
    const config = sonarr({ tracker_mode: 'public' })
    await scopedScan(sonarrRoutes('sonarr', [series(10, 'Show')]), config, { sonarrIds: [10] })
    assert.deepEqual(loadedTitles(), ['Sonarr:item10'])
    assert.equal(resultSettingsChanged(config, loadResultSettings()), false)
    assert.equal(resultSettingsChanged(sonarr(), loadResultSettings()), true)
  })

  test('that finds nothing leaves no settings behind for the next one', async () => {
    const routes = sonarrRoutes('sonarr', [series(10, 'Show', { seriesType: 'standard' })])
    const animeOnly = sonarr({ sonarr_scope: { ...DEFAULT_CONFIG.sonarr_scope, anime_only: true } })
    await scopedScan(routes, animeOnly, { sonarrIds: [10] })
    assert.deepEqual(loadedTitles(), [])
    await scopedScan(routes, sonarr(), { sonarrIds: [10] })
    assert.deepEqual(loadedTitles(), ['Sonarr:item10'])
    assert.equal(resultSettingsChanged(sonarr(), loadResultSettings()), false)
  })

  test('says the library scope is outdated when a whole scan under another one found nothing', async () => {
    const routes = sonarrRoutes('sonarr', [series(10, 'Show', { seriesType: 'standard' })])
    const animeOnly = sonarr({ sonarr_scope: { ...DEFAULT_CONFIG.sonarr_scope, anime_only: true } })
    await scopedScan(routes, animeOnly, {})
    assert.deepEqual(loadedTitles(), [])
    await scopedScan(routes, sonarr(), { sonarrIds: [10] })
    assert.deepEqual(loadedTitles(), ['Sonarr:item10'])
    assert.equal(resultSettingsChanged(sonarr(), loadResultSettings()), true)
  })
})
