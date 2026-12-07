import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCatalogClient } from '../server/catalog-client.js'
import { privateTrackers, seadexBest } from '../server/catalog.js'
import { labelledEpisodes } from '../server/episode-map.js'
import { filesSourceId } from '../server/source-files.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { buildScanHistoryEntry } from '../server/history.js'
import type { ScanHistoryEntry } from '../shared/contracts.js'
import { fetchWithTimeout, scanRequests, sleep } from '../server/http.js'
import { createScanService } from '../server/scan.js'
import { committedResults, currentResults } from '../server/current-results.js'
import { cancelScan, getState, setState } from '../server/scan-state.js'
import { seedResults } from './support/results.js'
import { seadexEntry } from './support/seadex-entry.js'

const pageData = (totalPages = 1, id = 42) => ({ totalPages, items: [{ alID: id }] })

function fixture(responses: Array<() => Response | Promise<Response>>, random = 0) {
  let calls = 0
  const pauses: number[] = []
  const loadPage = createCatalogClient({
    fetch: async (_url, _init, timeout) => {
      assert.equal(timeout, 60_000)
      return responses[Math.min(calls++, responses.length - 1)]()
    },
    sleep: async milliseconds => {
      pauses.push(milliseconds)
    },
    now: () => Date.parse('2026-11-18T12:00:00Z'),
    random: () => random,
  })
  return { loadPage, pauses, calls: () => calls }
}

test('catalog timeouts and network failures recover with bounded exponential backoff and jitter', async () => {
  const client = fixture(
    [
      () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      },
      () => {
        throw new TypeError('fetch failed')
      },
      () => Response.json(pageData()),
    ],
    0.5,
  )
  assert.deepEqual(await client.loadPage(1), pageData())
  assert.equal(client.calls(), 3)
  assert.deepEqual(client.pauses, [1125, 2125])
})

test('catalog retries only transient HTTP statuses and releases failed response bodies', async () => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    let cancelled = false
    const client = fixture([
      () =>
        new Response(
          new ReadableStream({
            cancel: () => {
              cancelled = true
            },
          }),
          { status },
        ),
      () => {
        assert.equal(cancelled, true)
        return Response.json(pageData())
      },
    ])
    await client.loadPage(1)
    assert.equal(client.calls(), 2, `HTTP ${status}`)
  }
  for (const status of [301, 400, 401, 403, 404, 501]) {
    const client = fixture([() => new Response('', { status })])
    await assert.rejects(client.loadPage(5), new RegExp(`SeaDex catalog page 5, attempt 1/3: HTTP ${status}`))
    assert.equal(client.calls(), 1)
    assert.deepEqual(client.pauses, [])
  }
})

test('catalog honors Retry-After seconds and dates with bounded waits', async () => {
  for (const header of ['5', 'Wed, 18 Nov 2026 12:00:05 GMT']) {
    const client = fixture([
      () => new Response('', { status: 503, headers: { 'Retry-After': header } }),
      () => Response.json(pageData()),
    ])
    await client.loadPage(1)
    assert.deepEqual(client.pauses, [5000])
  }
  for (const header of ['invalid', '-1', 'Wed, 18 Nov 2026 11:59:00 GMT']) {
    const client = fixture([
      () => new Response('', { status: 429, headers: { 'Retry-After': header } }),
      () => Response.json(pageData()),
    ])
    await client.loadPage(1)
    assert.deepEqual(client.pauses, [1000])
  }
  const client = fixture([() => new Response('', { status: 429, headers: { 'Retry-After': '120' } })])
  await assert.rejects(
    client.loadPage(1),
    /page 1, attempt 1\/3: HTTP 429; Retry-After exceeds the 60s retry wait limit/,
  )
  assert.equal(client.calls(), 1, 'Do not retry sooner than the server permits')
  assert.deepEqual(client.pauses, [])
})

test('catalog exhausts exactly three attempts and reports page and timeout details', async () => {
  const failure = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  const client = fixture([
    () => {
      throw failure
    },
  ])
  await assert.rejects(client.loadPage(5), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /SeaDex catalog page 5, attempt 3\/3: request timed out after 60s/)
    assert.equal(error.cause, failure)
    return true
  })
  assert.equal(client.calls(), 3)
  assert.deepEqual(client.pauses, [1000, 2000], 'No extra sleep after the final failure')
})

test('catalog retries a connection failure during body reading but fails malformed JSON immediately', async () => {
  const client = fixture([
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError('terminated'))
          },
        }),
      ),
    () => Response.json(pageData()),
  ])
  assert.deepEqual(await client.loadPage(1), pageData())
  assert.equal(client.calls(), 2)
  const abortedBody = fixture([
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new DOMException('The operation was aborted', 'AbortError'))
          },
        }),
      ),
    () => Response.json(pageData()),
  ])
  assert.deepEqual(await abortedBody.loadPage(1), pageData())
  assert.equal(abortedBody.calls(), 2, 'A body timeout is not user cancellation')
  const invalid = fixture([() => new Response('invalid JSON')])
  await assert.rejects(invalid.loadPage(2), /SeaDex catalog page 2, attempt 1\/3/)
  assert.equal(invalid.calls(), 1)
})

test('catalog pagination retries the failed page without reloading earlier pages', async () => {
  const pages: number[] = []
  const loadPage = createCatalogClient({
    fetch: async url => {
      const page = Number(new URL(url).searchParams.get('page'))
      pages.push(page)
      if (pages.length === 2) return new Response('', { status: 502 })
      return Response.json(pageData(2, page))
    },
    sleep: async () => {},
    random: () => 0,
  })
  const best = await seadexBest({ loadPage })
  assert.deepEqual(pages, [1, 2, 2])
  assert.deepEqual([...best.keys()], [1, 2])
})

test('catalog loads the first page, then the others at most four at a time without counting the total again', async () => {
  const requested: string[] = []
  let inFlight = 0,
    mostInFlight = 0
  const waiting: Array<() => void> = []
  const loadPage = createCatalogClient({
    fetch: async url => {
      const params = new URL(url).searchParams
      const page = Number(params.get('page'))
      requested.push(`${page}${params.get('skipTotal') === '1' ? ' skipTotal' : ''}`)
      inFlight++
      mostInFlight = Math.max(mostInFlight, inFlight)
      // Pages answer once every lane is busy, the latest first; a page waits at most 50ms for the others.
      await new Promise<void>(resolve => {
        waiting.push(resolve)
        setTimeout(resolve, 50)
        if (page === 1 || waiting.length === 4 || page === 7) while (waiting.length) waiting.pop()!()
      })
      inFlight--
      // PocketBase answers -1 for the total when asked to skip counting it.
      const totalPages = params.get('skipTotal') === '1' ? -1 : 7
      // Entry 30 is listed on pages 2 and 6 alike; the first listing's notes stand.
      const items = [
        {
          alID: page * 10,
          notes: `page ${page}`,
          expand: { trs: [{ releaseGroup: 'Group', infoHash: String(page).repeat(40) }] },
        },
        ...(page === 2 || page === 6
          ? [
              {
                alID: 30,
                notes: `30 on page ${page}`,
                expand: { trs: [{ releaseGroup: 'Group', infoHash: String(page).repeat(40) }] },
              },
            ]
          : []),
      ]
      return Response.json({ totalPages, items })
    },
    sleep: async () => {},
  })
  const best = await seadexBest({ loadPage })
  assert.equal(requested[0], '1', 'The first page gives the total, so it is counted')
  assert.deepEqual(
    requested.slice(1).sort(),
    [2, 3, 4, 5, 6, 7].map(page => `${page} skipTotal`),
  )
  assert.equal(mostInFlight, 4)
  assert.deepEqual(
    [...best].map(([id, entry]) => [id, entry.notes, entry.releases.map(release => release.info_hashes[0][0])]),
    [
      [10, 'page 1', ['1']],
      [20, 'page 2', ['2']],
      [30, '30 on page 2', ['2', '3', '6']],
      [40, 'page 4', ['4']],
      [50, 'page 5', ['5']],
      [60, 'page 6', ['6']],
      [70, 'page 7', ['7']],
    ],
    'Entries and their releases read in page order, as if loaded one page after another',
  )
})

test('catalog cancellation interrupts an in-flight request without retrying', async () => {
  const original = globalThis.fetch
  const controller = new AbortController()
  let started!: () => void,
    calls = 0
  const ready = new Promise<void>(resolve => {
    started = resolve
  })
  globalThis.fetch = async (_url, init) => {
    calls++
    const signal = init!.signal!
    started()
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }
  try {
    const loadPage = createCatalogClient({
      fetch: fetchWithTimeout,
      sleep: async () => assert.fail('Cancellation must not retry'),
    })
    const pending = scanRequests.run(controller.signal, () => loadPage(1))
    await ready
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    assert.equal(calls, 1)
    await assert.rejects(
      scanRequests.run(controller.signal, () => loadPage(1)),
      { name: 'AbortError' },
    )
    assert.equal(calls, 1, 'An already-cancelled scan never starts a request')
  } finally {
    globalThis.fetch = original
  }
})

/** A library that loads until the scan stops it, and whether it was stopped. */
function libraryUntilStopped() {
  const library = {
    stopped: false,
    load: () =>
      new Promise<never>((_resolve, reject) => {
        const signal = scanRequests.getStore()!
        signal.addEventListener('abort', () => {
          library.stopped = true
          reject(signal.reason)
        })
      }),
  }
  return library
}

test('scan cancellation interrupts catalog backoff and the library loading alongside, and preserves previous results', async () => {
  const before = getState()
  const library = libraryUntilStopped()
  let waiting!: () => void,
    calls = 0
  const ready = new Promise<void>(resolve => {
    waiting = resolve
  })
  let history: ScanHistoryEntry | undefined
  const loadPage = createCatalogClient({
    fetch: async () => {
      calls++
      return new Response('', { status: 429, headers: { 'Retry-After': '60' } })
    },
    sleep: async milliseconds => {
      waiting()
      await sleep(milliseconds)
    },
  })
  const service = createScanService({
    seadexBest: () => seadexBest({ loadPage }),
    localItems: library.load,
    recordReleaseChanges: () => {},
    recordScanHistory: (comparison, runAt, _file, trigger, metadata) =>
      (history = buildScanHistoryEntry(comparison, runAt, trigger, metadata)),
  })
  try {
    seedResults([{ key: 'existing', title: 'Existing results' }], 'previous successful scan')
    const previous = committedResults()
    const pending = service.run(DEFAULT_CONFIG)
    await ready
    assert.equal(cancelScan(), true)
    await pending
    assert.equal(calls, 1)
    assert.equal(library.stopped, true, 'The library stops loading too')
    assert.deepEqual(committedResults(), previous, 'Nothing is committed')
    assert.deepEqual(currentResults(), previous)
    assert.equal(getState().cancelled, true)
    assert.equal(history?.outcome, 'cancelled')
    assert.deepEqual(history?.changes, [], 'A cancelled scan compares the previous results with themselves')
  } finally {
    setState(before)
    seedResults([])
  }
})

test('exhausted catalog retries stop the library loading alongside, preserve previous scan results and record useful failure details', async () => {
  const before = getState()
  const library = libraryUntilStopped()
  const client = fixture([
    () => {
      throw new TypeError('fetch failed')
    },
  ])
  let history: ScanHistoryEntry | undefined
  const service = createScanService({
    seadexBest: () => seadexBest({ loadPage: client.loadPage }),
    localItems: library.load,
    recordReleaseChanges: () => {},
    recordScanHistory: (comparison, runAt, _file, trigger, metadata) =>
      (history = buildScanHistoryEntry(comparison, runAt, trigger, metadata)),
  })
  try {
    seedResults([{ key: 'existing', title: 'Existing results' }], 'previous successful scan')
    const previous = committedResults()
    await service.run(DEFAULT_CONFIG, 'scheduled')
    assert.equal(client.calls(), 3)
    assert.equal(library.stopped, true, 'The library stops loading once the catalog fails')
    assert.deepEqual(committedResults(), previous, 'Nothing is committed')
    assert.deepEqual(currentResults(), previous)
    assert.equal(getState().running, false)
    assert.equal(getState().cancelled, false)
    assert.match(getState().error!, /SeaDex catalog page 1, attempt 3\/3: fetch failed/)
    assert.equal(history?.outcome, 'failed')
    assert.equal(history?.error, getState().error)
    assert.deepEqual(history?.changes, [])
  } finally {
    setState(before)
    seedResults([])
  }
})

test('catalog releases link to their tracker page, resolving AnimeBytes paths against its site', async () => {
  const torrent = (tracker: string, url: string, infoHash: string) => ({
    tracker,
    url,
    infoHash,
    releaseGroup: tracker,
    isBest: true,
    files: [{ name: `[${tracker}] Show - 01.mkv`, length: 1 }],
  })
  const best = await seadexBest({
    loadPage: async () => ({
      totalPages: 1,
      items: [
        {
          alID: 7,
          expand: {
            trs: [
              torrent('AB', '/torrents.php?id=3140&torrentid=951508', '<redacted>'),
              torrent('Nyaa', 'https://nyaa.si/view/1188887', 'a'.repeat(40)),
              torrent('Other', 'javascript:alert(1)', 'b'.repeat(40)),
            ],
          },
        },
      ],
    }),
  })
  const links = Object.fromEntries(best.get(7)!.releases.map(candidate => [candidate.tracker, candidate.tracker_url]))
  assert.deepEqual(links, {
    AB: 'https://animebytes.tv/torrents.php?id=3140&torrentid=951508',
    Nyaa: 'https://nyaa.si/view/1188887',
    Other: undefined,
  })
})

/** One torrent as SeaDex's API lists it, with every file it holds. */
const listedTorrent = (
  infoHash: string,
  names: string[],
  extra: { releaseGroup?: string; tracker?: string; url?: string; isBest?: boolean } = {},
) => ({
  releaseGroup: 'Group',
  tracker: 'Nyaa',
  isBest: true,
  ...extra,
  infoHash,
  files: names.map(name => ({ name, length: 100 })),
})

/** The catalog as read from one page of SeaDex entries, each an AniList ID with its torrents. */
const readCatalog = async (entries: Record<number, ReturnType<typeof listedTorrent>[]>) =>
  seadexBest({
    loadPage: async () => ({
      totalPages: 1,
      items: Object.entries(entries).map(([alID, trs]) => ({ alID: Number(alID), expand: { trs } })),
    }),
  })

test('the catalog gives each SeaDex entry one release per torrent, with every file and the whole size', async () => {
  const batch = ['Show S01E01.mkv', 'Show S01E02.mkv', 'Show S02E01.mkv', 'Show S02E02.mkv', 'Show S00E01.mkv']
  const catalog = await readCatalog({
    1: [
      listedTorrent('a'.repeat(40), batch, { releaseGroup: 'Batchers' }),
      listedTorrent('b'.repeat(40), ['Show - 01.mkv', 'Show - 02.mkv', 'Show - 03.mkv'], { releaseGroup: 'Plain' }),
    ],
    2: [],
  })
  const releases = catalog.get(1)!.releases
  assert.deepEqual(
    releases.map(release => [release.releaseGroup, release.size, release.file_count, release.source_files?.length]),
    [
      ['Batchers', 500, 5, 5],
      ['Plain', 300, 3, 3],
    ],
  )
  assert.deepEqual(
    releases[0].source_files?.map(file => file.name),
    batch,
  )
  assert.equal(
    releases[0].torrent_files?.[0].files,
    releases[0].source_files,
    "The torrent's files are listed once and shared, not copied",
  )
  assert.deepEqual(catalog.get(2)!.releases, [], 'An entry SeaDex lists without torrents has no releases')
})

test('complementary uploads become one release of the entry, even across seasons, and overlapping ones stay apart', async () => {
  const catalog = await readCatalog({
    1: [
      listedTorrent('a'.repeat(40), ['Show S01E01.mkv', 'Show S01E02.mkv']),
      listedTorrent('b'.repeat(40), ['Show S02E01.mkv', 'Show S02E02.mkv']),
      listedTorrent('c'.repeat(40), ['Show S02E01 v2.mkv', 'Show S02E02 v2.mkv']),
      listedTorrent('d'.repeat(40), ['Show - 01.mkv'], { releaseGroup: 'Weekly' }),
      listedTorrent('e'.repeat(40), ['Show - 02.mkv'], { releaseGroup: 'Weekly' }),
      listedTorrent('f'.repeat(40), ['Show.mkv'], { releaseGroup: 'Unread' }),
      listedTorrent('0'.repeat(40), ['Show remux.mkv'], { releaseGroup: 'Unread' }),
    ],
  })
  const releases = catalog
    .get(1)!
    .releases.map(release => [
      release.info_hashes.map(hash => hash[0]).join(''),
      release.size,
      release.file_count,
      release.source_files?.length,
    ])
  assert.deepEqual(
    releases.sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
    [
      ['0', 100, 1, 1],
      ['ab', 400, 4, 4],
      ['c', 200, 2, 2],
      ['de', 200, 2, 2],
      ['f', 100, 1, 1],
    ],
  )
})

test('a labelled and an unlabelled upload of the same episode numbers stay apart, as either may be the other re-released', async () => {
  const catalog = await readCatalog({
    1: [
      listedTorrent('a'.repeat(40), ['Show - 01.mkv', 'Show - 02.mkv']),
      listedTorrent('b'.repeat(40), ['Show S02E01.mkv', 'Show S02E02.mkv']),
      listedTorrent('c'.repeat(40), ['Show S01E03.mkv'], { releaseGroup: 'Weekly' }),
      listedTorrent('d'.repeat(40), ['Show - 04.mkv'], { releaseGroup: 'Weekly' }),
    ],
  })
  assert.deepEqual(
    catalog
      .get(1)!
      .releases.map(release =>
        release.info_hashes
          .map(hash => hash[0])
          .sort()
          .join(''),
      )
      .sort(),
    ['a', 'b', 'cd'],
  )
})

test('a private-tracker release is identified by every file of its torrent', async () => {
  const batch = ['Show/Show S01E01.mkv', 'Show/Show S01E02.mkv', 'Show/Show S02E01.mkv']
  const catalog = await readCatalog({
    1: [
      listedTorrent('<redacted>', batch, { tracker: 'AB', url: '/torrents.php?id=1&torrentid=2' }),
      listedTorrent('a'.repeat(40), ['Show - 01.mkv'], { releaseGroup: 'Public' }),
    ],
  })
  const [hidden, visible] = catalog.get(1)!.releases
  assert.deepEqual(hidden.private_sources, [
    {
      // The same files in another folder and order: the source does not depend on how the torrent is laid out.
      id: filesSourceId(
        ['Show S02E01.mkv', 'Show S01E02.mkv', 'Other/Show S01E01.mkv'].map(name => ({ name, length: 100 })),
      ),
      page: 'https://animebytes.tv/torrents.php?id=1&torrentid=2',
      files: batch.map(name => ({ name, length: 100 })),
    },
  ])
  assert.equal(visible.private_sources, undefined, 'A torrent with its info hash is no private source')
})

/**
 * The catalog of `readCatalog`, with every reading of an upload's file names recorded by the first letter of its info
 * hash, and the episodes read as file names give them.
 */
async function readCatalogCounting(entries: Record<number, ReturnType<typeof listedTorrent>[]>) {
  const read: string[] = []
  const catalog = await seadexBest({
    loadPage: async () => ({
      totalPages: 1,
      items: Object.entries(entries).map(([alID, trs]) => ({ alID: Number(alID), expand: { trs } })),
    }),
    labelledEpisodes: release => {
      read.push(release.source_files?.[0]?.name.at(-5) ?? '?')
      return labelledEpisodes(release)
    },
  })
  return { catalog, read }
}

test('an entry merges its complementary uploads when a title first reads it, reading file names only where uploads may complement', async () => {
  const { catalog, read } = await readCatalogCounting({
    1: [
      listedTorrent('a'.repeat(40), ['Show S01E01 a.mkv']),
      listedTorrent('b'.repeat(40), ['Show S01E02 b.mkv']),
      listedTorrent('c'.repeat(40), ['Show S01E01 c.mkv'], { releaseGroup: 'Alone' }),
      listedTorrent('d'.repeat(40), ['Show S01E01 d.mkv'], { tracker: 'Other' }),
    ],
    2: [listedTorrent('e'.repeat(40), ['Show S01E01 e.mkv']), listedTorrent('f'.repeat(40), ['Show S01E02 f.mkv'])],
  })
  assert.deepEqual(read, [], 'Loading the catalog reads no file names')
  const releases = catalog.get(1)!.releases
  assert.deepEqual(
    releases.map(release => release.info_hashes.map(hash => hash[0]).join('')),
    ['ab', 'c', 'd'],
  )
  assert.deepEqual(read, ['a', 'b'], 'Only the uploads of one group on one tracker are read')
  assert.equal(catalog.get(1)!.releases, releases, 'The entry is merged once')
  assert.deepEqual(read, ['a', 'b'], 'Entry 2, which no title read, is never merged')
})

test("the catalog's private trackers are those its merged releases name, read without merging where uploads tell", async () => {
  const { catalog, read } = await readCatalogCounting({
    // Two private uploads of AB merge into one private release.
    1: [
      listedTorrent('<redacted>', ['Show S01E01 a.mkv'], { tracker: 'AB' }),
      listedTorrent('<redacted>', ['Show S01E02 b.mkv'], { tracker: 'AB' }),
      listedTorrent('c'.repeat(40), ['Show S01E01 c.mkv'], { tracker: 'Nyaa' }),
    ],
    // A private upload complementing a public one makes one public release; overlapping ones stay apart.
    2: [
      listedTorrent('<redacted>', ['Show S01E01 d.mkv'], { tracker: 'Mixed' }),
      listedTorrent('e'.repeat(40), ['Show S01E02 e.mkv'], { tracker: 'Mixed' }),
      listedTorrent('<redacted>', ['Show S01E01 f.mkv'], { tracker: 'Apart' }),
      listedTorrent('0'.repeat(40), ['Show S01E01 g.mkv'], { tracker: 'Apart' }),
    ],
  })
  assert.deepEqual(privateTrackers(catalog.get(1)!), ['ab'])
  assert.deepEqual(read, [], 'Uploads that are all private or all public need no file names read')
  assert.deepEqual(privateTrackers(catalog.get(2)!), ['apart'])
  assert.deepEqual(privateTrackers(seadexEntry(catalog.get(2)!.releases)), ['apart'])
})
