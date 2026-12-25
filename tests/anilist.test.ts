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
import { metadataPages, parseGraphQL, testAniListRuntime } from './support/anilist.js'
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

function manualMatch(ids: number[]): AniListTitleRequest[] {
  return [{ title: 'Manual', kind: 'series', manualSeasons: new Map([[1, ids]]) }]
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
    kind: 'series',
    manualSeasons: new Map([
      [1, [1]],
      [2, [404]],
    ]),
  })
  assert.equal(resolved.matches.get(1)?.entry?.id, 1)
  assert.equal(resolved.matches.get(2)?.entry, null)
  assert.equal(batchCalls, 2)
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

  const batchController = new AbortController()
  let batchCalls = 0
  const batchRuntime = createAniList({
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      batchCalls++
      batchController.abort()
      const { pages } = parseGraphQL(init)
      return Response.json({ data: metadataPages(pages, media) })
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

test('a refresh batches the known sequel graph, then follows only current links even through movies', async t => {
  const clock = clockFixture(2 * ANILIST_CACHE_TTL)
  const requests: number[][][] = []
  const env = testAniListRuntime(t, {
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const { pages } = parseGraphQL(init)
      requests.push(pages)
      const data = metadataPages(pages, id => {
        if (id === 1) return media(1, [81])
        if (id === 81) return media(81, [82], { format: 'MOVIE' })
        if (id === 82) return media(82, [84], { format: 'OVA' })
        return media(id)
      })
      return Response.json({ data })
    },
  })
  const ids = Array.from({ length: 80 }, (_, i) => i + 1)
  const titles = ids.map((id): AniListTitleRequest => ({
    title: `Anime ${id}`,
    kind: 'series',
    mappingId: id,
    requiredSeasons: [1],
  }))
  const cache: JsonObject = {}
  const fetched_at = clock.now() - ANILIST_CACHE_TTL
  for (const id of ids) {
    cache[`chain:v10:${id}`] = { chain: [{ id, ids: [id] }], fetched_at }
    cache[`media:v1:${id}`] = { media: media(id, id === 1 ? [81] : []), fetched_at }
  }
  cache['media:v1:81'] = { media: media(81, [82], { format: 'MOVIE' }), fetched_at }
  cache['media:v1:82'] = { media: media(82, [83], { format: 'OVA' }), fetched_at }
  cache['media:v1:83'] = { media: media(83, [1]), fetched_at }
  writeFileSync(env.cacheFile, JSON.stringify(cache))
  await env.runtime.warm(titles)
  assert.equal(requests.length, 2)
  assert.deepEqual(
    requests[0].map(page => page.length),
    [50, 33],
  )
  assert.deepEqual(new Set(requests[0].flat()), new Set([...ids, 81, 82, 83]))
  assert.deepEqual(requests[1], [[84]])
  assert.deepEqual(clock.pauses, [4200], 'Both pages count against the paced lane')
  const { chain } = await env.runtime.resolveTitle(titles[0])
  assert.deepEqual(
    chain.map(entry => entry.id),
    [1, 84],
  )
  assert.equal(requests.length, 2)
})

test('a late title uses the same freshness cutoff as the first, then the next scan refreshes both', async () => {
  const clock = clockFixture()
  const batches: number[][] = []
  const runtime = createAniList({
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const { pages } = parseGraphQL(init)
      batches.push(...pages)
      return Response.json({ data: metadataPages(pages, media) })
    },
  })
  const requests: AniListTitleRequest[] = [
    { title: 'Automatic', kind: 'series', mappingId: 1, requiredSeasons: [1] },
    ...manualMatch([2]),
  ]
  await runtime.warm(requests)
  for (const request of requests) await runtime.resolveTitle(request)
  clock.advance(ANILIST_CACHE_TTL - 1)
  await runtime.warm(requests)
  clock.advance(2)
  for (const request of requests) await runtime.resolveTitle(request)
  assert.deepEqual(batches, [[2, 1]])
  await runtime.warm(requests)
  assert.deepEqual(batches, [
    [2, 1],
    [2, 1],
  ])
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
      const { pages } = parseGraphQL(init)
      batches.push(...pages)
      return Response.json({ data: metadataPages(pages, id => nodes.get(id) ?? media(id)) })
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
    kind: 'series',
    manualSeasons: new Map([[1, [3, 1, 2]]]),
  })
  assert.deepEqual(manual.matches.get(1)?.entry?.ids, [3, 1, 2])
  assert.deepEqual(
    manual.matches.get(1)?.entry?.parts.map(part => part.title),
    ['Anime 3', 'Anime 1', 'Anime 2'],
  )
  assert.equal(batches.length, 2, 'Manual matches reuse warmed metadata')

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
    kind: 'series',
    manualSeasons: new Map([[1, [4, 2]]]),
  })
  assert.deepEqual(resolvedManual.matches.get(1)?.entry?.ids, [4, 2])
  assert.equal(chainBatches.length, 3, 'Overlapping chains and overrides make no duplicate requests')
})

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
    ...['Show A', 'Show B', 'Show C'].map((title): AniListTitleRequest => ({
      title,
      kind: 'series',
      requiredSeasons: [1, 2, 3],
    })),
    { title: 'Mapped', kind: 'series', mappingId: 500, requiredSeasons: [1, 2] },
    { title: 'Half Manual', kind: 'series', manualSeasons: new Map([[1, [700, 701]]]), requiredSeasons: [2] },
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
    ...Object.keys(titleIds).map((title, index): AniListTitleRequest => ({
      title,
      kind: 'series',
      requiredSeasons: required[index],
    })),
    { title: 'Mapped', kind: 'series', mappingId: 500, requiredSeasons: required[3] },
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
      return Response.json({
        data: { Page: { media: ids.filter(id => id !== 2).map(id => media(id, id === 1 ? [2] : [])) } },
      })
    },
  })
  const looked: string[] = []
  const titles: AniListTitleRequest[] = [
    { title: 'Show', kind: 'series', requiredSeasons: [1, 2] },
    { title: 'Nowhere', kind: 'series', requiredSeasons: [1] },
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
    runtime.warm([{ title: 'Override', kind: 'series', mappingId: 7, requiredSeasons: [1] }]),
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
  await env.runtime.resolveTitle({ title: 'Anime', kind: 'series', manualSeasons: new Map([[1, [1]]]) })
  await env.runtime.resolveChain('Anime', { overrideId: 1 })
  assert.equal(requests, 1)
  assert.equal(env.runtime.flush(), true)

  const saved = JSON.parse(readFileSync(env.cacheFile, 'utf8')) as JsonObject
  assert.equal(saved['season:v2:1'].fetched_at, 1_000_000)
  assert.equal(saved['chain:v10:1'].fetched_at, 1_000_000)

  clock.advance(1)
  await env.runtime.resolveChain('Anime', { overrideId: 1 })
  await env.runtime.resolveTitle({ title: 'Anime', kind: 'series', manualSeasons: new Map([[1, [1]]]) })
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

  await env.runtime.resolveTitle({ title: 'Show', kind: 'series', requiredSeasons: [1] })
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
  const cached = await restarted.resolveTitle({ title: 'Show', kind: 'series', requiredSeasons: [1] })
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

  writeFileSync(
    env.cacheFile,
    JSON.stringify({
      'lookup:v3:KissXSis': { id: 5042 },
      'media:v1:5042': { media: media(5042, [], { format: 'OVA' }), fetched_at: 999_000 },
      'lookup:v3:Dororo': { id: 101347 },
      'media:v1:101347': { media: media(101347, [], { format: 'TV' }), fetched_at: 999_000 },
      'lookup:v3:FailedCheck': { id: 1 },
      'media:v1:1': { media: media(1, [], { format: 'OVA' }), fetched_at: 999_000 },
      'chain:v10:101347': {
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

  const kiss = await upgraded.resolveTitle({ title: 'KissXSis', kind: 'series', requiredSeasons: [1] })
  assert.equal(kiss.groupId, 7593)
  assert.deepEqual(searchedTerms, ['KissXSis', 'Kiss X Sis'], 'Rechecked the legacy OVA lookup with normalized spacing')
  await upgraded.resolveTitle({ title: 'KissXSis', kind: 'series', requiredSeasons: [1] })
  assert.deepEqual(searchedTerms, ['KissXSis', 'Kiss X Sis'], 'Upgraded TV lookup stays cached')

  const dororo = await upgraded.resolveTitle({ title: 'Dororo', kind: 'series', requiredSeasons: [1] })
  assert.equal(dororo.groupId, 101347)
  assert.deepEqual(searchedTerms, ['KissXSis', 'Kiss X Sis'], 'Legacy TV lookup is not searched again')

  const fallback = await upgraded.resolveTitle({ title: 'FailedCheck', kind: 'series', requiredSeasons: [1] })
  assert.equal(fallback.groupId, 1, 'Failed OVA recheck keeps the earlier cached match')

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
  assert.deepEqual(
    chain[0].parts.map(part => part.year),
    [2022, 2022],
  )
})

test('library posters keep the large AniList cover and the manual-match search shows medium thumbnails', async () => {
  const sizes = ['medium', 'large', 'extraLarge']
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

function mediaResponse(pages: number[][], headers: Record<string, string>): Response {
  const data = pages.length ? metadataPages(pages, media) : { Page: { media: [media(1)] } }
  return Response.json({ data }, { headers })
}

test('with quota left, an interactive search starts at once, even right after a batch request', async t => {
  const clock = clockFixture()
  const starts: Array<[string, number]> = []
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const { pages: batch } = parseGraphQL(init)
      starts.push([batch.length ? 'batch' : 'search', clock.now()])
      clock.advance(300)
      return mediaResponse(batch, quotaHeaders(60))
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
      const { pages: batch } = parseGraphQL(init)
      starts.push(clock.now())
      clock.advance(800)
      return mediaResponse(batch, quotaHeaders(60))
    },
  })
  for (const id of [1, 2, 3]) await runtime.warm(manualMatch([id]))
  assert.deepEqual(starts, [10_000, 12_100, 14_200])
  assert.deepEqual(clock.pauses, [1300, 1300])
})

test('a large refresh groups at most ten pages and paces the next start by the full page count', async t => {
  const clock = clockFixture()
  const requests: number[][] = []
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const { pages: batch } = parseGraphQL(init)
      requests.push([clock.now(), batch.length])
      clock.advance(800)
      return mediaResponse(batch, quotaHeaders(60))
    },
  })
  await runtime.warm(manualMatch(Array.from({ length: 1120 }, (_, i) => i + 1)))
  assert.deepEqual(requests, [
    [10_000, 10],
    [31_000, 10],
    [52_000, 3],
  ])
  assert.deepEqual(clock.pauses, [20_200, 20_200])
})

test('without quota headers a burst of metadata pages still accounts for the last minute of lookups', async () => {
  const clock = clockFixture()
  const pages: number[] = []
  const runtime = createAniList({
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const { pages: batch } = parseGraphQL(init)
      if (batch.length) pages.push(batch.length)
      return mediaResponse(batch, {})
    },
  })
  for (let i = 0; i < 28; i++) await runtime.search(`Show ${i}`)
  await runtime.warm(manualMatch(Array.from({ length: 101 }, (_, i) => i + 1)))
  assert.deepEqual(pages, [1, 1, 1])
})

test('a low quota splits metadata requests until the reported quota expires', async t => {
  const clock = clockFixture()
  const pages: number[] = []
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const { pages: batch } = parseGraphQL(init)
      pages.push(batch.length)
      return mediaResponse(batch, quotaHeaders(11))
    },
  })
  await runtime.warm(manualMatch([1]))
  await runtime.warm(manualMatch(Array.from({ length: 51 }, (_, i) => i + 2)))
  clock.advance(60_000)
  await runtime.warm(manualMatch(Array.from({ length: 51 }, (_, i) => i + 53)))
  assert.deepEqual(pages, [1, 1, 1, 2])
  assert.deepEqual(clock.pauses, [2100, 2100])
})

test('split metadata pages expire 24 hours after each response, including omitted IDs', async () => {
  const clock = clockFixture()
  const requests: number[][] = []
  const completed: number[] = []
  const runtime = createAniList({
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const { pages } = parseGraphQL(init)
      if (!pages.length) return mediaResponse(pages, quotaHeaders(11))
      const ids = pages.flat()
      requests.push(ids)
      clock.advance(100)
      completed.push(clock.now())
      const records = ids.filter(id => id !== 2).map(id => media(id))
      return Response.json({ data: { Page: { media: records } } })
    },
  })
  const ids = Array.from({ length: 51 }, (_, i) => i + 1)
  await runtime.search('Prime')
  await runtime.warm(manualMatch(ids))
  assert.deepEqual(requests, [ids.slice(0, 50), [51]])
  clock.advance(completed[0] + ANILIST_CACHE_TTL - clock.now() - 1)
  await runtime.warm(manualMatch(ids))
  assert.equal(requests.length, 2)
  clock.advance(1)
  await runtime.warm(manualMatch(ids))
  assert.deepEqual(requests.slice(2), [ids.slice(0, 50)])
  clock.advance(completed[1] + ANILIST_CACHE_TTL - clock.now())
  await runtime.warm(manualMatch(ids))
  assert.deepEqual(requests.slice(3), [[51]])
})

test('cancelling the last page of a split request leaves the whole batch uncached', async () => {
  const clock = clockFixture()
  const controller = new AbortController()
  const runtime = createAniList({
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const { pages } = parseGraphQL(init)
      if (pages[0]?.[0] === 51) controller.abort()
      return mediaResponse(pages, quotaHeaders(11))
    },
  })
  await runtime.search('Prime')
  const ids = Array.from({ length: 51 }, (_, i) => i + 1)
  await assert.rejects(
    scanRequests.run(controller.signal, () => runtime.warm(manualMatch(ids))),
    { name: 'AbortError' },
  )
  assert.equal(runtime.cacheInfo().entries, 0)
})

test('an incomplete or throttled metadata request retries one page at a time without caching partial results', async () => {
  for (const response of [
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('Connection lost'))
        },
      }),
      { status: 503 },
    ),
    Response.json({ data: { Page: { media: [] } } }),
    Response.json({ data: { Page: { media: [media(51)] }, Page1: { media: [] } } }),
    Response.json({ data: { Page: { media: [] }, Page1: { media: [] } }, errors: [{ message: 'Too complex' }] }),
    new Response('', { status: 429, headers: { 'Retry-After': '7' } }),
  ]) {
    const clock = clockFixture()
    const calls: number[][] = []
    const runtime = createAniList({
      now: clock.now,
      sleep: clock.sleep,
      fetch: async (_url, init) => {
        const { pages: batch } = parseGraphQL(init)
        calls.push([clock.now(), batch.length])
        return calls.length === 1 ? response : mediaResponse(batch, quotaHeaders(60))
      },
    })
    const ids = Array.from({ length: 51 }, (_, i) => i + 1)
    await runtime.warm(manualMatch(ids))
    const retry = response.status === 429 ? 18_000 : 14_200
    assert.deepEqual(calls, [
      [10_000, 2],
      [retry, 1],
      [retry + 2100, 1],
    ])
    assert.deepEqual(
      runtime.cachedTitles(ids),
      ids.flatMap(id => [`Romaji ${id}`, `Anime ${id}`]),
    )
  }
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
      const { pages: batch } = parseGraphQL(init)
      starts.push([batch.length ? 'batch' : 'search', clock.now()])
      clock.advance(300)
      return mediaResponse(batch, headers)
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

test('a late search cannot give back quota already spent on metadata', async () => {
  for (const reset of [70, undefined]) {
    const clock = clockFixture()
    const late = Promise.withResolvers<Response>()
    const pages: number[] = []
    const runtime = createAniList({
      now: clock.now,
      sleep: clock.sleep,
      fetch: async (_url, init) => {
        const { pages: batch, variables } = parseGraphQL(init)
        if (variables.t === 'Late') return late.promise
        if (variables.t) return mediaResponse(batch, quotaHeaders(22, reset))
        pages.push(batch.length)
        return mediaResponse(batch, quotaHeaders(12 - pages.length, reset))
      },
    })
    await runtime.search('Prime')
    const search = runtime.search('Late')
    await runtime.warm(manualMatch(Array.from({ length: 500 }, (_, i) => i + 1)))
    late.resolve(Response.json({ data: { Page: { media: [] } } }, { headers: quotaHeaders(21, reset) }))
    await search
    await runtime.warm(manualMatch(Array.from({ length: 51 }, (_, i) => 501 + i)))
    assert.deepEqual(pages, [10, 1, 1])
    clock.advance(60_000)
    await runtime.warm(manualMatch(Array.from({ length: 51 }, (_, i) => 601 + i)))
    assert.deepEqual(pages, [10, 1, 1, 2])
  }
})

test('a queued metadata request observes exhaustion reported during its pacing wait', async () => {
  for (const reset of [80, undefined]) {
    const time = timeline()
    const starts: number[] = []
    const runtime = createAniList({
      now: time.now,
      sleep: time.sleep,
      fetch: async (_url, init) => {
        const { pages: batch } = parseGraphQL(init)
        starts.push(time.now())
        return mediaResponse(batch, quotaHeaders(starts.length === 2 ? 0 : 11, reset))
      },
    })
    await runtime.warm(manualMatch(Array.from({ length: 500 }, (_, i) => i + 1)))
    const next = runtime.warm(manualMatch([501]))
    await time.settle()
    await runtime.search('Last')
    await time.run()
    await next
    assert.deepEqual(starts, [10_000, 10_000, reset === undefined ? 70_000 : 80_000])
  }
})

test('after a 429, interactive searches wait out Retry-After behind the paced queue instead of skipping it', async t => {
  const delay = manualDelay()
  const starts: Array<[string, number]> = []
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: delay.now,
    sleep: delay.sleep,
    fetch: async (_url, init) => {
      const { pages: batch } = parseGraphQL(init)
      starts.push([batch.length ? 'batch' : 'search', delay.now()])
      if (starts.length === 2) return new Response('', { status: 429, headers: { 'Retry-After': '5' } })
      return mediaResponse(batch, quotaHeaders(60))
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
      const { pages: batch } = parseGraphQL(init)
      starts.push([batch.length ? 'batch' : 'search', time.now()])
      if (starts.length === 2) return new Response('', { status: 429, headers: { 'Retry-After': '5' } })
      return mediaResponse(batch, quotaHeaders(60))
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
      const { pages: batch } = parseGraphQL(init)
      starts.push([batch.length ? 'batch' : 'search', time.now()])
      if (starts.length === 2) return new Response('', { status: 429, headers: { 'Retry-After': '5' } })
      return mediaResponse(batch, quotaHeaders(60))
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
      const { pages: batch } = parseGraphQL(init)
      starts.push(clock.now())
      if (starts.length === 2) return new Response('', { status: 429, headers: quotaHeaders(0, 25) })
      return mediaResponse(batch, quotaHeaders(60))
    },
  })
  await runtime.warm(manualMatch([1]))
  assert.equal((await runtime.search('Show'))[0]?.id, 1)
  assert.deepEqual(starts, [10_000, 10_000, 25_000])
})

test('a 429 waits its Retry-After when this machine’s clock is behind AniList’s', async t => {
  const clock = clockFixture()
  const starts: number[] = []
  const anilistTime = () => (clock.now() + 60 * 60_000) / 1000
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      starts.push(clock.now())
      if (starts.length === 1)
        return new Response('', {
          status: 429,
          headers: { ...quotaHeaders(0, anilistTime() + 30), 'Retry-After': '30' },
        })
      return mediaResponse(parseGraphQL(init).pages, quotaHeaders(60))
    },
  })
  await runtime.warm(manualMatch([1]))
  assert.deepEqual(starts, [10_000, 41_000])
})

test('a system clock set back holds no request longer than its pacing or its Retry-After', async t => {
  const HOUR = 60 * 60_000
  const clock = clockFixture(3 * HOUR)
  let limited = false
  const { runtime } = testAniListRuntime(t, {
    cacheFile: null,
    now: clock.now,
    sleep: clock.sleep,
    fetch: async (_url, init) => {
      const { pages: batch } = parseGraphQL(init)
      if (!limited) return mediaResponse(batch, {})
      limited = false
      clock.advance(-HOUR)
      return new Response('', { status: 429, headers: { ...quotaHeaders(0), 'Retry-After': '30' } })
    },
  })
  await runtime.warm(manualMatch([1]))
  clock.advance(-HOUR)
  await runtime.warm(manualMatch([2]))
  assert.deepEqual(clock.pauses, [2100])

  limited = true
  await runtime.warm(manualMatch([3]))
  assert.deepEqual(clock.pauses, [2100, 2100, 31_000])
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
  await runtime.search('Title 0')
  await runtime.search('Title 100')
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
