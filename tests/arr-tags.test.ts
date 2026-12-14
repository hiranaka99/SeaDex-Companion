import assert from 'node:assert/strict'
import { test } from 'node:test'
import { removeArrTags, syncArrTags, titleTagState } from '../server/arr-tags.js'
import { applyConfigUpdate, DEFAULT_CONFIG } from '../server/config.js'
import type { Config, JsonObject, LocalItem, ResultItem } from '../server/types.js'
import { seasonResult, type SeasonFields } from './support/results.js'

const hash = 'a'.repeat(40)
function season(status: ResultItem['status'], changes: SeasonFields = {}): ResultItem {
  return seasonResult({
    key: `row-${Math.random()}`,
    group_id: 1,
    arr: 'Sonarr',
    title: 'Show',
    season: 1,
    status,
    match_status: 'matched',
    have: ['Old'],
    local_size: 0,
    best_group: 'Best',
    best_size: 0,
    url: null,
    notes: null,
    image: null,
    banner: null,
    anilist_id: 1,
    arr_url: null,
    releases:
      status === 'missing' || status === 'uncovered'
        ? []
        : [
            {
              kind: 'best',
              releaseGroup: 'Best',
              tracker: 'Nyaa',
              quality: '',
              tags: [],
              size: 0,
              info_hashes: [hash],
              torrent_available: true,
            },
          ],
    ...(status === 'best' ? { have: ['Best'] } : {}),
    ...changes,
  })
}

test('a title carries one status: review first, then upgradable, best, and not on SeaDex', () => {
  assert.equal(titleTagState([]), null)
  assert.equal(titleTagState([season('best'), season('best', { season: 2 })]), 'best')
  assert.equal(titleTagState([season('best'), season('upgrade', { season: 2 })]), 'upgrade')
  assert.equal(titleTagState([season('partial', { upgrade_available: true })]), 'upgrade')
  assert.equal(titleTagState([season('missing'), season('missing', { season: 2 })]), 'unlisted')
  assert.equal(
    titleTagState([season('upgrade'), season('missing', { match_status: 'unmatched', anilist_id: null })]),
    'review',
    'No other status is trustworthy before the match is confirmed',
  )
  assert.equal(
    titleTagState([season('best'), season('missing', { season: 2 })]),
    null,
    'A partly listed title has no single status',
  )
  // A season excluded from upgrades neither makes the title upgradable nor keeps it from being best.
  assert.equal(titleTagState([season('best'), season('upgrade', { season: 2, excluded: true })]), 'best')
  assert.equal(titleTagState([season('upgrade', { excluded: true })]), null)
  assert.equal(titleTagState([season('upgrade', { parts: [{ ignored: true }] })]), null)
})

test('a season whose upgrade is only in an ignored cour is tagged as before, whatever the library reads', () => {
  const cour = (part: string) => ({ ...season('upgrade').releases[0], part })
  // Cour 1 is held, and Cour 2's upgrade is ignored: the library reads the season Best owned.
  const ignoredCour = season('upgrade', {
    releases: [cour('Cour 1'), cour('Cour 2')],
    precise_part_ownership: true,
    parts: [
      { key: 'Cour 1', settled: true, holders: ['Best'] },
      { key: 'Cour 2', ignored: true },
    ],
  })
  assert.equal(titleTagState([ignoredCour]), null)
  // Cour 2 is not on SeaDex, and Cour 1's upgrade is ignored: the library reads the season Not on SeaDex.
  const ignoredBesideUnlisted = season('partial', {
    upgrade_available: true,
    releases: [cour('Cour 1')],
    parts: [
      { key: 'Cour 1', ignored: true },
      { key: 'Cour 2', outcome: 'not_listed' },
    ],
  })
  assert.equal(titleTagState([ignoredBesideUnlisted]), null)
})

test('a title is not on SeaDex when every season reads Not on SeaDex in the library', () => {
  const noReleases = (changes: SeasonFields = {}) =>
    season('uncovered', { parts: [{ outcome: 'no_releases' }], ...changes })
  assert.equal(
    titleTagState([noReleases(), noReleases({ season: 2 })]),
    'unlisted',
    'SeaDex entries that list no releases offer nothing',
  )
  assert.equal(titleTagState([season('missing'), noReleases({ season: 2 })]), 'unlisted')
  assert.equal(
    titleTagState([season('uncovered', { parts: [{ outcome: 'private_only' }] })]),
    null,
    'Releases on private trackers only are still on SeaDex',
  )
  assert.equal(
    titleTagState([season('uncovered', { parts: [{ outcome: 'outside_preferences' }] })]),
    null,
    'Releases outside the preferences are still on SeaDex',
  )
})

interface Call {
  method: string
  route: string
  body?: JsonObject
}
function serve(tags: Record<string, JsonObject[]>, calls: Call[], titles: Record<string, JsonObject[]> = {}) {
  let nextTagId = 70
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method || 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as JsonObject) : undefined
    calls.push({ method, route: `${url.host}${url.pathname}`, ...(body ? { body } : {}) })
    if (url.pathname === '/api') return Response.json({ current: 'v3' })
    if (url.pathname.endsWith('/tag') && method === 'GET') return Response.json(tags[url.host] || [])
    if (url.pathname.endsWith('/tag') && method === 'POST')
      return Response.json({ id: nextTagId++, label: body!.label })
    if (url.pathname.endsWith('/editor') && method === 'PUT') return new Response('[]', { status: 202 })
    if (method === 'GET' && (url.pathname.endsWith('/series') || url.pathname.endsWith('/movie')))
      return Response.json(titles[url.host] || [])
    return new Response('not found', { status: 404 })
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
  radarr_url: 'http://radarr',
  radarr_key: 'key',
  arr_tags_enabled: true,
  ...changes,
})
const show = (id: number, tags: number[] = []): LocalItem => ({
  arr: 'Sonarr',
  id,
  title: `Show ${id}`,
  tags,
  seasons: {},
})
const forShow = (id: number, result: ResultItem): ResultItem => ({
  ...result,
  key: `Sonarr:${id}:${result.season}`,
  library_key: `Sonarr:item${id}`,
})
const writes = (calls: Call[]) =>
  calls.filter(call => call.method !== 'GET').map(call => [call.method, call.route, call.body])

test('nothing is read or written while status tags are off', async () => {
  const calls: Call[] = []
  await withFetch(serve({}, calls), () =>
    syncArrTags(config({ arr_tags_enabled: false }), {
      items: [show(1)],
      outOfScope: [],
      results: [forShow(1, season('best'))],
      sourceErrors: {},
    }),
  )
  assert.deepEqual(calls, [])
})

test('tags follow the scan: missing ones are added, outdated ones removed, and only where needed', async () => {
  const calls: Call[] = []
  const tags = {
    sonarr: [
      { id: 5, label: 'seadex-best' },
      { id: 6, label: 'seadex-unlisted' },
      { id: 9, label: 'mine' },
    ],
  }
  const items = [show(1), show(2, [5, 9]), show(3, [6]), show(4, [5]), show(5, [9])]
  const results = [
    forShow(1, season('best')),
    forShow(2, season('upgrade')), // was best, now upgradable
    forShow(3, season('missing')), // already tagged as unlisted
    forShow(4, season('best')), // already tagged as best
    forShow(5, season('missing', { match_status: 'unmatched', anilist_id: null })),
  ]
  await withFetch(serve(tags, calls), () =>
    syncArrTags(config(), {
      items,
      outOfScope: [
        { instance: 'sonarr', id: 8, tags: [5] },
        { instance: 'sonarr', id: 9, tags: [9] },
      ],
      results,
      sourceErrors: {},
    }),
  )
  assert.deepEqual(writes(calls), [
    ['PUT', 'sonarr/api/v3/series/editor', { seriesIds: [1], tags: [5], applyTags: 'add' }],
    // The title that is no longer best, and the one the library scope now leaves out.
    ['PUT', 'sonarr/api/v3/series/editor', { seriesIds: [2, 8], tags: [5], applyTags: 'remove' }],
    ['POST', 'sonarr/api/v3/tag', { label: 'seadex-upgradable' }],
    ['PUT', 'sonarr/api/v3/series/editor', { seriesIds: [2], tags: [70], applyTags: 'add' }],
    ['POST', 'sonarr/api/v3/tag', { label: 'seadex-review' }],
    ['PUT', 'sonarr/api/v3/series/editor', { seriesIds: [5], tags: [71], applyTags: 'add' }],
  ])
  assert.equal(
    calls.some(call => JSON.stringify(call.body || {}).includes('"tags":[9]')),
    false,
    'A tag the person made is never touched',
  )
  assert.equal(
    calls.some(call => call.route.startsWith('radarr')),
    false,
    'An instance with no scanned titles is left alone',
  )
})

test('a renamed or skipped tag is honoured, and movies use the movie editor', async () => {
  const calls: Call[] = []
  const movie: LocalItem = { arr: 'Radarr', id: 3, title: 'Movie', tags: [], seasons: {} }
  const result: ResultItem = {
    ...season('best', { arr: 'Radarr', season: 0 }),
    key: 'Radarr:3:0',
    library_key: 'Radarr:item3',
  }
  const settings = applyConfigUpdate(config(), {
    arr_tag_best: 'Top-Release',
    arr_tag_upgrade: '',
    arr_tag_unlisted: '',
    arr_tag_review: '',
  })
  assert.equal(settings.arr_tag_best, 'top-release')
  await withFetch(serve({}, calls), () =>
    syncArrTags(settings, {
      items: [movie, show(1)],
      outOfScope: [],
      results: [result, forShow(1, season('upgrade'))],
      sourceErrors: {},
    }),
  )
  assert.deepEqual(
    writes(calls),
    [
      ['POST', 'radarr/api/v3/tag', { label: 'top-release' }],
      ['PUT', 'radarr/api/v3/movie/editor', { movieIds: [3], tags: [70], applyTags: 'add' }],
    ],
    'The upgradable series gets no tag because that tag has no name',
  )
})

test('tag names are validated and must differ', () => {
  assert.throws(
    () => applyConfigUpdate(DEFAULT_CONFIG, { arr_tag_best: 'has space' }),
    /lowercase letters, digits, and hyphens/,
  )
  assert.throws(
    () => applyConfigUpdate(DEFAULT_CONFIG, { arr_tag_best: 'same', arr_tag_upgrade: 'same' }),
    /different name/,
  )
  assert.throws(
    () =>
      applyConfigUpdate(DEFAULT_CONFIG, {
        arr_tags_enabled: true,
        arr_tag_best: '',
        arr_tag_upgrade: '',
        arr_tag_unlisted: '',
        arr_tag_review: '',
      }),
    /at least one tag name/,
  )
  assert.equal(
    DEFAULT_CONFIG.arr_tags_enabled,
    false,
    'Nothing is written to Sonarr or Radarr unless the person turns it on',
  )
})

test('an instance that failed its scan or rejects a write does not stop the others', async () => {
  const calls: Call[] = []
  const base = serve({}, calls)
  const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.host === 'sonarr' && url.pathname.endsWith('/editor')) {
      calls.push({ method: 'PUT', route: 'sonarr/rejected' })
      return new Response('nope', { status: 500 })
    }
    return base(input, init)
  }) as typeof fetch
  const movie: LocalItem = { arr: 'Radarr', id: 3, title: 'Movie', tags: [], seasons: {} }
  const movieResult: ResultItem = {
    ...season('best', { arr: 'Radarr', season: 0 }),
    key: 'Radarr:3:0',
    library_key: 'Radarr:item3',
  }
  await withFetch(flaky, () =>
    syncArrTags(config(), {
      items: [show(1), movie],
      outOfScope: [],
      results: [forShow(1, season('best')), movieResult],
      sourceErrors: {},
    }),
  )
  assert.equal(
    calls.some(call => call.route === 'radarr/api/v3/movie/editor'),
    true,
    'Radarr is still tagged after Sonarr rejected its write',
  )
  calls.length = 0
  await withFetch(serve({}, calls), () =>
    syncArrTags(config(), {
      items: [show(1), movie],
      outOfScope: [],
      results: [forShow(1, season('best')), movieResult],
      sourceErrors: { Sonarr: 'HTTP 503' },
    }),
  )
  assert.equal(
    calls.some(call => call.route.startsWith('sonarr')),
    false,
    'Titles of a failed source keep their tags until it scans again',
  )
  const cancelled = (async () => {
    throw new DOMException('Scan cancelled', 'AbortError')
  }) as unknown as typeof fetch
  await assert.rejects(
    () =>
      withFetch(cancelled, () =>
        syncArrTags(config(), {
          items: [show(1)],
          outOfScope: [],
          results: [forShow(1, season('best'))],
          sourceErrors: {},
        }),
      ),
    /Scan cancelled/,
  )
})

test('removing the tags clears them from every title and nothing else', async () => {
  const calls: Call[] = []
  const tags = {
    sonarr: [
      { id: 5, label: 'seadex-best' },
      { id: 6, label: 'seadex-upgradable' },
      { id: 9, label: 'mine' },
    ],
    radarr: [{ id: 2, label: 'unrelated' }],
  }
  const titles = {
    sonarr: [
      { id: 1, tags: [5, 9] },
      { id: 2, tags: [6] },
      { id: 3, tags: [9] },
      { id: 4, tags: [5] },
    ],
    radarr: [{ id: 1, tags: [2] }],
  }
  const outcome = await withFetch(serve(tags, calls, titles), () => removeArrTags(config({ arr_tags_enabled: false })))
  assert.deepEqual(outcome, { removed: 3, errors: {} })
  assert.deepEqual(writes(calls), [
    ['PUT', 'sonarr/api/v3/series/editor', { seriesIds: [1, 4], tags: [5], applyTags: 'remove' }],
    ['PUT', 'sonarr/api/v3/series/editor', { seriesIds: [2], tags: [6], applyTags: 'remove' }],
  ])
  const failing = (async () => new Response('down', { status: 503 })) as unknown as typeof fetch
  const failed = await withFetch(failing, () => removeArrTags(config()))
  assert.deepEqual(Object.keys(failed.errors).sort(), ['Radarr', 'Sonarr'])
})

test("a scan's tag sync reuses the tags the scan loaded instead of reading them again", async () => {
  const calls: Call[] = []
  const movie: LocalItem = { arr: 'Radarr', id: 3, title: 'Movie', tags: [], seasons: {} }
  const movieResult: ResultItem = {
    ...season('best', { arr: 'Radarr', season: 0 }),
    key: 'Radarr:3:0',
    library_key: 'Radarr:item3',
  }
  await withFetch(serve({ radarr: [{ id: 4, label: 'seadex-best' }] }, calls), () =>
    syncArrTags(config(), {
      items: [show(1), show(2, [5]), movie],
      outOfScope: [],
      results: [forShow(1, season('best')), forShow(2, season('upgrade')), movieResult],
      sourceErrors: {},
      tags: { sonarr: new Map([['seadex-best', 5]]) },
    }),
  )
  assert.equal(
    calls.some(call => call.method === 'GET' && call.route === 'sonarr/api/v3/tag'),
    false,
    'Sonarr, whose tags the scan loaded, is not asked for them again',
  )
  assert.equal(
    calls.filter(call => call.method === 'GET' && call.route === 'radarr/api/v3/tag').length,
    1,
    'Radarr, whose tags the scan did not load, is asked once',
  )
  assert.deepEqual(
    writes(calls).filter(([, route]) => String(route).startsWith('sonarr')),
    [
      ['PUT', 'sonarr/api/v3/series/editor', { seriesIds: [1], tags: [5], applyTags: 'add' }],
      ['PUT', 'sonarr/api/v3/series/editor', { seriesIds: [2], tags: [5], applyTags: 'remove' }],
      ['POST', 'sonarr/api/v3/tag', { label: 'seadex-upgradable' }],
      ['PUT', 'sonarr/api/v3/series/editor', { seriesIds: [2], tags: [70], applyTags: 'add' }],
    ],
    'A tag the scan did not know of is still created',
  )
  assert.deepEqual(
    writes(calls).filter(([, route]) => String(route).startsWith('radarr')),
    [['PUT', 'radarr/api/v3/movie/editor', { movieIds: [3], tags: [4], applyTags: 'add' }]],
  )
})

/** Serves like `serve`, each request taking a moment, and records the most instances it saw waiting at once. */
function slowServe(tags: Record<string, JsonObject[]>, calls: Call[], titles: Record<string, JsonObject[]> = {}) {
  const base = serve(tags, calls, titles)
  const waiting = new Map<string, number>()
  const seen = { most: 0 }
  const handler = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const host = new URL(String(input)).host
    waiting.set(host, (waiting.get(host) || 0) + 1)
    seen.most = Math.max(seen.most, [...waiting.values()].filter(Boolean).length)
    await new Promise(resolve => setTimeout(resolve, 10))
    waiting.set(host, waiting.get(host)! - 1)
    return base(input, init)
  }) as typeof fetch
  return { handler, seen }
}

test('instances sync and remove their status tags at the same time', async () => {
  const movie: LocalItem = { arr: 'Radarr', id: 3, title: 'Movie', tags: [], seasons: {} }
  const movieResult: ResultItem = {
    ...season('best', { arr: 'Radarr', season: 0 }),
    key: 'Radarr:3:0',
    library_key: 'Radarr:item3',
  }
  const tags = { sonarr: [{ id: 5, label: 'seadex-best' }], radarr: [{ id: 4, label: 'seadex-best' }] }
  const syncing = slowServe(tags, [])
  await withFetch(syncing.handler, () =>
    syncArrTags(config(), {
      items: [show(1), movie],
      outOfScope: [],
      results: [forShow(1, season('best')), movieResult],
      sourceErrors: {},
    }),
  )
  assert.equal(syncing.seen.most, 2, 'Sonarr and Radarr are tagged together')
  const removing = slowServe(tags, [], { sonarr: [{ id: 1, tags: [5] }], radarr: [{ id: 3, tags: [4] }] })
  const outcome = await withFetch(removing.handler, () => removeArrTags(config()))
  assert.deepEqual(outcome, { removed: 2, errors: {} })
  assert.equal(removing.seen.most, 2, 'Sonarr and Radarr are cleared together')
})
