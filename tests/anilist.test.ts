import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  ANILIST_CACHE_TTL,
  createAniList,
  pickAniListSearchResult,
  type AniListTitleRequest,
} from '../server/anilist.js'
import { scanRequests } from '../server/http.js'
import { searchTitles } from '../server/search-titles.js'
import type { JsonObject } from '../server/types.js'
import { testAniListRuntime } from './support/anilist.js'
import { seasonResult } from './support/results.js'

function media(id: number, sequels: number[] = [], extra: JsonObject = {}): JsonObject {
  return {
    id,
    type: 'ANIME',
    format: 'TV',
    episodes: 12,
    title: { english: `Anime ${id}`, romaji: `Romaji ${id}` },
    relations: { edges: sequels.map(next => ({ relationType: 'SEQUEL', node: { id: next, type: 'ANIME' } })) },
    ...extra,
  }
}

/** A title whose one season is matched by hand to these AniList entries: warming it loads their metadata. */
function manualMatch(ids: number[]): AniListTitleRequest[] {
  return [{ title: 'Manual', manualSeasons: new Map([[1, ids]]) }]
}

function parseGraphQL(init?: RequestInit): { query: string; variables: JsonObject } {
  return JSON.parse(String(init?.body || '{}')) as { query: string; variables: JsonObject }
}

function clockFixture(start = 10_000) {
  let clock = start
  const pauses: number[] = []
  return {
    now: () => clock,
    advance: (ms: number) => {
      clock += ms
    },
    pauses,
    sleep: async (delay: number) => {
      pauses.push(delay)
      clock += delay
    },
  }
}

test('HTTP and GraphQL not-found responses are empty search results without retries, while batch errors retry and never poison the cache', async () => {
  let searchCalls = 0
  const search404 = createAniList({
    now: () => 10_000,
    sleep: async () => {},
    fetch: async () => {
      searchCalls++
      return new Response('', { status: 404 })
    },
  })
  assert.deepEqual(await search404.search('Missing'), [])
  assert.equal(searchCalls, 1)

  let gql404Calls = 0
  const gql404 = createAniList({
    now: () => 10_000,
    sleep: async () => {},
    fetch: async () => {
      gql404Calls++
      return Response.json({ errors: [{ message: 'Not Found.', status: 404 }], data: { Page: { media: null } } })
    },
  })
  assert.deepEqual(await gql404.search('Missing'), [])
  assert.equal(gql404Calls, 1)

  // Missing manual IDs resolve to unmatched season entries without failing, while real errors fail after 6 attempts.
  let batchCalls = 0
  const missingRuntime = createAniList({
    now: () => 10_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      batchCalls++
      const { variables } = parseGraphQL(init)
      return Response.json({
        data: { Page: { media: (variables.ids as number[]).filter(id => id !== 404).map(id => media(id)) } },
      })
    },
  })
  const resolved = await missingRuntime.resolveTitle({
    title: 'Manual',
    manualSeasons: new Map([
      [1, [1]],
      [2, [404]],
    ]),
  })
  assert.equal(resolved.matches.get(1)?.entry?.id, 1)
  assert.equal(resolved.matches.get(2)?.entry, null)
  assert.equal(batchCalls, 2)
  // Negative cache prevents re-querying omitted ID 404 for 24h.
  await missingRuntime.warm(manualMatch([404]))
  assert.equal(batchCalls, 2)

  for (const response of [
    new Response('Unavailable', { status: 503 }),
    Response.json({ errors: [{ status: 404, message: 'Not Found.' }, { message: 'Service unavailable' }] }),
    Response.json({ data: {} }),
    new Response('', { status: 404 }),
    Response.json({ data: null, errors: [{ status: 404, message: 'Not Found.' }] }),
  ]) {
    let attempts = 0
    const failing = createAniList({
      now: () => 10_000,
      sleep: async () => {},
      fetch: async () => {
        attempts++
        return response.clone()
      },
    })
    await assert.rejects(failing.warm(manualMatch([2])), /batch request failed after 6 attempts/)
    assert.equal(attempts, 6)
  }
})

test('burst throttling and Retry-After backoff are respected and concurrent searches and scans share 2.1s pacing', async () => {
  const burstClock = clockFixture()
  let burstCalls = 0
  const burst = createAniList({
    now: burstClock.now,
    sleep: burstClock.sleep,
    fetch: async () => {
      burstCalls++
      if (burstCalls < 3) return new Response('', { status: 429 })
      return Response.json({ data: { Page: { media: [media(1)] } } })
    },
  })
  assert.equal((await burst.search('Anime'))[0]?.id, 1)
  assert.deepEqual(burstClock.pauses, [3000, 6000])
  assert.equal(burstCalls, 3)

  const sharedClock = clockFixture()
  const starts: number[] = []
  let sharedCalls = 0
  const shared = createAniList({
    now: sharedClock.now,
    sleep: sharedClock.sleep,
    fetch: async (_url, init) => {
      starts.push(sharedClock.now())
      sharedCalls++
      if (sharedCalls === 2) return new Response('', { status: 429, headers: { 'Retry-After': '5' } })
      const { variables } = parseGraphQL(init)
      return Response.json({
        data: { Page: { media: Array.isArray(variables.ids) ? [media(1)] : [media(1)] } },
      })
    },
  })
  const results = await Promise.all([shared.search('Show'), shared.warm(manualMatch([1])), shared.search('Other')])
  assert.equal(results.length, 3)
  assert.deepEqual(starts, [10_000, 12_100, 18_100, 20_200])
  assert.deepEqual(sharedClock.pauses, [2100, 6000, 2100])
})

test('queued scan cancellation is immediate, cannot reorder the queue, and stops multi-batch warming before cache commit', async () => {
  let release!: () => void
  let started!: () => void
  const blocked = new Promise<void>(resolve => {
    release = resolve
  })
  const ready = new Promise<void>(resolve => {
    started = resolve
  })
  let calls = 0
  const clock = clockFixture()
  const runtime = createAniList({
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      calls++
      if (calls === 1) {
        started()
        await blocked
      }
      const { variables } = parseGraphQL(init)
      return Response.json({
        data: {
          Page: { media: Array.isArray(variables.ids) ? variables.ids.map((id: number) => media(id)) : [media(calls)] },
        },
      })
    },
  })

  const first = runtime.search('First')
  await ready
  const controller = new AbortController()
  const queued = scanRequests.run(controller.signal, () => runtime.search('Cancelled'))
  controller.abort()
  await assert.rejects(queued, { name: 'AbortError' })
  const third = runtime.search('Third')
  await Promise.resolve()
  assert.equal(calls, 1)
  release()
  await Promise.all([first, third])
  assert.equal(calls, 2, 'The cancelled queued request never reaches AniList')

  // Multi-batch warm cancellation stops before committing fetched entries or starting the next batch.
  const batchController = new AbortController()
  let batchCalls = 0
  const batchRuntime = createAniList({
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      batchCalls++
      batchController.abort()
      const { variables } = parseGraphQL(init)
      return Response.json({
        data: { Page: { media: (variables.ids as number[]).map(id => media(id)) } },
      })
    },
  })
  const ids = Array.from({ length: 60 }, (_, index) => index + 1)
  await assert.rejects(
    scanRequests.run(batchController.signal, () => batchRuntime.warm(manualMatch(ids))),
    { name: 'AbortError' },
  )
  assert.equal(batchCalls, 1)
  assert.equal(batchRuntime.cacheInfo().entries, 0)
  assert.deepEqual(batchRuntime.cachedTitles([1]), [])
})

test('metadata batches deduplicate, chunk into 50s, preserve manual order, and share cached metadata across chains and seasons', async () => {
  const batches: number[][] = []
  const nodes = new Map<number, JsonObject>([
    [1, media(1, [3, 2])],
    [2, media(2, [4])],
    [3, media(3, [4])],
    [4, media(4)],
  ])
  const runtime = createAniList({
    now: () => 1_000_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { query, variables } = parseGraphQL(init)
      assert.match(query, /Page\(page:1,perPage:50\)/)
      assert.match(query, /media\(id_in:\$ids,type:ANIME\)/)
      batches.push(variables.ids as number[])
      return Response.json({
        data: {
          Page: {
            media: [...(variables.ids as number[])].reverse().map(id => nodes.get(id) ?? media(id)),
          },
        },
      })
    },
  })

  const ids = Array.from({ length: 60 }, (_, index) => index + 1)
  await runtime.warm(manualMatch([...ids, ...ids, 0, -1, NaN]))
  assert.deepEqual(
    batches.map(batch => batch.length),
    [50, 10],
  )
  const manual = await runtime.resolveTitle({
    title: 'Manual',
    manualSeasons: new Map([[1, [3, 1, 2]]]),
  })
  assert.deepEqual(manual.matches.get(1)?.entry?.ids, [3, 1, 2])
  assert.deepEqual(
    manual.matches.get(1)?.entry?.parts.map(part => part.title),
    ['Anime 3', 'Anime 1', 'Anime 2'],
  )
  assert.equal(batches.length, 2, 'Manual matches reuse warmed metadata')

  // Separate runtime verifies overlapping chain traversal order and sharing between chains and manual overrides.
  const chainBatches: number[][] = []
  const chained = createAniList({
    now: () => 1_000_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { variables } = parseGraphQL(init)
      chainBatches.push(variables.ids as number[])
      return Response.json({
        data: { Page: { media: [...(variables.ids as number[])].reverse().map(id => nodes.get(id)!) } },
      })
    },
  })
  const firstChain = await chained.resolveChain('First', { overrideId: 1 })
  assert.deepEqual(
    firstChain.map(entry => entry.id),
    [1, 3, 2, 4],
    'API response ordering cannot reorder the chain',
  )
  assert.deepEqual(chainBatches, [[1], [3, 2], [4]])
  assert.deepEqual(
    (await chained.resolveChain('Second', { overrideId: 2 })).map(entry => entry.id),
    [2, 4],
  )
  const resolvedManual = await chained.resolveTitle({
    title: 'Second',
    manualSeasons: new Map([[1, [4, 2]]]),
  })
  assert.deepEqual(resolvedManual.matches.get(1)?.entry?.ids, [4, 2])
  assert.equal(chainBatches.length, 3, 'Overlapping chains and overrides make no duplicate requests')
})

/**
 * Three automatically matched titles and one manual override, each with its own sequel chain, and a title whose
 * season 1 is matched by hand while its season 2 is matched automatically.
 */
function sequelLibrary() {
  const titleIds: Record<string, number> = { 'Show A': 100, 'Show B': 200, 'Show C': 300, 'Half Manual': 600 }
  const sequels: Record<number, number[]> = { 100: [101], 101: [102], 200: [201], 500: [501], 600: [601] }
  const sent: Array<string | number[]> = []
  const fetch = async (_url: unknown, init?: RequestInit) => {
    const { variables } = parseGraphQL(init)
    if (Array.isArray(variables.ids)) {
      const ids = variables.ids as number[]
      sent.push(ids)
      return Response.json({ data: { Page: { media: ids.map(id => media(id, sequels[id])) } } })
    }
    const title = String(variables.t)
    sent.push(title)
    const id = titleIds[title]
    return Response.json({
      data: { Page: { media: id ? [media(id, sequels[id], { title: { english: title } })] : [] } },
    })
  }
  const requests: AniListTitleRequest[] = [
    ...['Show A', 'Show B', 'Show C'].map(title => ({ title, requiredSeasons: [1, 2, 3] })),
    { title: 'Mapped', mappingId: 500, requiredSeasons: [1, 2] },
    { title: 'Half Manual', manualSeasons: new Map([[1, [700, 701]]]), requiredSeasons: [2] },
  ]
  const resolveAll = async (runtime: ReturnType<typeof createAniList>) => {
    const resolved: Array<{ chain: number[][]; manual: number[][] }> = []
    for (const request of requests) {
      const { chain, matches } = await runtime.resolveTitle(request)
      resolved.push({
        chain: chain.map(entry => entry.ids),
        manual: [...matches.values()].map(match => match.entry?.ids ?? []),
      })
    }
    return resolved
  }
  return { fetch, sent, requests, resolveAll }
}

test('a title resolved after the warm-up needs no paced lookup, and warming shares its batches across titles', async () => {
  const expected = [
    { chain: [[100], [101], [102]], manual: [] },
    { chain: [[200], [201]], manual: [] },
    { chain: [[300]], manual: [] },
    { chain: [[500], [501]], manual: [] },
    { chain: [[600], [601]], manual: [[700, 701]] },
  ]

  // Title by title, every sequel costs its own request.
  const unwarmed = sequelLibrary()
  const perTitle = createAniList({ now: () => 1_000_000, sleep: async () => {}, fetch: unwarmed.fetch })
  assert.deepEqual(await unwarmed.resolveAll(perTitle), expected)
  assert.equal(unwarmed.sent.filter(request => Array.isArray(request)).length, 11)

  const library = sequelLibrary()
  const runtime = createAniList({ now: () => 1_000_000, sleep: async () => {}, fetch: library.fetch })
  await runtime.warm(library.requests)
  assert.deepEqual(library.sent, [
    [700, 701, 500],
    'Show A',
    'Show B',
    'Show C',
    'Half Manual',
    [100, 200, 300, 600],
    [501, 101, 201, 601],
    [102],
  ])
  const warmed = library.sent.length
  assert.deepEqual(await library.resolveAll(runtime), expected, 'Warmed chains match title-by-title chains')
  assert.equal(library.sent.length, warmed, 'Title resolution finds every lookup, sequel and manual match loaded')

  await runtime.warm(library.requests)
  await library.resolveAll(runtime)
  assert.equal(library.sent.length, warmed, 'A warm cache makes no further requests')
})

test('warming refreshes recent chains that miss a newly required season in shared batches', async () => {
  // Three titles and an override, each cached as a one-season chain; then Sonarr adds season 2 to three of them.
  const titleIds: Record<string, number> = { 'Show A': 100, 'Show B': 200, 'Show C': 300 }
  const sequels: Record<number, number[]> = {}
  const requests: Array<string | number[]> = []
  const runtime = createAniList({
    now: () => 1_000_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { variables } = parseGraphQL(init)
      if (Array.isArray(variables.ids)) {
        const ids = variables.ids as number[]
        requests.push(ids)
        return Response.json({ data: { Page: { media: ids.map(id => media(id, sequels[id])) } } })
      }
      const title = String(variables.t)
      requests.push(title)
      const id = titleIds[title]
      return Response.json({
        data: { Page: { media: id ? [media(id, sequels[id], { title: { english: title } })] : [] } },
      })
    },
  })
  const library = (required: number[][]): AniListTitleRequest[] => [
    ...Object.keys(titleIds).map((title, index) => ({ title, requiredSeasons: required[index] })),
    { title: 'Mapped', mappingId: 500, requiredSeasons: required[3] },
  ]
  const oneSeason = library([[1], [1], [1], [1]])
  await runtime.warm(oneSeason)
  for (const request of oneSeason) await runtime.resolveTitle(request)
  requests.length = 0

  Object.assign(sequels, { 100: [101], 200: [201], 500: [501] })
  const grown = library([[1, 2], [2], [1], [1, 2]])
  await runtime.warm(grown)
  assert.deepEqual(
    requests,
    [
      [500, 100, 200],
      [501, 101, 201],
    ],
    'Refreshes and new sequels share batches',
  )
  const chains: number[][][] = []
  for (const request of grown) chains.push((await runtime.resolveTitle(request)).chain.map(entry => entry.ids))
  assert.deepEqual(chains, [[[100], [101]], [[200], [201]], [[300]], [[500], [501]]])
  assert.equal(requests.length, 2, 'Title resolution has nothing left to refresh')
})

test('warming searches an unmatched title once, caches an omitted sequel as missing, and propagates batch errors', async () => {
  const requests: Array<string | number[]> = []
  let failBatches = false
  const runtime = createAniList({
    now: () => 1_000_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { variables } = parseGraphQL(init)
      if (!Array.isArray(variables.ids)) {
        requests.push(String(variables.t))
        const found = variables.t === 'Show' ? [media(1, [2], { title: { english: 'Show' } })] : []
        return Response.json({ data: { Page: { media: found } } })
      }
      const ids = variables.ids as number[]
      requests.push(ids)
      if (failBatches) return new Response('Unavailable', { status: 503 })
      // AniList omits sequel 2, as it does for an entry it no longer lists.
      return Response.json({
        data: { Page: { media: ids.filter(id => id !== 2).map(id => media(id, id === 1 ? [2] : [])) } },
      })
    },
  })
  const looked: string[] = []
  const titles: AniListTitleRequest[] = [
    { title: 'Show', requiredSeasons: [1, 2] },
    { title: 'Nowhere', requiredSeasons: [1] },
  ]
  await runtime.warm(titles, title => looked.push(title))
  assert.deepEqual(looked, ['Show', 'Nowhere'])
  assert.deepEqual(requests, ['Show', 'Nowhere', [1], [2]])
  const show = await runtime.resolveTitle(titles[0])
  const nowhere = await runtime.resolveTitle(titles[1])
  assert.deepEqual(
    show.chain.map(entry => entry.id),
    [1],
  )
  assert.deepEqual(nowhere.chain, [])
  assert.equal(requests.length, 4, 'Neither the unmatched title nor the omitted sequel is asked for again')

  failBatches = true
  await assert.rejects(
    runtime.warm([{ title: 'Override', mappingId: 7, requiredSeasons: [1] }]),
    /batch request failed after 6 attempts/,
    'A failed sequel batch fails the warm instead of caching the entries as missing',
  )
})

test('derived entries inherit raw metadata age, refresh at the 24-hour boundary, and reject future timestamps', async t => {
  const clock = clockFixture(1_000_000)
  let requests = 0
  const env = testAniListRuntime(t, {
    now: clock.now,
    sleep: clock.sleep,
    fetch: async () => {
      requests++
      return Response.json({ data: { Page: { media: [media(1)] } } })
    },
  })

  await env.runtime.warm(manualMatch([1]))
  clock.advance(ANILIST_CACHE_TTL - 1)
  await env.runtime.resolveTitle({ title: 'Anime', manualSeasons: new Map([[1, [1]]]) })
  await env.runtime.resolveChain('Anime', { overrideId: 1 })
  assert.equal(requests, 1)
  assert.equal(env.runtime.flush(), true)

  const saved = JSON.parse(readFileSync(env.cacheFile, 'utf8')) as JsonObject
  assert.equal(saved['season:v2:1'].fetched_at, 1_000_000)
  assert.equal(saved['chain:v9:1'].fetched_at, 1_000_000)

  clock.advance(1)
  await env.runtime.resolveChain('Anime', { overrideId: 1 })
  await env.runtime.resolveTitle({ title: 'Anime', manualSeasons: new Map([[1, [1]]]) })
  assert.equal(requests, 2, 'Refreshing raw metadata once serves both derived caches')

  env.runtime.flush()
  const bumped = JSON.parse(readFileSync(env.cacheFile, 'utf8')) as JsonObject
  bumped['media:v1:1'].fetched_at = clock.now() + 1
  writeFileSync(env.cacheFile, JSON.stringify(bumped))
  const reloaded = env.restart()
  await reloaded.warm(manualMatch([1]))
  assert.equal(requests, 3, 'Future timestamps are invalid')
})

test('new seasons recheck fresh relations once, discover newly linked sequels, and stay non-looping', async t => {
  const clock = clockFixture(1_000_000)
  const batches: number[][] = []
  let linked = false
  const env = testAniListRuntime(t, {
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const { variables } = parseGraphQL(init)
      batches.push(variables.ids as number[])
      return Response.json({
        data: {
          Page: {
            media: (variables.ids as number[]).map(id => media(id, id === 1 && linked ? [2] : [])),
          },
        },
      })
    },
  })

  await env.runtime.resolveChain('Anime', { overrideId: 1, requiredSeasons: [1] })
  linked = true
  const expanded = await env.runtime.resolveChain('Anime', { overrideId: 1, requiredSeasons: [1, 2] })
  assert.deepEqual(
    expanded.map(entry => entry.id),
    [1, 2],
  )
  assert.deepEqual(batches, [[1], [1], [2]])

  await env.runtime.resolveChain('Anime', { overrideId: 1, requiredSeasons: [1, 2, 3] })
  assert.equal(batches.length, 4, 'Missing season 3 refreshes relations once')
  await env.runtime.resolveChain('Anime', { overrideId: 1, requiredSeasons: [1, 2, 3] })
  assert.equal(batches.length, 4, 'Unlinked seasons do not cause a refresh on every scan')

  clock.advance(ANILIST_CACHE_TTL)
  await env.runtime.resolveChain('Anime', { overrideId: 1, requiredSeasons: [1, 2, 3] })
  assert.equal(batches.length, 5, 'Incomplete chains refresh after expiry')
})

test('debounced cache stays in memory until flushed, survives restart, and immediately feeds searchTitles', async t => {
  let requests = 0
  const env = testAniListRuntime(t, {
    now: () => 1_000_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      requests++
      const { variables } = parseGraphQL(init)
      if (variables.t) {
        return Response.json({
          data: {
            Page: {
              media: [media(10, [], { title: { english: 'Shown English', romaji: 'Shown Romaji' } })],
            },
          },
        })
      }
      return Response.json({
        data: {
          Page: {
            media: [media(10, [], { title: { english: 'Shown English', romaji: 'Shown Romaji' } })],
          },
        },
      })
    },
  })

  await env.runtime.resolveTitle({ title: 'Show', requiredSeasons: [1] })
  assert.equal(existsSync(env.cacheFile), false, 'Saving marks the cache without rewriting disk before flush')
  assert.deepEqual(
    searchTitles({ title: 'Local Name', anilist_id: 10 }),
    ['Local Name', 'Shown Romaji', 'Shown English'],
    'searchTitles reads unflushed in-memory metadata immediately without hitting disk',
  )

  assert.equal(env.runtime.flush(), true)
  assert.equal(existsSync(env.cacheFile), true)
  assert.equal(env.runtime.flush(), false, 'Nothing is written again until metadata changes')

  const restarted = env.restart({
    fetch: async () => assert.fail('Restarted runtime must reuse flushed cache without network requests'),
  })
  const cached = await restarted.resolveTitle({ title: 'Show', requiredSeasons: [1] })
  assert.equal(cached.groupId, 10)
  assert.equal(requests, 2)
})

test('a split season is searched under the AniList titles of every part, in layout order', t => {
  const env = testAniListRuntime(t, { now: () => 1_000_000, sleep: async () => {} })
  writeFileSync(
    env.cacheFile,
    JSON.stringify({
      'media:v1:10': { media: media(10), fetched_at: 999_000 },
      'media:v1:11': { media: media(11), fetched_at: 999_000 },
    }),
  )
  const split = seasonResult({
    title: 'Local Name',
    season: 1,
    anilist_id: 10,
    parts: [
      { key: 'Cour 1', anilistId: 10 },
      { key: 'Cour 2', anilistId: 11 },
    ],
  })
  assert.deepEqual(searchTitles(split), ['Local Name', 'Romaji 10', 'Anime 10', 'Romaji 11', 'Anime 11'])
  // A season without its parts' entries recorded is searched under its own entry.
  assert.deepEqual(searchTitles(seasonResult({ title: 'Local Name', season: 1, anilist_id: 11 })), [
    'Local Name',
    'Romaji 11',
    'Anime 11',
  ])
})

test('legacy anilist_cache.json files upgrade seamlessly, recheck OVA matches once, and detect corrupt JSON', async t => {
  const kissXSisCandidates = [
    { id: 5042, format: 'OVA', seasonYear: 2009, title: { romaji: 'kiss×sis', english: 'Kiss x Sis' } },
    { id: 7593, format: 'TV', seasonYear: 2010, title: { romaji: 'kiss×sis (TV)', native: 'kiss×sis (TV)' } },
  ]
  const env = testAniListRuntime(t, {
    now: () => 1_000_000,
    sleep: async () => {},
  })

  // Seed legacy on-disk format: OVA lookup without `format`, TV lookup without `format`, and expired chain.
  writeFileSync(
    env.cacheFile,
    JSON.stringify({
      'lookup:v3:KissXSis': { id: 5042 },
      'media:v1:5042': { media: media(5042, [], { format: 'OVA' }), fetched_at: 999_000 },
      'lookup:v3:Dororo': { id: 101347 },
      'media:v1:101347': { media: media(101347, [], { format: 'TV' }), fetched_at: 999_000 },
      'lookup:v3:FailedCheck': { id: 1 },
      'media:v1:1': { media: media(1, [], { format: 'OVA' }), fetched_at: 999_000 },
      'chain:v9:101347': {
        chain: [{ id: 101347, ids: [101347], season: 1, parts: [{ id: 101347, episodeCount: 12 }] }],
        fetched_at: 999_000,
      },
    }),
  )

  const searchedTerms: string[] = []
  const upgraded = env.restart({
    fetch: async (_url, init) => {
      const { variables } = parseGraphQL(init)
      if (variables.t) {
        if (variables.t === 'FailedCheck') throw new Error('AniList unavailable')
        searchedTerms.push(String(variables.t))
        return Response.json({
          data: { Page: { media: variables.t === 'Kiss X Sis' ? kissXSisCandidates : [] } },
        })
      }
      return Response.json({
        data: { Page: { media: (variables.ids as number[]).map(id => media(id)) } },
      })
    },
  })

  const kiss = await upgraded.resolveTitle({ title: 'KissXSis', requiredSeasons: [1] })
  assert.equal(kiss.groupId, 7593)
  assert.deepEqual(searchedTerms, ['KissXSis', 'Kiss X Sis'], 'Rechecked the legacy OVA lookup with normalized spacing')
  await upgraded.resolveTitle({ title: 'KissXSis', requiredSeasons: [1] })
  assert.deepEqual(searchedTerms, ['KissXSis', 'Kiss X Sis'], 'Upgraded TV lookup stays cached')

  const dororo = await upgraded.resolveTitle({ title: 'Dororo', requiredSeasons: [1] })
  assert.equal(dororo.groupId, 101347)
  assert.deepEqual(searchedTerms, ['KissXSis', 'Kiss X Sis'], 'Legacy TV lookup is not searched again')

  const fallback = await upgraded.resolveTitle({ title: 'FailedCheck', requiredSeasons: [1] })
  assert.equal(fallback.groupId, 1, 'Failed OVA recheck keeps the earlier cached match')

  // Corrupt JSON on disk is detected before any read and repaired on clear().
  writeFileSync(env.cacheFile, '{broken json')
  const corrupt = env.restart()
  assert.deepEqual(corrupt.cacheInfo(), { entries: 0, valid: false })
  assert.equal(corrupt.clear(), 0)
  assert.deepEqual(corrupt.cacheInfo(), { entries: 0, valid: true })
  assert.deepEqual(JSON.parse(readFileSync(env.cacheFile, 'utf8')), {})
})

test('offlineMedia resolves chains without network calls and matches titles deterministically', async () => {
  const offline = createAniList({
    offlineMedia: {
      100: media(100, [101], { seasonYear: 2022, season: 'SPRING', episodes: 12 }),
      101: media(101, [], {
        seasonYear: 2022,
        season: 'FALL',
        episodes: 13,
        title: { english: 'Anime 100 Cour 2' },
        relations: { edges: [{ relationType: 'PREQUEL', node: { id: 100, type: 'ANIME' } }] },
      }),
    },
    fetch: async () => assert.fail('offlineMedia must never hit fetch'),
  })

  const picked = pickAniListSearchResult(
    [
      { id: 1, format: 'TV', seasonYear: 2010, title: { english: 'Toko' } },
      { id: 2, format: 'TV', seasonYear: 2020, title: { english: 'Touko' } },
    ],
    'Touko',
  )
  assert.equal(picked?.id, 2)

  const chain = await offline.resolveChain('Anime 100', { overrideId: 100, requiredSeasons: [1] })
  assert.equal(chain.length, 1)
  assert.deepEqual(chain[0].ids, [100, 101])
  assert.equal(chain[0].episodeCount, 25)
})

test('library posters keep the large AniList cover and the manual-match search shows medium thumbnails', async () => {
  const sizes = ['medium', 'large', 'extraLarge']
  // Like AniList, the fake answers only the cover sizes a query asks for.
  const runtime = createAniList({
    now: () => 1_000_000,
    sleep: async () => {},
    fetch: async (_url, init) => {
      const { query } = parseGraphQL(init)
      const asked = query.match(/coverImage\{([^}]*)\}/)?.[1].split(/\s+/) ?? []
      const coverImage = Object.fromEntries(
        sizes.filter(size => asked.includes(size)).map(size => [size, `https://img.example/${size}/1.jpg`]),
      )
      return Response.json({
        data: { Page: { media: [media(1, [], { title: { english: 'Anime' }, coverImage, bannerImage: 'banner-1' })] } },
      })
    },
  })

  const [found] = await runtime.search('Anime')
  assert.equal(found?.cover, 'https://img.example/medium/1.jpg')

  const [season] = await runtime.resolveChain('Anime')
  assert.equal(season?.cover, 'https://img.example/large/1.jpg')
  assert.equal(season?.parts[0].cover, 'https://img.example/large/1.jpg')
  assert.equal(season?.banner, 'banner-1')
})

function quotaHeaders(remaining: number, reset?: number): Record<string, string> {
  return {
    'X-RateLimit-Limit': '90',
    'X-RateLimit-Remaining': String(remaining),
    ...(reset === undefined ? {} : { 'X-RateLimit-Reset': String(reset) }),
  }
}

function mediaResponse(init: RequestInit | undefined, headers: Record<string, string>): Response {
  const { variables } = parseGraphQL(init)
  const ids = Array.isArray(variables.ids) ? (variables.ids as number[]) : [1]
  return Response.json({ data: { Page: { media: ids.map(id => media(id)) } } }, { headers })
}

test('with quota left, an interactive search starts at once, even right after a batch request', async t => {
  const clock = clockFixture()
  const starts: Array<[string, number]> = []
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      starts.push([Array.isArray(parseGraphQL(init).variables.ids) ? 'batch' : 'search', clock.now()])
      clock.advance(300)
      return mediaResponse(init, quotaHeaders(60))
    },
  })
  await runtime.warm(manualMatch([1]))
  assert.equal((await runtime.search('Show'))[0]?.id, 1)
  assert.deepEqual(starts, [
    ['batch', 10_000],
    ['search', 10_300],
  ])
  assert.deepEqual(clock.pauses, [])
})

test('batch warming stays serialized and paces 2.1 seconds from when each request starts', async t => {
  const clock = clockFixture()
  const starts: number[] = []
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      starts.push(clock.now())
      clock.advance(800)
      return mediaResponse(init, quotaHeaders(60))
    },
  })
  await runtime.warm(manualMatch(Array.from({ length: 120 }, (_, index) => index + 1)))
  assert.deepEqual(starts, [10_000, 12_100, 14_200])
  assert.deepEqual(clock.pauses, [1300, 1300])
})

test('with low quota, interactive searches are paced, and an exhausted quota waits for its reset time', async t => {
  const clock = clockFixture()
  const starts: Array<[string, number]> = []
  let headers = quotaHeaders(8)
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      starts.push([Array.isArray(parseGraphQL(init).variables.ids) ? 'batch' : 'search', clock.now()])
      clock.advance(300)
      return mediaResponse(init, headers)
    },
  })
  await runtime.warm(manualMatch([1]))
  await runtime.search('Low')
  headers = quotaHeaders(0, 30)
  await runtime.search('Empty')
  headers = quotaHeaders(60)
  await runtime.search('Reset')
  assert.deepEqual(starts, [
    ['batch', 10_000],
    ['search', 12_100],
    ['search', 14_200],
    ['search', 30_000],
  ])
})

function manualDelay(start = 10_000) {
  let clock = start
  const waiting: Array<{ delay: number; resolve: () => void }> = []
  return {
    now: () => clock,
    advance: (ms: number) => {
      clock += ms
    },
    sleep: (delay: number) => new Promise<void>(resolve => waiting.push({ delay, resolve })),
    /** Lets the oldest pending delay run out, moving the clock on by it; returns its length. */
    async elapse(): Promise<number> {
      await new Promise(resolve => setImmediate(resolve))
      const next = waiting.shift()
      assert.ok(next, 'Something is waiting')
      clock += next.delay
      next.resolve()
      await new Promise(resolve => setImmediate(resolve))
      return next.delay
    },
    settle: () => new Promise(resolve => setImmediate(resolve)),
  }
}

test('after a 429, interactive searches wait out Retry-After behind the paced queue instead of skipping it', async t => {
  const delay = manualDelay()
  const starts: Array<[string, number]> = []
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: delay.now,
    sleep: delay.sleep,
    fetch: async (_url, init) => {
      starts.push([Array.isArray(parseGraphQL(init).variables.ids) ? 'batch' : 'search', delay.now()])
      if (starts.length === 2) return new Response('', { status: 429, headers: { 'Retry-After': '5' } })
      return mediaResponse(init, quotaHeaders(60))
    },
  })
  await runtime.warm(manualMatch([1]))
  const warming = runtime.warm(manualMatch([2]))
  assert.equal(await delay.elapse(), 2100)
  const search = runtime.search('Show')
  await delay.settle()
  assert.equal(starts.length, 2, 'The search does not start while AniList is backing off')
  assert.equal(await delay.elapse(), 6000)
  await Promise.all([warming, search])
  assert.deepEqual(starts, [
    ['batch', 10_000],
    ['batch', 12_100],
    ['batch', 18_100],
    ['search', 18_100],
  ])
})

/** A clock whose sleeps run out in time order, so waits that overlap end when they would. */
function timeline(start = 10_000) {
  let clock = start
  const timers: Array<{ at: number; resolve: () => void }> = []
  const settle = async () => {
    for (let round = 0; round < 10; round++) await new Promise(resolve => setImmediate(resolve))
  }
  return {
    now: () => clock,
    sleep: (delay: number) => new Promise<void>(resolve => timers.push({ at: clock + delay, resolve })),
    settle,
    /** Lets every wait run out, earliest first, until nothing is waiting. */
    async run(): Promise<void> {
      for (await settle(); timers.length; await settle()) {
        timers.sort((a, b) => a.at - b.at)
        const next = timers.shift()!
        clock = Math.max(clock, next.at)
        next.resolve()
      }
    },
  }
}

test('an interactive search rate-limited outside the queue retries in its turn, not together with the queue', async t => {
  const time = timeline()
  const starts: Array<[string, number]> = []
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: time.now,
    sleep: time.sleep,
    fetch: async (_url, init) => {
      starts.push([Array.isArray(parseGraphQL(init).variables.ids) ? 'batch' : 'search', time.now()])
      if (starts.length === 2) return new Response('', { status: 429, headers: { 'Retry-After': '5' } })
      return mediaResponse(init, quotaHeaders(60))
    },
  })
  await runtime.warm(manualMatch([1]))
  const search = runtime.search('Show')
  await time.settle()
  const warming = runtime.warm(manualMatch([2]))
  await time.run()
  await Promise.all([search, warming])
  assert.deepEqual(starts, [
    ['batch', 10_000],
    ['search', 10_000],
    ['search', 16_000],
    ['batch', 18_100],
  ])
})

test('a 429 that arrives while a queued request waits out its pacing holds that request back too', async t => {
  const time = timeline()
  const starts: Array<[string, number]> = []
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: time.now,
    sleep: time.sleep,
    fetch: async (_url, init) => {
      starts.push([Array.isArray(parseGraphQL(init).variables.ids) ? 'batch' : 'search', time.now()])
      if (starts.length === 2) return new Response('', { status: 429, headers: { 'Retry-After': '5' } })
      return mediaResponse(init, quotaHeaders(60))
    },
  })
  await runtime.warm(manualMatch([1]))
  const warming = runtime.warm(manualMatch([2]))
  await time.settle()
  const search = runtime.search('Show')
  await time.run()
  await Promise.all([search, warming])
  assert.deepEqual(starts, [
    ['batch', 10_000],
    ['search', 10_000],
    ['batch', 16_000],
    // Behind the batch, and with quota left once the backoff is over, the search need not wait out the pacing.
    ['search', 16_000],
  ])
})

test('a rate-limited interactive search retries at the reset time AniList gives', async t => {
  const clock = clockFixture()
  const starts: number[] = []
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      starts.push(clock.now())
      if (starts.length === 2) return new Response('', { status: 429, headers: quotaHeaders(0, 25) })
      return mediaResponse(init, quotaHeaders(60))
    },
  })
  await runtime.warm(manualMatch([1]))
  assert.equal((await runtime.search('Show'))[0]?.id, 1)
  assert.deepEqual(starts, [10_000, 10_000, 25_000])
})

test('a scan title lookup and its relation fetches stay paced however much quota is left', async t => {
  const clock = clockFixture()
  const starts: Array<[string, number]> = []
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const { variables } = parseGraphQL(init)
      const ids = Array.isArray(variables.ids) ? (variables.ids as number[]) : null
      starts.push([ids ? 'batch' : 'search', clock.now()])
      clock.advance(300)
      const found = ids ? ids.map(id => media(id, id === 1 ? [2] : [])) : [media(1)]
      return Response.json({ data: { Page: { media: found } } }, { headers: quotaHeaders(60) })
    },
  })
  const chain = await runtime.resolveChain('Anime 1', { requiredSeasons: [2] })
  assert.deepEqual(
    chain.map(entry => entry.id),
    [1, 2],
  )
  assert.deepEqual(starts, [
    ['search', 10_000],
    ['batch', 12_100],
    ['batch', 14_200],
  ])
})

function searchFixture(clock: ReturnType<typeof clockFixture>) {
  const searched: string[] = []
  const runtime = createAniList({
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const title = String(parseGraphQL(init).variables.t)
      searched.push(title)
      return Response.json({ data: { Page: { media: [media(searched.length, [], { title: { english: title } })] } } })
    },
  })
  return { runtime, searched }
}

test('a search repeated within 5 minutes is answered from the search cache without an AniList request', async () => {
  const clock = clockFixture()
  const { runtime, searched } = searchFixture(clock)

  const first = await runtime.search('Frieren')
  clock.advance(4 * 60_000)
  const repeated = await runtime.search('  Frieren ')

  assert.deepEqual(repeated, first)
  assert.deepEqual(searched, ['Frieren'])
})

test('a cached search expires after 5 minutes and is asked of AniList again', async () => {
  const clock = clockFixture()
  const { runtime, searched } = searchFixture(clock)

  await runtime.search('Frieren')
  clock.advance(5 * 60_000 + 1)
  await runtime.search('Frieren')

  assert.deepEqual(searched, ['Frieren', 'Frieren'])
})

test('the search cache holds 100 searches and forgets the least recently used first', async () => {
  const clock = clockFixture()
  const { runtime, searched } = searchFixture(clock)

  for (let index = 0; index < 100; index++) await runtime.search(`Title ${index}`)
  await runtime.search('Title 0') // used again, so Title 1 is now the least recently used
  await runtime.search('Title 100') // the 101st search evicts Title 1
  searched.length = 0

  await runtime.search('Title 0')
  await runtime.search('Title 2')
  await runtime.search('Title 100')
  assert.deepEqual(searched, [], 'recently used searches stay cached')
  await runtime.search('Title 1')
  assert.deepEqual(searched, ['Title 1'], 'the least recently used search was evicted')
})

test('a failed search is not cached, so repeating it asks AniList again', async () => {
  const clock = clockFixture()
  let failing = true
  let requests = 0
  const runtime = createAniList({
    now: clock.now,
    sleep: clock.sleep,
    fetch: async () => {
      requests++
      if (failing) return new Response('unavailable', { status: 503 })
      return Response.json({ data: { Page: { media: [media(1)] } } })
    },
  })

  await assert.rejects(runtime.search('Frieren'), /failed after 6 attempts/)
  failing = false
  requests = 0
  assert.equal((await runtime.search('Frieren'))[0]?.id, 1)
  assert.equal(requests, 1)
})
