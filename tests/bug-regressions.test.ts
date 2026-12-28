import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { api } from '../server/http.js'
import { createAniList, pickAniListSearchResult } from '../server/anilist.js'
import { autoNotifyNew } from '../server/notifications.js'
import { scanCoordinator } from '../server/scan-coordinator.js'
import {
  CACHE_FILE,
  CONFIG_FILE,
  DATA_DIR,
  HISTORY_FILE,
  LOG_FILE,
  NOTIFIED_FILE,
  RELEASE_CHANGES_FILE,
  RESULTS_FILE,
  USER_RULES_FILE,
} from '../server/paths.js'
import { DEFAULT_CONFIG, loadConfig } from '../server/config.js'
import { committedResults, currentResults } from '../server/current-results.js'
import { stubAniList } from './support/anilist.js'
import { resultItem, seasonResult, seedResults } from './support/results.js'
import { compareScans } from '../server/scan-comparison.js'
import { buildScanHistoryEntry, loadScanHistory } from '../server/history.js'
import { loadUserRules } from '../server/user-rules.js'
import { qbReadTorrents } from '../server/qbittorrent.js'
import { readLogTail } from '../server/logging.js'
import { resetRuntimeForTests } from './support/runtime.js'
import { createScanService } from '../server/scan.js'
import { mergeComplementaryCandidates, seadexBest } from '../server/catalog.js'
import { loadLocalLibrary } from '../server/library.js'
import { join } from 'node:path'
import { assessTitle, listedScope, assessedSeason } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'
import { keepFiles } from './support/config-files.js'

test('Radarr includes non-theatrical releases and reads legacy movie-file ownership', async () => {
  const original = globalThis.fetch
  const movies = [
    { id: 1, title: 'Digital movie', digitalRelease: '2000-01-01' },
    { id: 2, title: 'Physical movie', physicalRelease: '2000-01-01' },
    {
      id: 3,
      title: 'Owned movie',
      hasFile: true,
      sizeOnDisk: 123,
      movieFile: { id: 30, size: 123, releaseGroup: 'Best group' },
    },
    { id: 4, title: 'Upcoming movie', inCinemas: '2999-01-01', digitalRelease: '2999-02-01' },
    { id: 5, title: 'Unknown movie' },
    { id: 6, title: 'Statistics movie', statistics: { sizeOnDisk: 456, releaseGroups: ['Another group'] } },
    {
      id: 7,
      title: 'Empty statistics movie',
      hasFile: true,
      statistics: { sizeOnDisk: 0, releaseGroups: [] },
      movieFile: { id: 70, size: 789, releaseGroup: 'Best group' },
    },
  ]
  globalThis.fetch = async () => Response.json(movies)
  try {
    const { items } = await loadLocalLibrary({
      ...DEFAULT_CONFIG,
      radarr_url: 'http://radarr.test',
      radarr_key: 'fixture',
    })
    assert.deepEqual(
      items.map(item => item.id),
      [1, 2, 3, 6, 7],
    )
    assert.deepEqual(items.find(item => item.id === 3)?.seasons[0], {
      groups: ['Best group'],
      size: 123,
      monitored: false,
      files: [{ size: 123, episodes: [], group: 'Best group' }],
    })
    assert.deepEqual(items.find(item => item.id === 6)?.seasons[0], {
      groups: ['Another group'],
      size: 456,
      monitored: false,
      files: [{ size: 456, episodes: [], group: 'Another group' }],
    })
    assert.deepEqual(items.find(item => item.id === 7)?.seasons[0], {
      groups: ['Best group'],
      size: 789,
      monitored: false,
      files: [{ size: 789, episodes: [], group: 'Best group' }],
    })
  } finally {
    globalThis.fetch = original
  }
})

test('multi-season catalog torrents select only the requested season files', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () =>
    Response.json({
      totalPages: 1,
      items: [
        {
          alID: 42,
          expand: {
            trs: [
              {
                releaseGroup: 'Best group',
                tracker: 'Nyaa',
                infoHash: 'a'.repeat(40),
                isBest: true,
                files: [
                  { name: 'Show S01E01.mkv', length: 100 },
                  { name: 'Show S02E01.mkv', length: 200 },
                ],
              },
            ],
          },
        },
      ],
    })
  try {
    const catalog = await seadexBest()
    const candidate = catalog.get(42)!.releases[0]
    assert.deepEqual(listedScope(candidate, { seasons: { 1: 1, 2: 1 } })?.selected_files, ['Show S01E01.mkv'])
  } finally {
    globalThis.fetch = original
  }
})

test('an unmapped later season cannot inherit the first season recommendation', () => {
  const local = { groups: ['Old group'], size: 100, episode_numbers: [1] }
  const result = assessedSeason(
    assessTitle({
      item: { arr: 'Sonarr', id: 1, title: 'Show', seasons: { 2: local } },
      chain: [{ season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 1 }], episodeCount: 1 }],
      catalog: new Map([
        [
          42,
          seadexEntry(
            [
              {
                releaseGroup: 'Best group',
                tracker: 'Nyaa',
                quality: '1080p',
                size: 200,
                file_count: 1,
                info_hashes: ['a'.repeat(40)],
                is_best: true,
                tags: [],
              },
            ],
            { url: 'https://seadex.moe/42/', notes: '' },
          ),
        ],
      ]),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    2,
  )
  assert.equal(result.match_status, 'unmatched')
  assert.equal(result.status, 'missing')
  assert.deepEqual(result.releases, [])
  assert.equal(result.group_id, 42)
  assert.equal(result.local_size, 100)
})

test('a mapped season lists the releases of a multi-season catalog that land on its episodes, whatever seasons they label', () => {
  const local = { groups: [], size: 0, episode_numbers: [1] }
  const candidate = {
    releaseGroup: 'Best group',
    tracker: 'Nyaa',
    quality: '1080p',
    size: 100,
    file_count: 1,
    info_hashes: ['a'.repeat(40)],
    is_best: true,
    tags: [],
  }
  const chain = [1, 2, 3].map(season => ({
    season,
    id: 40 + season,
    ids: [40 + season],
    parts: [{ id: 40 + season, episodeCount: 1 }],
  }))
  const first = [{ ...candidate, source_files: [{ name: 'Show S01E01.mkv', length: 100 }] }]
  const second = [
    {
      ...candidate,
      releaseGroup: 'Other group',
      info_hashes: ['b'.repeat(40)],
      source_files: [{ name: 'Show S02E01.mkv', length: 100 }],
    },
  ]
  const fields = { url: 'https://seadex.moe/43/', notes: '' }
  const source = seadexEntry([...first, ...second], fields)
  const item = { arr: 'Sonarr' as const, id: 1, title: 'Show', seasons: { 3: local } }
  const result = assessedSeason(
    assessTitle({
      item,
      chain,
      catalog: new Map([[43, source]]),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    3,
  )
  assert.equal(result.match_status, 'matched')
  assert.equal(result.status, 'upgrade')
  assert.deepEqual(
    result.releases.map(release => release.selected_files || []),
    [[], []],
  )
  assert.deepEqual(
    result.parts?.map(part => part.outcome),
    ['listed'],
  )
  assert.equal(result.url, source.url)

  for (const filed of [[candidate], first]) {
    const single = assessedSeason(
      assessTitle({
        item,
        chain,
        catalog: new Map([[43, seadexEntry(filed, fields)]]),
        libraryKey: 'Sonarr:item1',
        arrUrl: null,
      }),
      3,
    )
    assert.equal(single.status, 'upgrade')
    assert.equal(single.releases.length, 1)
  }
  const direct = assessedSeason(
    assessTitle({
      item: { ...item, seasons: { 2: local } },
      chain,
      catalog: new Map([[42, source]]),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    2,
  )
  assert.equal(direct.status, 'upgrade')
  assert.equal(direct.releases.length, 2)
})

test('each part takes only its own files of a catalog torrent that also holds another season', () => {
  const otherSeason = [
    { name: 'Show S01E01.mkv', length: 10 },
    { name: 'Show S01E02.mkv', length: 10 },
  ]
  const release = (files: { name: string; length: number }[]) => ({
    releaseGroup: 'Best group',
    tracker: 'Nyaa',
    quality: '1080p',
    tags: [],
    size: files.reduce((sum, file) => sum + file.length, 0),
    file_count: files.length,
    is_best: true,
    info_hashes: ['a'.repeat(40)],
    source_files: files,
    torrent_files: [{ hash: 'a'.repeat(40), files }],
  })
  for (const partIndex of [0, 1]) {
    const partFiles = [1, 2].map(episode => ({ name: `Show S02E${partIndex * 2 + episode}.mkv`, length: 100 }))
    const candidate = release([...otherSeason, ...partFiles])
    const part = { seasons: { 1: 2, 2: 4 }, season: 2, cours: [2, 2], part: partIndex }
    const scoped = listedScope(candidate, part)
    assert.deepEqual(
      scoped?.selected_files,
      partFiles.map(file => file.name),
    )
    assert.equal(scoped?.size, 200)
    assert.deepEqual(scoped?.torrent_files, candidate.torrent_files)
    assert.equal(listedScope(release(partFiles), part)?.selected_files, undefined)
  }
})

test('log tails retain the first line and complete lines on a byte boundary', t => {
  mkdirSync(join(DATA_DIR, 'logs'), { recursive: true })
  keepFiles(t, [LOG_FILE])
  writeFileSync(LOG_FILE, 'first\nsecond\nthird\n')
  assert.deepEqual(readLogTail(), ['first', 'second', 'third'])
  assert.deepEqual(readLogTail(13), ['second', 'third'])
  assert.deepEqual(readLogTail(12), ['third'])
  writeFileSync(LOG_FILE, 'rotated\n')
  assert.deepEqual(readLogTail(), ['rotated'])
  writeFileSync(LOG_FILE, '')
  assert.deepEqual(readLogTail(), [])
})

test('persisted collections tolerate non-object JSON roots and invalid array entries', t => {
  keepFiles(t, [CONFIG_FILE, CACHE_FILE, RESULTS_FILE, USER_RULES_FILE, HISTORY_FILE])
  for (const root of ['null', '[]', '7']) {
    for (const file of [CONFIG_FILE, CACHE_FILE, RESULTS_FILE, USER_RULES_FILE, HISTORY_FILE]) writeFileSync(file, root)
    assert.deepEqual(loadConfig().arr_instances, [])
    assert.deepEqual(createAniList({ cacheFile: CACHE_FILE }).cacheInfo(), { entries: 0, valid: false })
    assert.deepEqual(committedResults(), { results: [], last_run: null })
    assert.deepEqual(loadUserRules(), { mappings: {}, season_mappings: {}, exclusions: [] })
    assert.deepEqual(loadScanHistory(), [])
  }
  writeFileSync(RESULTS_FILE, JSON.stringify({ results: [null, 7, [], { key: 'valid' }], last_run: 3 }))
  assert.deepEqual(
    committedResults().results.map(result => result.key),
    ['valid'],
  )
  assert.deepEqual(committedResults().results[0].releases, [])
  assert.equal(committedResults().last_run, null)
})

test('saved results are parsed once and read again whenever the results file changes', async t => {
  keepFiles(t, [RESULTS_FILE, RELEASE_CHANGES_FILE])
  writeFileSync(RESULTS_FILE, JSON.stringify({ results: [{ key: 'first' }], last_run: '2026-01-01T00:00:00Z' }))
  const first = committedResults().results
  assert.deepEqual(
    first.map(result => result.key),
    ['first'],
  )
  assert.equal(committedResults().results, first, 'Status polls reuse an unchanged file instead of parsing it again')
  await seedResults([resultItem({ key: 'saved' })], '2026-01-02T00:00:00Z')
  assert.deepEqual(
    committedResults().results.map(result => result.key),
    ['saved'],
  )
  assert.equal(committedResults().last_run, '2026-01-02T00:00:00Z')
  writeFileSync(RESULTS_FILE, JSON.stringify({ results: [{ key: 'edited' }, { key: 'outside' }], last_run: null }))
  assert.deepEqual(
    committedResults().results.map(result => result.key),
    ['edited', 'outside'],
    'A file replaced outside the app is read again',
  )
  rmSync(RESULTS_FILE)
  assert.deepEqual(committedResults(), { results: [], last_run: null })
})

test('a changed qBittorrent address or password signs in again', async () => {
  resetRuntimeForTests()
  const original = globalThis.fetch
  const logins: string[] = []
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/auth/login')) {
      logins.push(String(init?.body))
      return new Response('Ok.', { headers: { 'Set-Cookie': 'SID=fixture' } })
    }
    return Response.json([{ hash }])
  }
  const hash = 'a'.repeat(40)
  try {
    const config = {
      ...DEFAULT_CONFIG,
      qbittorrent_url: 'http://one.test',
      qbittorrent_user: 'user',
      qbittorrent_pass: 'first',
    }
    for (const changed of [{}, { qbittorrent_url: 'http://two.test' }, { qbittorrent_pass: 'second' }])
      await qbReadTorrents({ ...config, ...changed }, [hash])
    assert.equal(logins.length, 3)
    assert.equal(new URLSearchParams(logins[2]).get('password'), 'second')
  } finally {
    globalThis.fetch = original
    resetRuntimeForTests()
  }
})

test('an invalid qBittorrent list is an error, and the next read stands on its own', async () => {
  resetRuntimeForTests()
  const original = globalThis.fetch
  let list: unknown = { error: 'bad response' }
  globalThis.fetch = async input =>
    String(input).endsWith('/auth/login')
      ? new Response('Ok.', { headers: { 'Set-Cookie': 'SID=fixture' } })
      : Response.json(list)
  try {
    const config = {
      ...DEFAULT_CONFIG,
      qbittorrent_url: 'http://qbit.test',
      qbittorrent_user: 'user',
      qbittorrent_pass: 'pass',
    }
    const hash = 'a'.repeat(40)
    await assert.rejects(qbReadTorrents(config, [hash]), /invalid torrent list/)
    list = [{ hash }]
    assert.equal((await qbReadTorrents(config, [hash])).length, 1)
  } finally {
    globalThis.fetch = original
    resetRuntimeForTests()
  }
})

test('scan cancellation aborts scan requests while independent requests remain usable', async () => {
  resetRuntimeForTests()
  const original = globalThis.fetch
  let started!: () => void
  const ready = new Promise<void>(resolve => {
    started = resolve
  })
  let independentSignal: AbortSignal | undefined
  globalThis.fetch = async (input, init) => {
    const signal = init?.signal as AbortSignal
    if (String(input).includes('independent')) {
      independentSignal = signal
      return Response.json({ ok: true })
    }
    started()
    return new Promise<Response>((_resolve, reject) => {
      const abort = () => reject(signal.reason)
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    })
  }
  try {
    const scan = createScanService({
      seadexBest: async () => {
        await api('http://scan.test')
        return new Map()
      },
    }).run(DEFAULT_CONFIG)
    await ready
    assert.deepEqual(await api('http://independent.test'), { ok: true })
    assert.equal(scanCoordinator().cancel(), true)
    await scan
    assert.equal(independentSignal?.aborted, false)
    assert.equal(scanCoordinator().statusFields().cancelled, true)
    const controller = new AbortController()
    controller.abort()
    await api('http://independent.test', undefined, { signal: controller.signal })
    assert.equal(independentSignal?.aborted, true)
  } finally {
    globalThis.fetch = original
    resetRuntimeForTests()
  }
})

test('scan cancellation interrupts AniList rate-limit backoff immediately', async () => {
  resetRuntimeForTests()
  const original = globalThis.fetch
  let rateLimited!: () => void
  const ready = new Promise<void>(resolve => {
    rateLimited = resolve
  })
  globalThis.fetch = async () => {
    rateLimited()
    return new Response('', { status: 429, headers: { 'Retry-After': '60' } })
  }
  try {
    const anilist = createAniList()
    const scan = createScanService({
      seadexBest: async () => {
        await anilist.search('Anime')
        return new Map()
      },
    }).run(DEFAULT_CONFIG)
    await ready
    scanCoordinator().cancel()
    const start = Date.now()
    await scan
    assert.ok(Date.now() - start < 1000, 'Cancellation should interrupt the 61-second delay')
    assert.equal(scanCoordinator().statusFields().cancelled, true)
  } finally {
    globalThis.fetch = original
    resetRuntimeForTests()
  }
})

test('after a restart, a full scan shows the saved results until it publishes its first title', async t => {
  keepFiles(t, [RESULTS_FILE])
  writeFileSync(
    RESULTS_FILE,
    JSON.stringify({
      results: [1, 2].map(id => ({
        key: `old-${id}`,
        library_key: `Sonarr:item${id}`,
        title: `Saved ${id}`,
        arr: 'Sonarr',
      })),
      last_run: '2026-12-01T00:00:00.000Z',
    }),
  )
  resetRuntimeForTests()
  let entered!: () => void, release!: () => void
  const ready = new Promise<void>(resolve => {
    entered = resolve
  })
  const blocked = new Promise<void>(resolve => {
    release = resolve
  })
  const scan = createScanService({
    seadexBest: async () => new Map(),
    localItems: async () =>
      [1, 2].map(id => ({ arr: 'Sonarr', id, title: `Title ${id}`, seasons: { 1: { groups: [], size: 0 } } })),
    anilist: stubAniList({
      chain: async () => {
        entered()
        await blocked
        return []
      },
    }),
    recordReleaseChanges: async () => {},
    autoNotifyNew: async () => 0,
  }).run(DEFAULT_CONFIG)
  try {
    await ready
    assert.equal(scanCoordinator().statusFields().running, true)
    assert.deepEqual(
      currentResults().results.map(result => result.title),
      ['Saved 1', 'Saved 2'],
      'The library never goes empty while the first title is assessed',
    )
    assert.equal(currentResults().last_run, '2026-12-01T00:00:00.000Z')
  } finally {
    release()
    await scan
    resetRuntimeForTests()
  }
  assert.deepEqual(
    currentResults().results.map(result => result.title),
    ['Title 1', 'Title 2'],
  )
})

test('incremental unmatched results retain other library titles throughout the scan', async () => {
  resetRuntimeForTests()
  await seedResults([{ key: 'old', library_key: 'Sonarr:item1', title: 'Existing', arr: 'Sonarr' }])
  let entered!: () => void, release!: () => void
  const ready = new Promise<void>(resolve => {
    entered = resolve
  })
  const blocked = new Promise<void>(resolve => {
    release = resolve
  })
  const scan = createScanService({
    seadexBest: async () => new Map(),
    localItems: async () =>
      [2, 3].map(id => ({ arr: 'Sonarr', id, title: `New ${id}`, seasons: { 1: { groups: [], size: 0 } } })),
    anilist: stubAniList({
      chain: async title => {
        if (title === 'New 3') {
          entered()
          await blocked
        }
        return []
      },
    }),
    recordReleaseChanges: async () => {},
    autoNotifyNew: async () => 0,
  }).run(DEFAULT_CONFIG, 'sonarr', { sonarr: [2, 3] })
  try {
    await ready
    assert.deepEqual(
      currentResults().results.map(result => result.title),
      ['Existing', 'New 2'],
    )
  } finally {
    release()
    await scan
    resetRuntimeForTests()
  }
})

test('notification failure preserves the completed scan instead of restoring stale results', async () => {
  resetRuntimeForTests()
  await seedResults([{ key: 'old', title: 'Old', arr: 'Sonarr' }])
  await createScanService({
    seadexBest: async () => new Map(),
    localItems: async () => [],
    recordReleaseChanges: async () => {},
    autoNotifyNew: async () => {
      throw new Error('Webhook offline')
    },
  }).run(DEFAULT_CONFIG)
  assert.deepEqual(committedResults().results, [])
  assert.deepEqual(currentResults().results, [])
  assert.equal(scanCoordinator().statusFields().error, null)
  assert.ok(currentResults().last_run)
})

test('a scan is saved with a time that reads the same in every time zone, also when it fails', async () => {
  resetRuntimeForTests()
  const recorded: string[] = []
  let offline = false
  const service = createScanService({
    seadexBest: async () => {
      if (offline) throw new Error('SeaDex offline')
      return new Map()
    },
    localItems: async () => [],
    recordReleaseChanges: async () => {},
    autoNotifyNew: async () => 0,
    recordScanHistory: async (comparison, runAt) => {
      recorded.push(runAt)
      return buildScanHistoryEntry(comparison, runAt)
    },
  })
  await service.run(DEFAULT_CONFIG)
  offline = true
  await service.run(DEFAULT_CONFIG)
  assert.equal(recorded.length, 2)
  assert.equal(committedResults().last_run, recorded[0])
  for (const runAt of recorded) assert.equal(new Date(runAt).toISOString(), runAt)
  resetRuntimeForTests()
})

test('notifications delivered before interruption remain marked as delivered', async () => {
  const results = ['one', 'two'].map((title, index) =>
    seasonResult({
      key: `Sonarr:${index}:1:Best`,
      title,
      status: 'upgrade',
      releases: [
        {
          kind: 'best',
          releaseGroup: 'Best',
          tracker: '',
          quality: '',
          tags: [],
          size: 0,
          torrent_available: true,
          info_hashes: [],
        },
      ],
    }),
  )
  rmSync(NOTIFIED_FILE, { force: true })
  const sent: string[][] = []
  const interrupted = () =>
    autoNotifyNew(
      { ...DEFAULT_CONFIG, webhook: 'https://fixture.test' },
      results,
      compareScans([], results),
      async (_webhook, results, onSent) => {
        sent.push(results.map(result => result.title))
        onSent?.(results[0])
        assert.equal(JSON.parse(readFileSync(NOTIFIED_FILE, 'utf8')).length, sent.length, 'Saved before the batch ends')
        throw new Error('Interrupted')
      },
    )
  await assert.rejects(interrupted(), /Interrupted/)
  await assert.rejects(interrupted(), /Interrupted/)
  assert.deepEqual(sent, [['one', 'two'], ['two']])
})

test('release uploads without known episode coverage stay separate from complementary batches', () => {
  const candidate = (hash: string, names: string[]) => ({
    releaseGroup: 'Group',
    tracker: 'Nyaa',
    quality: '1080p',
    tags: [],
    size: 100,
    file_count: 1,
    info_hashes: [hash.repeat(40)],
    is_best: true,
    source_files: names.map(name => ({ name, length: 100 })),
  })
  for (const uploads of [
    [candidate('a', ['Movie.mkv']), candidate('b', ['Movie remux.mkv'])],
    [candidate('a', ['Batch.mkv']), candidate('b', ['Show.S01E01.mkv']), candidate('c', ['Show.S01E02.mkv'])],
    [candidate('b', ['Show.S01E01.mkv']), candidate('a', ['Batch.mkv']), candidate('c', ['Show.S01E02.mkv'])],
  ]) {
    const merged = mergeComplementaryCandidates(uploads)
    assert.equal(merged.length, 2)
    assert.equal(merged.find(release => release.info_hashes.includes('a'.repeat(40)))?.info_hashes.length, 1)
    if (uploads.length === 3)
      assert.equal(merged.find(release => release.info_hashes.includes('b'.repeat(40)))?.info_hashes.length, 2)
  }
})

test('AniList chain ignores non-anime sequel relations', async () => {
  const queriedIds: number[] = []
  const anilist = createAniList({
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body || '{}')) as { variables: { ids?: number[] } }
      const ids = variables.ids || []
      queriedIds.push(...ids)
      return Response.json({
        data: {
          Page: {
            media: ids.flatMap(id =>
              id === 180675
                ? [
                    {
                      id: 180675,
                      format: 'TV',
                      season: 'SPRING',
                      seasonYear: 2025,
                      episodes: 12,
                      title: { english: 'Apocalypse Hotel', romaji: 'Apocalypse Hotel' },
                      relations: {
                        edges: [
                          { relationType: 'SEQUEL', node: { id: 207065, type: 'MANGA' } },
                          { relationType: 'SEQUEL', node: { id: 999999, type: 'ANIME' } },
                        ],
                      },
                    },
                  ]
                : [],
            ),
          },
        },
      })
    },
  })
  const chain = await anilist.resolveChain('Apocalypse Hotel', { overrideId: 180675 })
  assert.deepEqual(queriedIds, [180675, 999999])
  assert.deepEqual(
    chain.map(entry => entry.ids),
    [[180675]],
  )
})

test('AniList title lookup strips trailing TVDB year disambiguation and prefers the matching release year', async () => {
  const queries: string[] = []
  const dororoCandidates = [
    {
      id: 5760,
      format: 'TV',
      seasonYear: 1969,
      title: { english: 'Dororo', romaji: 'Dororo' },
      coverImage: { large: 'cover-1969' },
    },
    {
      id: 101347,
      format: 'TV',
      seasonYear: 2019,
      title: { english: 'Dororo', romaji: 'Dororo' },
      coverImage: { large: 'cover-2019' },
    },
  ]
  const anilist = createAniList({
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body || '{}')) as { variables: { t?: string; ids?: number[] } }
      if (variables.t) {
        queries.push(String(variables.t))
        return Response.json({
          data: { Page: { media: variables.t === 'Dororo' ? dororoCandidates : [] } },
        })
      }
      return Response.json({
        data: {
          Page: {
            media: (variables.ids || []).map(id => ({
              id,
              type: 'ANIME',
              format: 'TV',
              episodes: 24,
              title: { english: 'Dororo', romaji: 'Dororo' },
              relations: { edges: [] },
            })),
          },
        },
      })
    },
  })
  const resolved = await anilist.resolveTitle({ title: 'Dororo (2019)', kind: 'series', requiredSeasons: [1] })
  assert.equal(resolved.groupId, 101347)
  assert.equal(queries[0], 'Dororo')

  const yuukiCandidates = [
    { id: 97856, format: 'TV_SHORT', seasonYear: 2017, title: { romaji: 'Yuuki Yuuna wa Yuusha-bu Shozoku' } },
    {
      id: 20800,
      format: 'TV',
      seasonYear: 2014,
      title: { english: 'Yuki Yuna is a Hero', romaji: 'Yuuki Yuuna wa Yuusha de Aru' },
    },
  ]
  assert.equal(pickAniListSearchResult(yuukiCandidates, 'Yuuki Yuuna Is a Hero')?.id, 20800)
})
