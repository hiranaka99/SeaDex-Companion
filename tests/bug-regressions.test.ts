import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { api } from '../server/http.js'
import type { ResultItem } from '../shared/contracts.js'
import { seasonAnilistIds } from '../shared/season-parts.js'
import { createAniList, pickAniListSearchResult } from '../server/anilist.js'
import { autoNotifyNew } from '../server/notifications.js'
import { autocheckState, getState, cancelScan, setState } from '../server/scan-state.js'
import {
  CACHE_FILE,
  CONFIG_FILE,
  DATA_DIR,
  ENCRYPTED_SECRETS_FILE,
  HISTORY_FILE,
  LOG_FILE,
  RELEASE_CHANGES_FILE,
  RESULTS_FILE,
  USER_RULES_FILE,
} from '../server/paths.js'
import { DEFAULT_CONFIG, loadConfig, saveConfig } from '../server/config.js'
import { committedResults, commitResults, currentResults } from '../server/current-results.js'
import { stubAniList } from './support/anilist.js'
import { resultItem, seasonResult, seedResults } from './support/results.js'
import { compareScans } from '../server/scan-comparison.js'
import { loadScanHistory } from '../server/history.js'
import { loadUserRules } from '../server/user-rules.js'
import { qbGetTorrents } from '../server/qbittorrent.js'
import { readLogTail, recentLog } from '../server/logging.js'
import { resetRuntimeForTests } from './support/runtime.js'
import { createScanService } from '../server/scan.js'
import { mergeComplementaryCandidates, seadexBest } from '../server/catalog.js'
import { loadLocalLibrary } from '../server/library.js'
import type { SeaDexEntry } from '../server/types.js'
import {
  processAutocheck,
  processWebhookScans,
  queueWebhookScan,
  refreshAutocheckSchedule,
  resetWebhookScanState,
  startScheduler,
} from '../server/scheduler.js'
import { join } from 'node:path'
import { assessTitle, listedScope, assessedSeason } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'
import { qbPhase } from '../server/qbittorrent-adapter.js'
import { episodeFromFilename, episodeRangeLabel, episodeTitle } from '../shared/releases.js'

async function preserveFiles(files: string[], action: () => void | Promise<void>) {
  const saved = files.map(file => (existsSync(file) ? readFileSync(file) : null))
  try {
    await action()
  } finally {
    files.forEach((file, index) => {
      const data = saved[index]
      if (data) writeFileSync(file, data)
      else rmSync(file, { force: true })
    })
  }
}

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
      [1, 2, 3, 6],
    )
    assert.deepEqual(items.find(item => item.id === 3)?.seasons[0], {
      groups: ['Best group'],
      size: 123,
      files: [{ size: 123, episodes: [], group: 'Best group' }],
    })
    assert.deepEqual(items.find(item => item.id === 6)?.seasons[0], {
      groups: ['Another group'],
      size: 456,
      files: [{ size: 456, episodes: [], group: 'Another group' }],
    })
  } finally {
    globalThis.fetch = original
  }
})

test('empty Radarr statistics cannot hide an already-owned best movie file', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () =>
    Response.json([
      {
        id: 1,
        title: 'Owned movie',
        hasFile: true,
        statistics: { sizeOnDisk: 0, releaseGroups: [] },
        movieFile: { id: 10, size: 123, releaseGroup: 'Best group' },
      },
    ])
  try {
    const { items } = await loadLocalLibrary({
      ...DEFAULT_CONFIG,
      radarr_url: 'http://radarr.test',
      radarr_key: 'fixture',
    })
    assert.deepEqual(items[0].seasons[0], {
      groups: ['Best group'],
      size: 123,
      files: [{ size: 123, episodes: [], group: 'Best group' }],
    })
    const result = assessedSeason(
      assessTitle({
        item: items[0],
        chain: [{ season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 1 }] }],
        catalog: new Map([
          [
            42,
            seadexEntry(
              [
                {
                  releaseGroup: 'Best group',
                  tracker: 'Nyaa',
                  quality: '1080p',
                  tags: [],
                  size: 123,
                  file_count: 1,
                  info_hashes: ['a'.repeat(40)],
                  is_best: true,
                },
              ],
              { url: 'https://seadex.moe/42/', notes: '' },
            ),
          ],
        ]),
        libraryKey: 'Radarr:item1',
        arrUrl: null,
      }),
      0,
    )
    assert.equal(result.status, 'best')
    assert.equal(result.local_size, 123)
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
  // Each release numbers the season's one episode as the first of its own season, which the episode map reads as
  // Sonarr's third season counted from its start. The catalog's seasons 1 and 2 never hide them from season 3.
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

  // A release numbering restarting at S01 for a sequel whose Sonarr season is S03, or numbered absolutely, is listed.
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
  // Season 2 lists every release of its entry the map places on its episode, not only the one labelled S02.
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

test('log tails retain the first line and complete lines on a byte boundary', async () => {
  mkdirSync(join(DATA_DIR, 'logs'), { recursive: true })
  await preserveFiles([LOG_FILE], () => {
    writeFileSync(LOG_FILE, 'first\nsecond\nthird\n')
    assert.deepEqual(readLogTail(), ['first', 'second', 'third'])
    assert.deepEqual(readLogTail(13), ['second', 'third'])
    assert.deepEqual(readLogTail(12), ['third'])
    writeFileSync(LOG_FILE, 'rotated\n')
    assert.deepEqual(readLogTail(), ['rotated'])
    writeFileSync(LOG_FILE, '')
    assert.deepEqual(readLogTail(), [])
  })
})

test('persisted collections tolerate non-object JSON roots and invalid array entries', async () => {
  await preserveFiles(
    [CONFIG_FILE, ENCRYPTED_SECRETS_FILE, CACHE_FILE, RESULTS_FILE, USER_RULES_FILE, HISTORY_FILE],
    () => {
      for (const root of ['null', '[]', '7']) {
        for (const file of [CONFIG_FILE, CACHE_FILE, RESULTS_FILE, USER_RULES_FILE, HISTORY_FILE])
          writeFileSync(file, root)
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
    },
  )
})

test('a configuration saved before hiding was removed loads and saves without its hidden titles', async () => {
  await preserveFiles([CONFIG_FILE, ENCRYPTED_SECRETS_FILE, LOG_FILE], () => {
    writeFileSync(
      CONFIG_FILE,
      JSON.stringify({ sonarr_url: 'http://sonarr', hidden: ['42'], unhide_on_new_best: true }),
    )
    rmSync(LOG_FILE, { force: true })
    const logged = recentLog().revision
    const config = loadConfig()
    assert.equal(config.sonarr_url, 'http://sonarr')
    assert.ok(!('hidden' in config) && !('unhide_on_new_best' in config))
    assert.equal(recentLog().revision, logged, 'The removed keys are dropped without a warning')
    saveConfig(config)
    const stored = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    assert.equal(stored.sonarr_url, 'http://sonarr')
    assert.ok(!('hidden' in stored) && !('unhide_on_new_best' in stored))
  })
})

test('saved results are parsed once and read again whenever the results file changes', async () => {
  await preserveFiles([RESULTS_FILE, RELEASE_CHANGES_FILE], async () => {
    writeFileSync(RESULTS_FILE, JSON.stringify({ results: [{ key: 'first' }], last_run: '2026-01-01T00:00:00Z' }))
    const first = committedResults().results
    assert.deepEqual(
      first.map(result => result.key),
      ['first'],
    )
    assert.equal(committedResults().results, first, 'Status polls reuse an unchanged file instead of parsing it again')
    await commitResults([resultItem({ key: 'saved' })], '2026-01-02T00:00:00Z')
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
})

test('qBittorrent connection changes invalidate cached torrents and credentials', async () => {
  resetRuntimeForTests()
  const original = globalThis.fetch
  const logins: string[] = []
  let hash = 'a'.repeat(40)
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/auth/login')) {
      logins.push(String(init?.body))
      return new Response('Ok.', { headers: { 'Set-Cookie': 'SID=fixture' } })
    }
    return Response.json([{ hash }])
  }
  try {
    const config = {
      ...DEFAULT_CONFIG,
      qbittorrent_url: 'http://one.test',
      qbittorrent_user: 'user',
      qbittorrent_pass: 'first',
    }
    assert.equal((await qbGetTorrents(config))[0].hash, hash)
    hash = 'b'.repeat(40)
    assert.equal((await qbGetTorrents({ ...config, qbittorrent_url: 'http://two.test' }))[0].hash, hash)
    hash = 'c'.repeat(40)
    assert.equal(
      (await qbGetTorrents({ ...config, qbittorrent_url: 'http://two.test', qbittorrent_pass: 'second' }))[0].hash,
      hash,
    )
    assert.equal(logins.length, 3)
    assert.equal(new URLSearchParams(logins[2]).get('password'), 'second')
  } finally {
    globalThis.fetch = original
    resetRuntimeForTests()
  }
})

test('invalid qBittorrent lists produce an actionable error without poisoning the cache', async () => {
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
    await assert.rejects(qbGetTorrents(config), /invalid torrent list/)
    list = [{ hash: 'a'.repeat(40) }]
    assert.equal((await qbGetTorrents(config)).length, 1)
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
    assert.equal(cancelScan(), true)
    await scan
    assert.equal(independentSignal?.aborted, false)
    assert.equal(getState().cancelled, true)
    const controller = new AbortController()
    controller.abort()
    // The caller's signal must survive the timeout wrapper too.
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
    cancelScan()
    const start = Date.now()
    await scan
    assert.ok(Date.now() - start < 1000, 'Cancellation should interrupt the 61-second delay')
    assert.equal(getState().cancelled, true)
  } finally {
    globalThis.fetch = original
    resetRuntimeForTests()
  }
})

test('after a restart, a full scan shows the saved results until it publishes its first title', async () => {
  await preserveFiles([RESULTS_FILE], async () => {
    // What the previous process saved, read by a fresh one.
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
      assert.equal(getState().running, true)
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
  }).run(DEFAULT_CONFIG, 'sonarr', { sonarrIds: [2, 3] })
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
  assert.equal(getState().error, null)
  assert.ok(currentResults().last_run)
})

test('notifications delivered before interruption remain marked as delivered', async () => {
  const results = ['one', 'two'].map(key =>
    seasonResult({
      key,
      title: key,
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
  let saved: string[] = []
  await assert.rejects(
    autoNotifyNew({ ...DEFAULT_CONFIG, webhook: 'https://fixture.test' }, results, compareScans([], results), {
      load: () => new Set(),
      save: values => {
        saved = [...values]
      },
      send: async (_webhook, results, onSent) => {
        onSent?.(results[0])
        throw new Error('Interrupted')
      },
    }),
    /Interrupted/,
  )
  assert.deepEqual(saved, ['one'])
})

test('queued scheduled scans survive restart and clear persistence when absorbed by a webhook scan', async () => {
  const file = join(DATA_DIR, 'scan_schedule_state.json')
  await preserveFiles([CONFIG_FILE, file], async () => {
    resetRuntimeForTests()
    resetWebhookScanState()
    writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULT_CONFIG))
    const now = Date.now() / 1000
    refreshAutocheckSchedule(DEFAULT_CONFIG, now)
    setState({ running: true })
    await processAutocheck(DEFAULT_CONFIG, autocheckState.next!, async () => assert.fail('Must wait for active scan'))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pending, true)
    resetRuntimeForTests()
    const timer = startScheduler()
    clearInterval(timer)
    assert.equal(autocheckState.pending, true)
    queueWebhookScan('sonarr', 'SeriesAdd', 1, now)
    await processWebhookScans(DEFAULT_CONFIG, now + 11, async (_config, trigger, scope) => {
      assert.equal(trigger, 'scheduled')
      assert.deepEqual(scope, {})
    })
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pending, false)
    resetRuntimeForTests()
    resetWebhookScanState()
  })
})

test('schedule changes persist across restarts while an idle disabled schedule stays off the disk', async () => {
  const file = join(DATA_DIR, 'scan_schedule_state.json')
  const stored = () => JSON.parse(readFileSync(file, 'utf8'))
  const neverScan = async () => assert.fail('No scan is due')
  const restart = (config: typeof DEFAULT_CONFIG) => {
    writeFileSync(CONFIG_FILE, JSON.stringify(config))
    resetRuntimeForTests()
    clearInterval(startScheduler())
  }
  const disabled = { ...DEFAULT_CONFIG, scan_schedule: { ...DEFAULT_CONFIG.scan_schedule, enabled: false } }
  const enabled = {
    ...DEFAULT_CONFIG,
    scan_schedule: { ...DEFAULT_CONFIG.scan_schedule, enabled: true, mode: 'interval' as const, interval_minutes: 30 },
  }
  const edited = { ...enabled, scan_schedule: { ...enabled.scan_schedule, interval_minutes: 90 } }
  await preserveFiles([CONFIG_FILE, file], async () => {
    rmSync(file, { force: true })
    resetRuntimeForTests()
    resetWebhookScanState()
    const now = Date.now() / 1000

    await processAutocheck(disabled, now, neverScan)
    assert.deepEqual(stored(), { signature: JSON.stringify(disabled.scan_schedule), next: null, pending: false })

    await processAutocheck(enabled, now, neverScan)
    assert.deepEqual(stored(), {
      signature: JSON.stringify(enabled.scan_schedule),
      next: now + 30 * 60,
      pending: false,
    })

    await processAutocheck(edited, now, neverScan)
    assert.deepEqual(stored(), { signature: JSON.stringify(edited.scan_schedule), next: now + 90 * 60, pending: false })
    restart(edited)
    assert.equal(autocheckState.next, now + 90 * 60)

    await processAutocheck(disabled, now, neverScan)
    assert.deepEqual(stored(), { signature: JSON.stringify(disabled.scan_schedule), next: null, pending: false })
    restart(disabled)
    assert.equal(autocheckState.signature, JSON.stringify(disabled.scan_schedule))
    rmSync(file)
    for (let tick = 1; tick <= 20; tick += 1) await processAutocheck(disabled, now + tick * 5, neverScan)
    assert.equal(existsSync(file), false)
    resetRuntimeForTests()
  })
})

test('missing qBittorrent files remain an error at any progress', () => {
  assert.equal(qbPhase('missingFiles', 0), 'error')
  assert.equal(qbPhase('missingFiles', 0.5), 'error')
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

test('AniList chain ignores non-anime sequel relations and does not retry HTTP 404 search responses', async () => {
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

  let attempts = 0
  const notFound = createAniList({
    fetch: async () => {
      attempts += 1
      return new Response(
        JSON.stringify({ errors: [{ message: 'Not Found.', status: 404 }], data: { Page: { media: null } } }),
        {
          status: 404,
        },
      )
    },
  })
  assert.deepEqual(await notFound.search('Missing'), [])
  assert.equal(attempts, 1)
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
  const resolved = await anilist.resolveTitle({ title: 'Dororo (2019)', requiredSeasons: [1] })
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

test('the title assessment aligns continuous multi-season TVDB splits and sequel seasons of several parts by episode count', () => {
  const item = {
    arr: 'Sonarr' as const,
    id: 30,
    title: 'Bleach',
    seasons: {
      1: {
        groups: ['Draknodd'],
        size: 100,
        episode_count: 20,
        episode_numbers: Array.from({ length: 20 }, (_, i) => i + 1),
      },
      2: {
        groups: ['Draknodd'],
        size: 100,
        episode_count: 21,
        episode_numbers: Array.from({ length: 21 }, (_, i) => i + 1),
      },
      3: {
        groups: ['Draknodd'],
        size: 100,
        episode_count: 22,
        episode_numbers: Array.from({ length: 22 }, (_, i) => i + 1),
      },
      4: { groups: [], size: 0, episode_count: 26, episode_numbers: Array.from({ length: 26 }, (_, i) => i + 1) },
    },
  }
  const chain = [
    { season: 1, id: 269, ids: [269], episodeCount: 63, parts: [{ id: 269, episodeCount: 63 }] },
    { season: 2, id: 116674, ids: [116674], episodeCount: 13, parts: [{ id: 116674, episodeCount: 13 }] },
    { season: 3, id: 159322, ids: [159322], episodeCount: 13, parts: [{ id: 159322, episodeCount: 13 }] },
  ]
  const ascFiles = Array.from({ length: 41 }, (_, index) => ({
    name: `[ASC] Bleach - ${String(index + 1).padStart(3, '0')}.mkv`,
    length: 10,
  }))
  const best = new Map<number, SeaDexEntry>([
    [
      269,
      seadexEntry(
        [
          {
            releaseGroup: 'ASC',
            tracker: 'Nyaa',
            quality: '576p',
            tags: [],
            size: 410,
            file_count: 41,
            info_hashes: ['a'.repeat(40)],
            is_best: true,
            source_files: ascFiles,
          },
        ],
        { url: 'https://seadex.moe/269/' },
      ),
    ],
    [
      116674,
      seadexEntry(
        [
          {
            releaseGroup: 'LGH',
            tracker: 'Nyaa',
            quality: '1080p',
            tags: [],
            size: 130,
            file_count: 13,
            info_hashes: ['b'.repeat(40)],
            is_best: true,
          },
        ],
        { url: 'https://seadex.moe/116674/' },
      ),
    ],
    [
      159322,
      seadexEntry(
        [
          {
            releaseGroup: 'LGH',
            tracker: 'Nyaa',
            quality: '1080p',
            tags: [],
            size: 130,
            file_count: 13,
            info_hashes: ['c'.repeat(40)],
            is_best: true,
          },
        ],
        { url: 'https://seadex.moe/159322/' },
      ),
    ],
  ])

  const results = assessTitle({ item, chain, catalog: best, libraryKey: 'Sonarr:item30', arrUrl: null })
  const [s1, s2, s3, s4] = [1, 2, 3, 4].map(season => assessedSeason(results, season))

  assert.equal(s1.anilist_id, 269)
  assert.equal(s1.status, 'upgrade')
  assert.equal(s1.best_size, 200)
  assert.equal(s1.releases[0].selected_files?.length, 20)

  assert.equal(s2.anilist_id, 269)
  assert.equal(s2.status, 'upgrade')
  assert.equal(s2.best_size, 210)
  assert.equal(s2.releases[0].selected_files?.[0], '[ASC] Bleach - 021.mkv')

  // Episodes 42-63 are beyond the 41-episode ASC release on SeaDex, so S03 is matched but uncovered.
  assert.equal(s3.anilist_id, 269)
  assert.equal(s3.match_status, 'matched')
  assert.equal(s3.status, 'uncovered')

  // S04 (26 episodes) merges both 13-episode TYBW sequel entries into Cour 1 and Cour 2.
  assert.deepEqual(seasonAnilistIds(s4), [116674, 159322])
  assert.equal(s4.match_status, 'matched')
  assert.equal(s4.status, 'upgrade')
  assert.deepEqual(
    s4.releases.map(r => r.part),
    ['Cour 1', 'Cour 2'],
  )
})

test('audio channel layouts in filenames are never read as episode numbers', async () => {
  const { episodeFromFilename, episodeRangeLabel } = await import('../shared/releases.js')
  const movie = '[Buggy] Cosmic Princess Kaguya! (2026) v2 (WEBrip 1080p HEVC x265 E-AC3 5.1) [Dual Audio].mkv'
  assert.equal(episodeFromFilename(movie), null)
  assert.equal(episodeRangeLabel([movie]), null)
  assert.equal(episodeFromFilename('[Group] Show - 07 (1080p AAC 2.0).mkv')?.episode, 7)
  assert.equal(episodeFromFilename('[Group] Show - 13.5 [1080p].mkv')?.episode, 13.5)
  assert.equal(episodeFromFilename('Show S01 1080p BluRay FLAC 2.0 x264 - 03.mkv')?.episode, 3)
})

test('a season named in words is never read as the episode number', () => {
  const lulu = '[Lulu] Attack on Titan Season 3 - 14 [BD 1080p HEVC FLAC][Dual-Audio].mkv'
  assert.deepEqual(episodeFromFilename(lulu), { season: null, episode: 14, explicit: false })
  assert.equal(episodeFromFilename('[Group] Show Season 2 - 05v2 [1080p].mkv')?.episode, 5)
  // A season named by its ordinal is followed by the episode number itself.
  assert.equal(episodeFromFilename('[sam] Haikyuu!! Second Season - 01 [BD 1080p FLAC] [0A1B2C3D].mkv')?.episode, 1)
  assert.equal(episodeFromFilename('[Group] Show 2nd Season 25 [1080p].mkv')?.episode, 25)
  assert.equal(episodeFromFilename('[Group] Show Final Season 07 [1080p].mkv')?.episode, 7)
})

test('scene tags with a dot between season and episode, such as "S05.E01", name the episode', () => {
  assert.deepEqual(episodeFromFilename('JoJos.Bizarre.Adventure.S05.E25.1080p.BluRay.REMUX.AVC.FLAC2.1-RUDY.mkv'), {
    season: 5,
    episode: 25,
    explicit: true,
  })
})

test('one special labelled S00Exx does not hide the regular episodes of a batch numbered without labels', () => {
  const batch = Array.from({ length: 23 }, (_, index) => `[G] Show - ${String(index + 1).padStart(2, '0')} [BD].mkv`)
  assert.equal(episodeRangeLabel([...batch, '[G] Show - 17.5 (S00E01) [BD].mkv']), 'Eps 1–23')
  assert.equal(episodeRangeLabel(['[G] Show - (S00E01) [BD].mkv']), 'Ep 1')
})

test('a version suffix such as "01v2" still names the episode', async () => {
  const { episodeFromFilename } = await import('../shared/releases.js')
  assert.equal(episodeFromFilename('[sam] Dr. STONE - New World - 01v2 [BD 1080p FLAC] [C878A21C].mkv')?.episode, 1)
  assert.equal(episodeFromFilename('[Group] Show - Episode 05v3 [1080p].mkv')?.episode, 5)
  assert.equal(episodeFromFilename('[Group] Show - 13.5v2 [1080p].mkv')?.episode, 13.5)
  assert.equal(episodeFromFilename('Show.S01E01v2.1080p.BluRay.mkv')?.episode, 1)
})

test('dot-separated SxxExx tags such as ".1080p" are not read as fractional episodes', () => {
  assert.deepEqual(episodeFromFilename('Fate.Zero.2011.S01E01.1080p.BluRay.Opus2.0.H.265-LYS1TH3A.mkv'), {
    season: 1,
    episode: 1,
    explicit: true,
  })
  assert.equal(episodeFromFilename('Trigun.1998.S01E01.576p.DVD.x265.AC35.1.DUAL-SneedFix.mkv')?.episode, 1)
  assert.deepEqual(
    episodeFromFilename('Yamada-kun.and.the.Seven.Witches.S00E01.480p.DVDRip.Opus2.0.x264-Headpatter.mkv'),
    { season: 0, episode: 1, explicit: true },
  )
  assert.deepEqual(episodeFromFilename('Clannad.After.Story.2008.s02e01.1080p.BluRay.Opus.2.0.x265.v2-UDF.mkv'), {
    season: 2,
    episode: 1,
    explicit: true,
  })
  assert.equal(episodeFromFilename('Hinomaru.Sumo.S01E13.100-yen-coin.Training.1080p.REMUX-FraMeSToR.mkv')?.episode, 13)
  assert.equal(episodeFromFilename('Show.Episode.04.2011.1080p.BluRay.mkv')?.episode, 4)
  assert.equal(episodeFromFilename('NANA - S01E11.5 (1080p VRV Dual Audio WEB-DL -KS-).mkv')?.episode, 11.5)
  assert.equal(episodeFromFilename('Show.S01E11.5v2.1080p.BluRay.mkv')?.episode, 11.5)
  assert.equal(episodeFromFilename('Show.S01E01E02.1080p.BluRay.mkv')?.episode, 1)
  assert.equal(episodeFromFilename('Show.S01E01END.mkv')?.episode, 1)

  const files = Array.from({ length: 25 }, (_, index) => ({
    name: `Fate.Zero.2011.S01E${String(index + 1).padStart(2, '0')}.1080p.BluRay.Opus2.0.H.265-LYS1TH3A.mkv`,
    length: 4_000_000_000 + index,
  }))
  const candidate = {
    releaseGroup: 'LYS1TH3A',
    tracker: 'Nyaa',
    quality: '1080p Blu-ray',
    tags: [],
    dual_audio: true,
    size: files.reduce((sum, file) => sum + file.length, 0),
    file_count: files.length,
    info_hashes: ['b'.repeat(40)],
    is_best: true,
    source_files: files,
    torrent_files: [{ hash: 'b'.repeat(40), files }],
  }
  const part1 = listedScope(candidate, { seasons: { 1: 25 }, cours: [13, 12] })
  const part2 = listedScope(candidate, { seasons: { 1: 25 }, cours: [13, 12], part: 1 })
  assert.equal(part1?.selected_files?.length, 13)
  assert.equal(episodeRangeLabel(part1?.selected_files || []), 'Eps 1–13')
  assert.equal(part2?.selected_files?.length, 12)
  assert.equal(episodeRangeLabel(part2?.selected_files || []), 'Eps 14–25')
})

test('an episode title that starts with a digit is not read as a fractional episode', () => {
  // Real names: Scott Pilgrim's "2 Scott 2 Pilgrim" and Space Brothers' "3-D Ant".
  const scott = (episode: string) =>
    `Scott.Pilgrim.Takes.Off.S01E${episode}.1080p.BluRay.REMUX.AVC.DTS-HD.MA5.1-NAN0.mkv`
  assert.equal(episodeFromFilename(scott('07.2.Scott.2.Pilgrim'))?.episode, 7)
  assert.equal(episodeFromFilename('Space.Brothers.S01EP13.3-D Ant.1080p.Remux.AVC.FLAC2.0.mkv')?.episode, 13)
  assert.equal(
    episodeRangeLabel(
      [
        ...['01.Scott.Pilgrims.Precious.Little.Life', '02.A.League.of.Their.Own', '03.Ramona.Rents.a.Video'],
        ...['04.Whatever', '05.Lights.Camera.Sparks', '06.WHODIDIT', '07.2.Scott.2.Pilgrim'],
        '08.The.World.vs.Scott.Pilgrim',
      ].map(scott),
    ),
    'Eps 1–8',
  )
  // A half episode is still one where the name is written with dots, and any decimal where it stands alone.
  assert.equal(episodeFromFilename('Show.S01E11.5.1080p.BluRay.mkv')?.episode, 11.5)
  assert.equal(episodeFromFilename("Kuroko's Basketball - S01E22.5 - Tip Off (Hi10 1080p BD).mkv")?.episode, 22.5)
  assert.equal(episodeFromFilename('Show - S01E13.1 [1080p].mkv')?.episode, 13.1)
})

test('a whole-season batch with re-released episodes is one release with the same cour on a private tracker', async () => {
  // Dr. STONE: NEW WORLD as SeaDex lists it: sam's 22-episode batch on Nyaa, where the first cour's episodes are
  // "v2" re-releases, beside the same encode on AB split per cour.
  const name = (episode: string) => `[sam] Dr. STONE - New World - ${episode} [BD 1080p FLAC].mkv`
  const size = (episode: number) => 4_000_000_000 + episode
  const episodes = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)
  const batch = [
    ...episodes(1, 11).map(episode => ({ name: name(`${String(episode).padStart(2, '0')}v2`), length: size(episode) })),
    ...episodes(12, 22).map(episode => ({ name: name(String(episode)), length: size(episode) })),
    { name: name('NCOP 01v2'), length: 500 },
  ]
  const cour = (part: number[]) => [
    { name: `Extras/${name('NCOP 01v2')}`, length: 500 },
    ...batch.filter(file => part.includes(file.length - 4_000_000_000)),
  ]
  const torrent = (tracker: string, infoHash: string, files: { name: string; length: number }[]) => ({
    tracker,
    releaseGroup: 'sam',
    infoHash,
    isBest: true,
    dualAudio: true,
    tags: [],
    files,
  })
  const best = await seadexBest({
    loadPage: async () => ({
      totalPages: 1,
      items: [
        {
          alID: 1,
          notes: '',
          expand: { trs: [torrent('Nyaa', 'a'.repeat(40), batch), torrent('AB', '<redacted>', cour(episodes(1, 11)))] },
        },
        {
          alID: 2,
          notes: '',
          expand: {
            trs: [torrent('Nyaa', 'a'.repeat(40), batch), torrent('AB', '<redacted>', cour(episodes(12, 22)))],
          },
        },
      ],
    }),
  })
  // Holding sam for both cours lists the shared batch as each cour's release.
  const local = { groups: ['sam'], size: 1, episode_count: 22, episode_numbers: episodes(1, 22) }
  const result = assessedSeason(
    assessTitle({
      item: { arr: 'Sonarr', id: 1, title: 'Dr. STONE', seasons: { 1: local } },
      chain: [
        {
          season: 1,
          id: 1,
          ids: [1, 2],
          episodeCount: 22,
          parts: [
            { id: 1, episodeCount: 11 },
            { id: 2, episodeCount: 11 },
          ],
        },
      ],
      catalog: best,
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    1,
  )
  const listed = (part: string) => result.releases.filter(release => release.part === part)
  assert.deepEqual(
    listed('Cour 1').map(release => release.tracker),
    ['Nyaa'],
  )
  assert.deepEqual(
    listed('Cour 2').map(release => release.tracker),
    ['Nyaa'],
  )
  assert.deepEqual(
    listed('Cour 1')[0].selected_files,
    batch.slice(0, 11).map(file => file.name),
  )
  assert.deepEqual(
    listed('Cour 2')[0].selected_files,
    batch.slice(11, 22).map(file => file.name),
  )
})

test('a season batch labelled with Sonarr’s numbers gives each part the episodes it labels, whatever specials it files', async () => {
  // Mushoku Tensei Season 2 as SeaDex lists it: Diddy's batch on both parts holds S02E01–S02E24 and the leading episode as
  // `S00E02`, while AniList counts the leading episode among the first part's 13 episodes and gives the second part 12. This
  // Sonarr season holds AniList's 25 episodes, so its first part is Sonarr's episodes 1–13: each file is looked up as
  // the Sonarr episode it labels, and the special it files says nothing about where the parts start.
  const name = (label: string) => `[Diddy] Mushoku Tensei - ${label} [1080p].mkv`
  const batch = [
    { name: name('S00E02 - Guardian Fitz'), length: 3_000_000_000 },
    ...Array.from({ length: 24 }, (_, index) => ({
      name: name(`S02E${String(index + 1).padStart(2, '0')}`),
      length: 4_000_000_000 + index,
    })),
  ]
  const entry = (alID: number) => ({
    alID,
    notes: '',
    expand: {
      trs: [
        {
          tracker: 'Nyaa',
          releaseGroup: 'Diddy',
          infoHash: 'd'.repeat(40),
          isBest: true,
          dualAudio: true,
          tags: [],
          files: batch,
        },
      ],
    },
  })
  const best = await seadexBest({ loadPage: async () => ({ totalPages: 1, items: [entry(146065), entry(166873)] }) })
  const local = {
    groups: ['Diddy'],
    size: 1,
    episode_count: 25,
    episode_numbers: Array.from({ length: 25 }, (_, index) => index + 1),
  }
  const seasonOne = {
    groups: [],
    size: 0,
    episode_count: 23,
    episode_numbers: Array.from({ length: 23 }, (_, index) => index + 1),
  }
  const result = assessedSeason(
    assessTitle({
      item: { arr: 'Sonarr', id: 1, title: 'Mushoku Tensei', seasons: { 1: seasonOne, 2: local } },
      chain: [
        { season: 1, id: 108465, ids: [108465], episodeCount: 23, parts: [{ id: 108465, episodeCount: 23 }] },
        {
          season: 2,
          id: 146065,
          ids: [146065, 166873],
          episodeCount: 25,
          parts: [
            { id: 146065, episodeCount: 13 },
            { id: 166873, episodeCount: 12 },
          ],
        },
      ],
      catalog: best,
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    2,
  )
  const selected = (part: string) => result.releases.find(release => release.part === part)?.selected_files
  assert.deepEqual(
    selected('Cour 1'),
    batch.slice(1, 14).map(file => file.name),
  )
  assert.deepEqual(
    selected('Cour 2'),
    batch.slice(14).map(file => file.name),
  )
})

/**
 * Mushoku Tensei Season 2 in a library whose Sonarr season has `sonarrEpisodes` episodes numbered from 1: AniList
 * counts the leading episode among the first part's 13 and gives the second 12, and Sonarr files it as a special. MTBB's
 * batch numbers it 00 and Diddy's files it as `S00E02`; SeaDex lists the `groups` asked for (both by default) on both
 * parts. The library holds one group on episodes 1–12 and another on the rest. Sonarr's special is TVDB's "Guardian
 * Fitz", `S00E02`, which Sonarr numbers absolute 25, between Season 1's last episode at 24 and Season 2's first at 26;
 * `special` 'unnumbered' gives it no absolute number, and 'none' leaves it out.
 */
/** The groups holding every episode of each part, by its label. */
const holders = (result: ResultItem) => Object.fromEntries((result.parts || []).map(part => [part.label, part.holders]))

async function assessLeadingEpisodeSeason(
  sonarrEpisodes: number,
  {
    special = 'numbered',
    groups = ['MTBB', 'Diddy'],
  }: { special?: 'numbered' | 'unnumbered' | 'none'; groups?: string[] } = {},
) {
  const mtbb = Array.from({ length: 25 }, (_, index) => ({
    name: `[MTBB] Mushoku Tensei S2 - ${String(index).padStart(2, '0')} (BD 1080p).mkv`,
    length: 3_000_000_000 + index,
  }))
  const diddy = [
    { name: '[Diddy] Mushoku Tensei - S00E02 - Guardian Fitz [1080p].mkv', length: 3_100_000_000 },
    ...Array.from({ length: 24 }, (_, index) => ({
      name: `[Diddy] Mushoku Tensei - S02E${String(index + 1).padStart(2, '0')} [1080p].mkv`,
      length: 3_200_000_000 + index,
    })),
  ]
  const torrent = (releaseGroup: string, hash: string, files: { name: string; length: number }[]) => ({
    tracker: 'Nyaa',
    releaseGroup,
    infoHash: hash.repeat(40),
    isBest: true,
    tags: [],
    files,
  })
  const torrents = [torrent('MTBB', 'e', mtbb), torrent('Diddy', 'd', diddy)]
  const entry = (alID: number) => ({
    alID,
    notes: '',
    expand: { trs: torrents.filter(listed => groups.includes(listed.releaseGroup)) },
  })
  const best = await seadexBest({ loadPage: async () => ({ totalPages: 1, items: [entry(146065), entry(166873)] }) })
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)
  const local = {
    groups: ['First', 'Second'],
    size: 1,
    episode_count: sonarrEpisodes,
    episode_numbers: range(1, sonarrEpisodes),
    groups_by_episode: { First: range(1, 12), Second: range(13, sonarrEpisodes) },
  }
  const guardianFitz = { season: 0, episode: 2, title: 'Guardian Fitz', air_date: '2023-07-03' }
  const episodes = [
    ...(special === 'none' ? [] : [special === 'numbered' ? { ...guardianFitz, absolute: 25 } : guardianFitz]),
    ...range(1, sonarrEpisodes).map(episode => ({
      season: 2,
      episode,
      absolute: 25 + episode,
      ...(episode === 1 ? { air_date: '2023-07-10' } : {}),
    })),
  ]
  const result = assessedSeason(
    assessTitle({
      item: { arr: 'Sonarr', id: 1, title: 'Mushoku Tensei', episodes, seasons: { 2: local } },
      chain: [
        {
          season: 2,
          id: 146065,
          ids: [146065, 166873],
          episodeCount: 25,
          parts: [
            { id: 146065, episodeCount: 13 },
            { id: 166873, episodeCount: 12 },
          ],
        },
      ],
      catalog: best,
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    2,
  )
  const selected = (part: string, group: string) =>
    result.releases.find(release => release.part === part && release.releaseGroup === group)?.selected_files
  return { result, selected, mtbb: mtbb.map(file => file.name), diddy: diddy.map(file => file.name) }
}

test('the parts of a season with a leading episode own and take the Sonarr episodes after it', async () => {
  const { result, selected, mtbb, diddy } = await assessLeadingEpisodeSeason(24)
  assert.deepEqual(holders(result), { 'Cour 1': ['First'], 'Cour 2': ['Second'] })
  // The first part takes each batch's file of Guardian Fitz: MTBB's numbered 00 and Diddy's labelled `S00E02`.
  assert.deepEqual(selected('Cour 1', 'MTBB'), mtbb.slice(0, 13))
  assert.deepEqual(selected('Cour 2', 'MTBB'), mtbb.slice(13))
  assert.deepEqual(selected('Cour 1', 'Diddy'), diddy.slice(0, 13))
  assert.deepEqual(selected('Cour 2', 'Diddy'), diddy.slice(13))
})

test('a leading episode is recognised when no listed release numbers a file 0', async () => {
  // Only Diddy's batch is listed, and it files Guardian Fitz as `S00E02` rather than numbering it 0.
  const { result, selected, diddy } = await assessLeadingEpisodeSeason(24, { groups: ['Diddy'] })
  assert.deepEqual(holders(result), { 'Cour 1': ['First'], 'Cour 2': ['Second'] })
  assert.deepEqual(selected('Cour 1', 'Diddy'), diddy.slice(0, 13))
  assert.deepEqual(selected('Cour 2', 'Diddy'), diddy.slice(13))
})

test('a season whose special Sonarr gives no absolute number has no leading episode, and its last part takes the shortfall', async () => {
  for (const special of ['unnumbered', 'none'] as const) {
    const { result, selected, mtbb, diddy } = await assessLeadingEpisodeSeason(24, { special })
    // The first part is Sonarr's episodes 1–13, so the group holding 1–12 no longer holds all of it.
    assert.deepEqual(holders(result), { 'Cour 1': [], 'Cour 2': ['Second'] }, special)
    // The file MTBB numbers 00 is no episode Sonarr has, so no part takes it. Diddy's `S00E02` is a bundled special
    // where Sonarr lists Guardian Fitz, and without an absolute number it goes with the last part.
    assert.deepEqual(selected('Cour 1', 'MTBB'), mtbb.slice(1, 14), special)
    assert.deepEqual(selected('Cour 2', 'MTBB'), mtbb.slice(14), special)
    assert.deepEqual(selected('Cour 1', 'Diddy'), diddy.slice(1, 14), special)
    assert.deepEqual(
      selected('Cour 2', 'Diddy'),
      special === 'none' ? diddy.slice(14) : [...diddy.slice(14), diddy[0]],
      special,
    )
  }
})

test('a season more episodes short of AniList than Sonarr numbers specials before it has no leading episode', async () => {
  // Sonarr lists 23 of the season's 24 regular episodes, so the season is two short of AniList's 25, while only
  // Guardian Fitz sits directly before its first episode. Diddy's `S00E02` is then a bundled special, which goes with
  // the last part, as no part's stretch of Sonarr's absolute numbering holds absolute 25.
  const { selected, mtbb, diddy } = await assessLeadingEpisodeSeason(23)
  assert.deepEqual(selected('Cour 1', 'MTBB'), mtbb.slice(1, 14))
  assert.deepEqual(selected('Cour 2', 'MTBB'), mtbb.slice(14, 24))
  assert.deepEqual(selected('Cour 1', 'Diddy'), diddy.slice(1, 14))
  assert.deepEqual(selected('Cour 2', 'Diddy'), [...diddy.slice(14, 24), diddy[0]])
})

test('a number in the series title is never read as the episode number', () => {
  const episodes: Array<[string, number]> = [
    ['[MTBB] Mob Psycho 100 - 01 (BD 1080p) [56325022].mkv', 1],
    ['[UDF] 91 Days - 04v2 (BDRip 1080p x264 FLACx2) [dual-audio] [B7FF8FD2].mkv', 4],
    ['[Tsundere] 11 Eyes - 09 [BDRip h264 1920x1080 10bit FLAC][107AE259].mkv', 9],
    ['[CyC] Kimi to Boku 2 01 (BD 1080p Hi10 x264 FLAC) [2D56CB9F].mkv', 1],
    ['[Zoombie] Zom 100 - Bucket List of the Dead - 08 [BD 1080p FLAC] [4951B2AC].mkv', 8],
    ['[MTBB] Steins;Gate 0 - 01 (BD 1080p) [57B04CFD].mkv', 1],
    ['[Doki] No. 6 - 01v2 (1920x1080 Hi10P BD FLAC) [D9B39FCC].mkv', 1],
    ['[scoot] Lupin the Third Part 5 - 01 [A4E3E2D4].mkv', 1],
    ['[Pizza] Tetsujin 28 (2004) - 01 [591EB46D].mkv', 1],
    ["[KH] KonoSuba 2 - 10 - God's Blessing on This Wonderful Party!.mkv", 10],
    ['[Group] Show - 05 - The 7 Sins [1080p].mkv', 5],
    ['[Group] Show 05 The 7 Sins [1080p].mkv', 5],
  ]
  for (const [name, episode] of episodes)
    assert.deepEqual(episodeFromFilename(name), { season: null, episode, explicit: false }, name)
  assert.equal(episodeTitle('[MTBB] Mob Psycho 100 - 01 (BD 1080p) [56325022].mkv'), 'Mob Psycho 100')
  assert.equal(episodeTitle('[CyC] Kimi to Boku 2 01 (BD 1080p Hi10 x264 FLAC) [2D56CB9F].mkv'), 'Kimi to Boku 2')
})

test('episode numbers are read from dot-separated, underscored, bracketed and four-digit names', () => {
  const unlabelled: Array<[string, number]> = [
    ['Naruto.001.v4.480p.DVD.Dual-Audio.FLAC2.0.Hi10P.x264-JySzE.mkv', 1],
    ['Dragon.Ball.GT.26.480p.DBox.CC.DVD.Dual-Audio.FLAC2.0.x264-SoM.mkv', 26],
    ['Fullmetal.Alchemist.Brotherhood.26.1080p.BluRay.Dual-Audio.FLAC2.0.Hi10P.x264-JySzE.mkv', 26],
    ['[Coalgirls]_Ao_no_Exorcist_01_(1920x1080_Blu-Ray_FLAC)_[36506820].mkv', 1],
    ['[ParanDark]_D.Gray-man_001v2_(R2DVD_576p_x264_AC3).mkv', 1],
    ['[CBM]_Monster_-_01_-_Herr_Dr._Tenma_[5CBB3C92].mkv', 1],
    ['[Xanth]_Pretear_02_DVDrip_x264_10b_AAC_[AE0CBE87].mkv', 2],
    ['[neko-raws]The Rolling Girls - 01[BD][1080p][Hi10p][FLAC].mkv', 1],
    ['[A&C] One Piece - 0053 [DVDrip] [Multi-Audio-Subs] [v2] [64CCB3CE].mkv', 53],
    ['One Piece - 0517 (BD 1080p) [F-R][1e47ce59].mkv', 517],
    ['[GSK_kun] Sagrada Reset [01] [1080p] [x265] [FLAC] [3A90A390].mkv', 1],
    ['[Urahara][01][BDRIP][1080P][H264_FLAC].mkv', 1],
    ['[HQR] Guin Saga TV -04- (BDRip 1920x1080 HEVC Flac).mkv', 4],
  ]
  for (const [name, episode] of unlabelled)
    assert.deepEqual(episodeFromFilename(name), { season: null, episode, explicit: false }, name)
  const labelled: Array<[string, number | null, number]> = [
    ['[Exiled-Destiny]_Ouran_High_School_Host_Club_Ep10_(FF2D2F40).mkv', null, 10],
    ['Tate no Yuusha no Nariagari - E01 [BD 1080p REMUX].mkv', null, 1],
    ['E14 - A Step Forward.mkv', null, 14],
    ["[OZC]Gundam Reconguista in G E01 'The Mysterious Mobile Suit' [1080p][v2].mkv", null, 1],
    ['Yuri!!! on Ice - 1x12 - Gotta Supercharge It!!! [BD-1080p x264 FLAC] [Smoke].mkv', 1, 12],
    ['[Lulu] Code Geass Lelouch of the Rebellion - 01x01 - The Day a New Demon Was Born.mkv', 1, 1],
    ['Space.Brothers.S01EP01.Little.Brother.Hibito.and.Big.Brother.Mutta.1080p.Remux.AVC.FLAC2.0.mkv', 1, 1],
  ]
  for (const [name, season, episode] of labelled)
    assert.deepEqual(episodeFromFilename(name), { season, episode, explicit: true }, name)
})

test('years, resolutions, codecs and bit depths outside brackets are not episode numbers', () => {
  for (const name of [
    'Fate.stay.night.Heavens.Feel.I.Presage.Flower.2017.1080p.BluRay.Opus5.1.H.265-LYS1TH3A.mkv',
    'Mobile.Suit.Gundam.SEED.Special.Edition.I.The.Empty.Battlefield.2004.1080p.BluRay.FLAC.2.0.x264-Kitsune.mkv',
    '[Arid] Puella Magi Madoka Magica the Movie Part III Rebellion (BDRip 1920x1080 HEVC FLAC) [1041AED1].mkv',
    'Sailor Moon R The Movie [1080p_Hi10P_Blu-Ray_FLAC] [Hark0n] [361490E1].mkv',
    '[Group] Some Movie [BD 1080p HEVC Main 10].mkv',
    'Some.Movie.1080p.BluRay.10-bit.x265.DTS-HD.MA.5.1-GROUP.mkv',
  ])
    assert.equal(episodeFromFilename(name), null, name)
})

test('a title that merely contains "nced" or "ncop" is not taken for a creditless ending or opening', () => {
  // "Sentenced to Be a Hero": every episode was read as an NCED, so the release was taken whole and unlabelled.
  const sentenced = (episode: number) =>
    `Sentenced.to.Be.a.Hero.S01E${String(episode).padStart(2, '0')}.1080p.BluRay.HEVC.Dual-Audio.Opus.2.0-Sylvar.mkv`
  assert.deepEqual(episodeFromFilename(sentenced(1)), { season: 1, episode: 1, explicit: true })
  assert.equal(episodeRangeLabel(Array.from({ length: 12 }, (_, index) => sentenced(index + 1))), 'Eps 1–12')
  assert.equal(episodeFromFilename('[Group] Advanced Syncopation - 05 [1080p].mkv')?.episode, 5)
  // Creditless openings and endings are still set aside, however they are delimited.
  for (const name of [
    '[WAP] Tomo-chan Is a Girl! - NCED (BD Remux 1080p AVC FLAC).mkv',
    '[YURI] White Album [NCOP02](BD 720p x264 10bit FLAC).mkv',
    'Bonus.NCOP.S01E40.mkv',
    '[Group]_Show_NCED_01_(1080p).mkv',
    '[Group] Show - ncop1 [BD].mkv',
  ])
    assert.equal(episodeFromFilename(name), null, name)
})

test('a creditless opening, ending or cut of an episode is never an episode, however it is named', () => {
  // Each named the episode it was cut from, so it was read as that episode beside the episode's own file.
  for (const name of [
    '[YURI] To Aru Majutsu no Index - Creditless ED ep24 [BDRip 1920x1080 x264 10 bit FLAC].mkv',
    '[OZR] Code Geass Lelouch of the Rebellion R2 (Creditless ED 2 ep 25 ver) [BDrip 1920x1080 x264 FLAC].mkv',
    '[Lulu] Heavy Object (Creditless ED) Ep.24 [BD 1080p Hi10 FLAC].mkv',
    'Ginga Eiyuu Densetsu - 01 Creditless Opening [BDRip 1440x1080 x264 FLAC].mkv',
    '[ReDone] To Heart ~Remember My Memories~ Clean ED Episode 13 (DVD) [2FEEB879].mkv',
    "[OZC]Mobile Suit Gundam Wing Blu-ray Box 'Clean OP 1 Ver. A'.mkv",
    'Textless Ep01 Opening.mkv',
    '[npz] Witch Craft Works - NC ED 1 (JP BD REMUX, 1080p) [785D1C13].mkv',
    '[RASETSU]_Gakusen_Toshi_Asterisk_-_S01_EP01_NC-Prologue_(BD_1080p_Hi10_FLACx2)_[F399CA5B].mkv',
    '[sam] Zombie Land Saga Revenge - 12 (NC) [BD 1080p FLAC] [62D4CB35].mkv',
    '[Asakura] Tensei Shitara Slime Datta Ken 2nd Season 48 (NC Ver.) [BDRip 1920x1080 x265 10bit FLAC] [8E217FFC].mkv',
  ])
    assert.equal(episodeFromFilename(name), null, name)
  // A group or a title that merely carries the letters is still read.
  assert.equal(episodeFromFilename('[NC-Raws] Show - 05 (B-Global 1920x1080 HEVC AAC MKV) [0A1B2C3D].mkv')?.episode, 5)
  assert.equal(episodeFromFilename('Clean.Freak.Aoyama-kun.S01E03.1080p.CR.WEB-DL.AAC2.0.x264-eldon.mkv')?.episode, 3)
})

test('a number that follows a word for bonus material is no episode number', () => {
  for (const name of [
    '[WBDP] ED - 4 [BD][1080p-FLAC] [5B7B832B].mkv',
    '[WBDP] S1 - OP - 2 [BD][1080p-FLAC-FLAC][HEVC] [69B4239A].mkv',
    'Ending 2.mkv',
    'Opening 01.mkv',
    'Vol. 1.mkv',
    'CM - 01.mkv',
    'PV - 02.mkv',
    '[npz] Katsute Kami Datta Kemono-Tachi E - Menu 4 (JP BD REMUX, 1080p) [DF7A5E90].mkv',
    '[Raws-Maji] Rifle is Beautiful - BDMenu 04 [BDRip 3840x2160 FFV1 FLAC].mkv',
    '[MTBB] Odd Taxi Audio Dramas - 07 [BEDD64E5].mkv',
    '[tlacatlc6] Ao no Exorcist Vol. 02 Promo 1 (BD 1920x1080 x264 FLAC) [6DC65A3C].mkv',
    '[Raws-Maji] Lapis ReLiGHTs - MV 01 (Ao no Shodou by supernova) [BDRip 1920x1080 HEVC AAC].mkv',
    '[sam] SK8 the Infinity - Episode 01 Preview [BD 1080p FLAC] [9B5E3969].mkv',
    '[ANE] Yosuga no Sora - Ep07 Preview (Sora ver) [BDRip 1080p x264 FLAC] [449DA964].mkv',
    '[Orphan] Shirokuma Cafe Special - EP26 Picture Drama (BD 720p) [B575D62B].mkv',
  ])
    assert.equal(episodeFromFilename(name), null, name)
  // The same words in a series title or an episode title leave the episode as it is.
  const episodes: Array<[string, number]> = [
    ['[Pog42] Takt Op. Destiny - S01E05 (BD 1080p HEVC Opus) [Dual-Audio].mkv', 5],
    ['[KH] Shirobako - 03 - No Recap Episode for Me.mkv', 3],
    ['[Group] Show - 08 - The Opening Act [1080p].mkv', 8],
    ['Show.S01E04.Preview.of.Doom.1080p.BluRay.mkv', 4],
    ['[Group] Interviews with Monster Girls - 02 [BD 1080p].mkv', 2],
  ]
  for (const [name, episode] of episodes) assert.equal(episodeFromFilename(name)?.episode, episode, name)
})

test("a group's own season tag ahead of the number names the season, and stays out of the series title", () => {
  const tagged: Array<[string, number, number]> = [
    ['[Pookie] Golden Kamuy S2 - 12 [BD 1600x900 x264 FLAC] [AAC9397D].mkv', 2, 12],
    ['[MTBB] Mob Psycho 100 S2 - 01 (BD 1080p) [A1B2C3D4].mkv', 2, 1],
    ['[KH] Baka and Test S1 - 07 - Me, Shouko, and Kisaragi Grand Park.mkv', 1, 7],
    ['[WBDP] S2 - 01 - A Walk on the Gourmet Side [BD][1080p-FLAC][HEVC] [432F8336].mkv', 2, 1],
    ['[SubsPlease] Kingdom S4 - 26v2 (1080p) [97431C45].mkv', 4, 26],
  ]
  // The tag is the group's reckoning, so the number stays unlabelled: it may count on from an earlier season.
  for (const [name, season, episode] of tagged)
    assert.deepEqual(episodeFromFilename(name), { season, episode, explicit: false }, name)
  assert.equal(episodeTitle('[Pookie] Golden Kamuy S2 - 12 [BD 1600x900 x264 FLAC] [AAC9397D].mkv'), 'Golden Kamuy')
  assert.equal(episodeTitle('[MTBB] Mob Psycho 100 S2 - 01 (BD 1080p) [A1B2C3D4].mkv'), 'Mob Psycho 100')
  // A special of a tagged season is no episode of it.
  assert.equal(episodeFromFilename('[Okay-Subs] Assassination Classroom S1 - OVA [22DF575B].mkv'), null)
})

test('a file of two episodes names both', () => {
  const doubles: Array<[string, number | null, number, number, boolean]> = [
    [
      '[hchcsen] Mobile Suit Gundam SEED HD Remaster S01E14-E15 [BD Remux Dual Audio 1080p AVC 2xFLAC AC3].mkv',
      1,
      14,
      15,
      true,
    ],
    ['Show.S01E01E02.1080p.BluRay.mkv', 1, 1, 2, true],
    ['Free!.S00E05-E07.1080p.BluRay.Remux.AVC.FLAC2.0.Dual.Audio-RUDY.mkv', 0, 5, 7, true],
    ['[aro] Hourou Musuko - 10+11 [BD 1080p HEVC FLAC].mkv', null, 10, 11, false],
    ['[Kagura] Urusei Yatsura - 045&046 [BDRip 1280x960 x264 Hi10P FLAC].mkv', null, 45, 46, false],
    ['[CBT] Gintama 001-002 [DVDrip 760x576 x264 FLAC].mkv', null, 1, 2, false],
    [
      '[A&C] Dragon Ball Super - 109 - 110 [TV Broadcasting Special Ver.] [BDRip 1080p] [F777FC52].mkv',
      null,
      109,
      110,
      false,
    ],
  ]
  for (const [name, season, episode, last, explicit] of doubles)
    assert.deepEqual(episodeFromFilename(name), { season, episode, explicit, last }, name)
  // A number that merely follows the episode's is part of its title.
  const singles: Array<[string, number]> = [
    ['[Arid] Death Note - 36 - 1.28 [D75E7E4C].mkv', 36],
    ['Mugen no Juunin - 07 - 3 ways [WIP] [F72083A7].mkv', 7],
    ['S01E23-100 Spectacular Dances.mkv', 23],
    ['[Group] Show - 09 - 10 Years Later [1080p].mkv', 9],
    ['Show.S01E01END.mkv', 1],
  ]
  for (const [name, episode] of singles) {
    assert.equal(episodeFromFilename(name)?.episode, episode, name)
    assert.equal(episodeFromFilename(name)?.last, undefined, name)
  }
  assert.equal(
    episodeRangeLabel(['[aro] Hourou Musuko - 09 [BD].mkv', '[aro] Hourou Musuko - 10+11 [BD].mkv']),
    'Eps 9–11',
  )
})
