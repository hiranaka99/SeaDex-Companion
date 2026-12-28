import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test, type TestContext } from 'node:test'
import { DEFAULT_CONFIG } from '../server/config.js'
import { qbittorrentAdapter } from '../server/qbittorrent-adapter.js'
import type { TorrentUnit } from '../server/download-client-types.js'
import { invalidateQbSnapshots, qbGetDownloadStorage, resetQbRuntime } from '../server/qbittorrent.js'

const config = {
  ...DEFAULT_CONFIG,
  qbittorrent_url: 'http://qbit.test',
  qbittorrent_user: 'user',
  qbittorrent_pass: 'password',
}

interface FakeQb {
  requests: string[]
  peak: Map<string, number>
  events: string[]
  freeSpaceStatus: number
  free: Record<string, number>
  busy: Set<string>
  preferences: Record<string, unknown>
  categories: Record<string, unknown>
}

function fakeQb(t: TestContext): FakeQb {
  const fake: FakeQb = {
    requests: [],
    peak: new Map(),
    events: [],
    freeSpaceStatus: 200,
    free: {},
    busy: new Set(),
    preferences: {
      auto_tmm_enabled: true,
      save_path: '/downloads',
      temp_path_enabled: true,
      temp_path: '/incomplete',
    },
    categories: { anime: { savePath: '/media/anime' }, movies: { savePath: '/media/movies' } },
  }
  const inFlight = new Map<string, number>()
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'Set-Cookie': 'SID=one' } })
    const kind = url.pathname.split('/').at(-1)!
    fake.requests.push(url.searchParams.has('path') ? `${kind}?path=${url.searchParams.get('path')}` : kind)
    fake.events.push(`start:${kind}`)
    inFlight.set(kind, (inFlight.get(kind) ?? 0) + 1)
    fake.peak.set(kind, Math.max(fake.peak.get(kind) ?? 0, inFlight.get(kind)!))
    await new Promise(resolve => setTimeout(resolve, 15))
    inFlight.set(kind, inFlight.get(kind)! - 1)
    fake.events.push(`end:${kind}`)
    if (fake.busy.has(kind)) return new Response('busy', { status: 503 })
    if (kind === 'preferences') return Response.json(fake.preferences)
    if (kind === 'categories') return Response.json(fake.categories)
    if (kind === 'getFreeSpaceAtPath') {
      if (fake.freeSpaceStatus !== 200) return new Response('Not Found', { status: fake.freeSpaceStatus })
      const path = url.searchParams.get('path')!
      return new Response(String(fake.free[path] ?? path.length * 1_000))
    }
    if (kind === 'maindata') return Response.json({ server_state: { free_space_on_disk: 42_000 } })
    throw new Error(`unexpected request: ${url}`)
  })
  return fake
}

const kinds = (fake: FakeQb, kind: string) => fake.requests.filter(request => request.startsWith(kind)).length

describe('qBittorrent storage reads', () => {
  beforeEach(() => resetQbRuntime())
  afterEach(() => resetQbRuntime())

  test('asks each unique path for its free space at once and never reads the full state dump', async t => {
    const fake = fakeQb(t)
    const locations = await qbGetDownloadStorage(config, ['anime', 'movies', ''])
    assert.deepEqual(locations, [
      { category: 'anime', path: '/media/anime', free_bytes: 12_000 },
      { category: 'anime', path: '/incomplete', free_bytes: 11_000 },
      { category: 'movies', path: '/media/movies', free_bytes: 13_000 },
      { category: 'movies', path: '/incomplete', free_bytes: 11_000 },
      { category: '', path: '/downloads', free_bytes: 10_000 },
      { category: '', path: '/incomplete', free_bytes: 11_000 },
    ])
    assert.equal(kinds(fake, 'maindata'), 0, 'Per-path free space makes the state dump unnecessary')
    assert.equal(kinds(fake, 'getFreeSpaceAtPath'), 4, 'Each unique path is checked once')
    assert.equal(fake.peak.get('getFreeSpaceAtPath'), 4, 'Unique paths are checked concurrently')
  })

  test('checks the incomplete folder a category sets for itself instead of the usual one', async t => {
    const fake = fakeQb(t)
    fake.categories = {
      own: { savePath: '/media/anime', download_path: '/ssd/own' },
      none: { savePath: '/media/anime', download_path: false },
      usual: { savePath: '/media/anime', download_path: null },
      relative: { savePath: '/media/anime', download_path: 'ssd' },
      switched: { savePath: '/media/anime', download_path: '' },
    }
    const shown = async () => {
      invalidateQbSnapshots()
      const checked: Record<string, unknown[]> = {}
      for (const { category, path, reason } of await qbGetDownloadStorage(config, Object.keys(fake.categories)))
        (checked[category] ||= []).push(path ?? reason)
      return checked
    }
    assert.deepEqual(await shown(), {
      own: ['/media/anime', '/ssd/own'],
      none: ['/media/anime'],
      usual: ['/media/anime', '/incomplete'],
      relative: ['Relative category paths cannot be checked reliably.'],
      switched: ['/media/anime', '/incomplete'],
    })
    fake.preferences.temp_path_enabled = false
    const off = await shown()
    assert.deepEqual([off.usual, off.switched], [['/media/anime'], ['/media/anime', '/incomplete']])
  })

  test('asks for confirmation when folders with the same free space cannot take their downloads together', async t => {
    const GB = 1_000_000_000
    const fake = fakeQb(t)
    fake.preferences.temp_path_enabled = false
    const sized = (category: string, size: number) =>
      ({ category, size_bytes: size * GB, approximate: false }) as TorrentUnit
    const verdicts = async (free: [anime: number, movies: number], needs: [anime: number, movies: number]) => {
      invalidateQbSnapshots()
      fake.free = { '/media/anime': free[0] * GB, '/media/movies': free[1] * GB }
      const units = [sized('anime', needs[0]), sized('movies', needs[1])]
      return (await qbittorrentAdapter(config).diskChecks(units)).map(check => check.sufficient)
    }
    assert.deepEqual(await verdicts([60, 60.1], [40, 40]), [null, null])
    assert.deepEqual(await verdicts([60, 60], [20, 20]), [true, true])
    assert.deepEqual(await verdicts([60, 90], [40, 40]), [true, true], 'Two disks')
    assert.deepEqual(await verdicts([60, 60], [70, 10]), [false, null])
    fake.preferences.temp_path_enabled = true
    fake.free['/incomplete'] = 60 * GB
    invalidateQbSnapshots()
    const alone = await qbittorrentAdapter(config).diskChecks([sized('anime', 40)])
    assert.deepEqual(
      alone.map(check => check.sufficient),
      [true, true],
      'The incomplete folder of a download is not counted beside its save folder',
    )
  })

  test('checks a subcategory without folders of its own against those of its parents', async t => {
    const fake = fakeQb(t)
    fake.categories = {
      anime: { savePath: '/media/anime', download_path: '/ssd/anime' },
      'anime/sonarr': { savePath: '', download_path: null },
      'anime/sonarr/tv': { savePath: '', download_path: false },
    }
    const read = async (category: string) => {
      invalidateQbSnapshots()
      return (await qbGetDownloadStorage(config, [category])).map(location => location.path)
    }
    for (const setting of [true, undefined]) {
      fake.preferences.use_subcategories = setting
      assert.deepEqual(await read('anime/sonarr'), ['/media/anime', '/ssd/anime'])
      assert.deepEqual(await read('anime/sonarr/tv'), ['/media/anime'])
    }
    fake.preferences.use_subcategories = false
    assert.deepEqual(await read('anime/sonarr'), ['/downloads', '/incomplete'], 'Its name alone makes no subcategory')
  })

  test('says why the folders of a category cannot be told', async t => {
    fakeQb(t)
    const [location] = await qbGetDownloadStorage(config, ['unknown'])
    assert.deepEqual(location, {
      category: 'unknown',
      path: null,
      free_bytes: null,
      reason: 'The category download path could not be determined.',
    })
  })

  test('reads preferences and categories concurrently', async t => {
    const fake = fakeQb(t)
    await qbGetDownloadStorage(config, ['anime'])
    assert.ok(
      fake.events.indexOf('start:categories') < fake.events.indexOf('end:preferences'),
      'Categories are requested before preferences have answered',
    )
  })

  test('falls back to the state dump when per-path free space is unsupported, and stops probing for it', async t => {
    for (const status of [404, 405]) {
      resetQbRuntime()
      const fake = fakeQb(t)
      fake.freeSpaceStatus = status
      const now = performance.now()
      let clock = now
      t.mock.method(performance, 'now', () => clock)
      const first = await qbGetDownloadStorage(config, [''])
      assert.deepEqual(
        first.map(location => [location.path, location.free_bytes]),
        [
          ['/downloads', 42_000],
          ['/incomplete', null],
        ],
        'Only the default save path is the disk the state dump reports',
      )
      assert.equal(first[1].reason, 'This qBittorrent client could not report free space for this path.')
      assert.equal(kinds(fake, 'maindata'), 1)
      const probes = kinds(fake, 'getFreeSpaceAtPath')
      assert.equal(probes, 2)

      clock = now + 60_000
      const second = await qbGetDownloadStorage(config, [''])
      assert.deepEqual(second, first)
      assert.equal(kinds(fake, 'getFreeSpaceAtPath'), probes, `An HTTP ${status} is remembered for the connection`)
      assert.equal(kinds(fake, 'maindata'), 2)
      t.mock.restoreAll()
    }
  })

  test('probes per-path free space again after settings are saved, as the client may have been upgraded', async t => {
    const fake = fakeQb(t)
    fake.freeSpaceStatus = 404
    const unsupported = await qbGetDownloadStorage(config, [''])
    assert.equal(unsupported[1].free_bytes, null)
    const probes = kinds(fake, 'getFreeSpaceAtPath')

    fake.freeSpaceStatus = 200
    invalidateQbSnapshots()
    const upgraded = await qbGetDownloadStorage(config, [''])
    assert.ok(kinds(fake, 'getFreeSpaceAtPath') > probes, 'Saving settings forgets that the client lacked the API')
    assert.deepEqual(
      upgraded.map(location => [location.path, location.free_bytes]),
      [
        ['/downloads', 10_000],
        ['/incomplete', 11_000],
      ],
    )
  })

  test('serves a review and its confirmation from one storage read until it expires or settings change', async t => {
    const fake = fakeQb(t)
    const now = performance.now()
    let clock = now
    t.mock.method(performance, 'now', () => clock)
    t.mock.method(Date, 'now', () => 0)
    const [first, concurrent] = await Promise.all([
      qbGetDownloadStorage(config, ['anime']),
      qbGetDownloadStorage(config, ['anime']),
    ])
    assert.deepEqual(concurrent, first)
    const reads = fake.requests.length
    clock = now + 5_000
    assert.deepEqual(await qbGetDownloadStorage(config, ['anime']), first)
    assert.equal(fake.requests.length, reads, 'A confirmation moments after its review reuses the reading')

    await qbGetDownloadStorage(config, ['movies'])
    assert.ok(fake.requests.length > reads, 'Other categories are read separately')

    const beforeSave = fake.requests.length
    invalidateQbSnapshots()
    await qbGetDownloadStorage(config, ['anime'])
    assert.ok(fake.requests.length > beforeSave, 'Saving settings discards the reading')

    const beforeExpiry = fake.requests.length
    clock = now + 60_000
    await qbGetDownloadStorage(config, ['anime'])
    assert.ok(fake.requests.length > beforeExpiry, 'An old reading is read again')

    const otherClient = { ...config, qbittorrent_url: 'http://other-qbit.test' }
    const beforeOther = fake.requests.length
    await qbGetDownloadStorage(otherClient, ['anime'])
    assert.ok(fake.requests.length > beforeOther, 'Each connection keeps its own reading')
  })

  test('does not keep a reading that could not be taken', async t => {
    const fake = fakeQb(t)
    fake.busy.add('preferences')
    const failed = await qbGetDownloadStorage(config, ['anime'])
    assert.equal(failed[0].reason, 'Could not read qBittorrent download paths.')
    fake.busy.clear()
    const recovered = await qbGetDownloadStorage(config, ['anime'])
    assert.equal(recovered[0].free_bytes, 12_000, 'A failed reading is retried at once')

    fake.busy.add('getFreeSpaceAtPath')
    invalidateQbSnapshots()
    const unanswered = await qbGetDownloadStorage(config, ['anime'])
    assert.equal(unanswered[0].free_bytes, null)
    assert.equal(kinds(fake, 'maindata'), 0, 'Only the default save path can fall back to the state dump')
    fake.busy.clear()
    assert.equal((await qbGetDownloadStorage(config, ['anime']))[0].free_bytes, 12_000)
  })
})
