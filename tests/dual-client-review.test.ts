// Setups running qBittorrent and SABnzbd together: review, free space and connection tests ask both at once, and
// what they answer comes out in the same torrent-before-Usenet order as when they were asked one after the other.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { saveSettings } from '../server/config-service.js'
import type {
  DownloadClientAdapter,
  DownloadClients,
  SubmissionUnit,
  UnitPlan,
  UnitReview,
  UnitRow,
} from '../server/download-client-types.js'
import { downloadClients } from '../server/download-clients.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { downloadSpace } from '../server/download-space.js'
import { addDownloadRecord } from '../server/download-store.js'
import { testIntegration } from '../server/integration-tests.js'
import { testProwlarr } from '../server/prowlarr.js'
import { sabnzbdAdapter } from '../server/sabnzbd-adapter.js'
import type { ResultItem } from '../server/types.js'
import type { DownloadProtocol } from '../shared/download-contracts.js'
import { memoryDownloadClients } from './support/download-clients.js'
import {
  SAB,
  animetoshoMatch,
  baseConfig,
  installRouter,
  releaseFixture,
  resultFixture,
  type RouterState,
} from './support/download-fixtures.js'
import { testUsenetRuntime } from './support/usenet-runtime.js'

/** How long a client waits at a stage for the other one before the stage fails: only a review that never asks both. */
const MEETING_TIMEOUT_MS = 10_000

/**
 * Holds a client's call of a stage until the other client calls the same stage. A client left waiting
 * `MEETING_TIMEOUT_MS` fails the stage, since the other client was only going to be asked after it answered. `met`
 * names the stages both clients were inside at once. Once met, the torrent client answers last, so a review that
 * listed answers as they arrive would put Usenet first.
 */
function meetingPoint() {
  const waiting = new Map<string, () => void>()
  const met = new Set<string>()
  return {
    met,
    async arrive(stage: string, protocol: DownloadProtocol): Promise<void> {
      const other = waiting.get(stage)
      if (other) {
        waiting.delete(stage)
        met.add(stage)
        other()
      } else {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            waiting.delete(stage)
            reject(new Error(`the ${protocol} client waited at ${stage} for the other client, which never came`))
          }, MEETING_TIMEOUT_MS)
          waiting.set(stage, () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      if (protocol === 'torrent') await delay(20)
    },
  }
}

/** The clients, each stage of which waits at `meeting` before it runs. */
function meetingClients(clients: DownloadClients, meeting: ReturnType<typeof meetingPoint>): DownloadClients {
  const wrap = (client: DownloadClientAdapter): DownloadClientAdapter => {
    const arrive = (stage: string) => meeting.arrive(stage, client.protocol)
    return {
      ...client,
      async planUnits(rows, review) {
        await arrive('planUnits')
        const plan = await client.planUnits(rows, review)
        return {
          sources: row => plan.sources(row),
          async units(planning) {
            await arrive('units')
            return await plan.units(planning)
          },
        }
      },
      async presence(records, sources) {
        await arrive('presence')
        return await client.presence(records, sources)
      },
      async unknownCategories(categories) {
        await arrive('unknownCategories')
        return (await client.unknownCategories?.(categories)) ?? null
      },
      async diskChecks(units, presence) {
        await arrive('diskChecks')
        return await client.diskChecks(units, presence)
      },
      async freeSpace(categories) {
        await arrive('freeSpace')
        return await client.freeSpace(categories)
      },
    }
  }
  return { torrent: wrap(clients.torrent), usenet: wrap(clients.usenet) }
}

/** A test client planning one unit per row, except that it blocks every row of a title ending in `-held`. */
function planner(protocol: DownloadProtocol) {
  return (rows: UnitRow[], review: UnitReview): UnitPlan => ({
    sources: row => [`${protocol}:${row.key}`],
    units: async () =>
      rows.flatMap((row): SubmissionUnit[] => {
        if (row.key.endsWith('-held')) {
          review.blocks.add(row, 'no_torrent', `(${protocol})`)
          return []
        }
        return [
          {
            unit_id: `${protocol}:${row.key}`,
            protocol,
            client: protocol === 'torrent' ? 'qbittorrent' : 'sabnzbd',
            source_hash: `${protocol}:${row.key}`,
            category: row.category,
            status: 'new',
            whole_source: true,
            scope_expanded: false,
            size_bytes: 100,
            approximate: false,
            labels: [row.label],
            selections: [{ key: row.key, release: row.release }],
            requiresAck: false,
            send: {},
          },
        ]
      }),
  })
}

const reviewResults = ['t-1', 't-held', 'u-1', 'u-held'].map(key =>
  resultFixture([releaseFixture()], { key, title: key }),
) as unknown as ResultItem[]
// Usenet rows come first, so the order of the review cannot come from the selections.
const reviewSelections = [
  { key: 'u-1', release: 0, protocol: 'usenet' as const },
  { key: 'u-held', release: 0, protocol: 'usenet' as const },
  { key: 't-1', release: 0, protocol: 'torrent' as const },
  { key: 't-held', release: 0, protocol: 'torrent' as const },
]

async function dualReview(meeting?: ReturnType<typeof meetingPoint>) {
  const config = baseConfig()
  const memory = memoryDownloadClients({
    config,
    torrent: { planUnits: planner('torrent'), freeBytes: 1000 },
    usenet: { planUnits: planner('usenet'), freeBytes: 2000 },
  })
  const clients = meeting ? meetingClients(memory.clients, meeting) : memory.clients
  const { review } = await buildDownloadPlan(config, reviewSelections, {
    kind: 'bulk',
    results: reviewResults,
    clients,
  })
  // Every review stores a plan of its own, and its whole seconds left depend on when it is built.
  const { plan_id: _planId, expires_in: _expiresIn, ...shown } = review
  return shown
}

test('a dual-client review asks both clients at once at every stage and lists torrents before Usenet', async () => {
  const restore = installRouter({ calls: [] })
  try {
    const meeting = meetingPoint()
    const review = await dualReview(meeting)
    assert.deepEqual(
      [...meeting.met].sort(),
      ['diskChecks', 'planUnits', 'presence', 'units', 'unknownCategories'],
      'every review stage has both clients working at once',
    )
    assert.deepEqual(
      review.units.map(unit => unit.unit_id),
      ['torrent:t-1', 'usenet:u-1'],
    )
    assert.deepEqual(
      review.blocked.map(row => [row.key, row.reason.endsWith(`(${row.key.startsWith('t') ? 'torrent' : 'usenet'})`)]),
      [
        ['t-held', true],
        ['u-held', true],
      ],
    )
    assert.deepEqual(
      review.disk_space.map(check => [check.client, check.free_bytes]),
      [
        ['qbittorrent', 1000],
        ['sabnzbd', 2000],
      ],
    )

    // Asked one after the other, the clients give the very same review.
    assert.deepEqual(review, await dualReview())
  } finally {
    restore()
  }
})

test('a review that fails in both clients reports the torrent client failure, as when asked one after the other', async () => {
  const restore = installRouter({ calls: [] })
  try {
    const config = baseConfig()
    const memory = memoryDownloadClients({
      config,
      torrent: {
        planUnits: async () => {
          await delay(20)
          throw new Error('torrent planning failed')
        },
      },
      usenet: {
        planUnits: () => {
          throw new Error('usenet planning failed')
        },
      },
    })
    await assert.rejects(
      buildDownloadPlan(config, reviewSelections, { kind: 'bulk', results: reviewResults, clients: memory.clients }),
      /torrent planning failed/,
    )
  } finally {
    restore()
  }
})

test('free space is read from both clients at once and listed torrent client first', async () => {
  const meeting = meetingPoint()
  const memory = memoryDownloadClients({ torrent: { freeBytes: 100 }, usenet: { freeBytes: 200 } })
  const locations = await downloadSpace(
    { ...baseConfig(), sonarr_url: 'http://sonarr.test', sonarr_key: 'key' },
    meetingClients(memory.clients, meeting),
  )
  assert.deepEqual([...meeting.met], ['freeSpace'])
  assert.deepEqual(locations, [
    { client: 'qbittorrent', label: 'qBittorrent storage', free_bytes: 100 },
    { client: 'sabnzbd', label: 'SABnzbd storage', free_bytes: 200 },
  ])
})

const sabQueueCalls = (state: RouterState) =>
  state.calls.filter(
    call => call.startsWith(`GET ${SAB}`) && new URL(call.slice(4)).searchParams.get('mode') === 'queue',
  )

test('a SABnzbd review sizes against the free space its queue read reported, without asking again', async () => {
  const state: RouterState = {
    calls: [],
    animetosho: animetoshoMatch,
    sabQueue: [],
    sabDisk: { diskspace1: '12.5', diskspace2: '34.5' },
  }
  const restore = installRouter(state)
  try {
    const config = baseConfig()
    // An earlier acquisition whose job SABnzbd no longer holds: review reads the queue for it, and sends again.
    addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: sabnzbdAdapter(config).endpointId,
      state: 'accepted',
      native_id: 'nzo-gone',
      source_hash: 'a'.repeat(40),
      category: 'sonarr-anime',
      labels: ['Show'],
      rows: [],
    })
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const { review } = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'usenet' }], {
      kind: 'single',
      results,
      clients: downloadClients(config),
    })
    assert.equal(review.units[0]?.status, 'new')
    assert.deepEqual(
      review.disk_space.map(check => [check.label, check.free_bytes]),
      [
        ['SABnzbd incomplete folder', 12_500_000_000],
        ['SABnzbd completed folder', 34_500_000_000],
      ],
    )
    const queueReads = sabQueueCalls(state)
    assert.equal(queueReads.length, 1, `one queue read, not a second one for disk space: ${queueReads.join(', ')}`)
    assert.ok(queueReads[0].includes('nzo_ids=nzo-gone'))
  } finally {
    restore()
  }
})

test('SABnzbd categories are read once for a while, again for a category not seen, and again after a settings change', async () => {
  const state: RouterState = { calls: [], sabCategories: ['*', 'sonarr-anime'] }
  const restore = installRouter(state)
  try {
    const config = baseConfig()
    const categoryReads = () => state.calls.filter(call => call.includes('mode=get_cats')).length
    const adapter = sabnzbdAdapter(config)
    assert.deepEqual(await adapter.unknownCategories?.(['sonarr-anime']), [])
    assert.deepEqual(await sabnzbdAdapter(config).unknownCategories?.(['sonarr-anime']), [])
    assert.equal(categoryReads(), 1, 'a second review soon after reuses the category list')

    // A category missing from the list read earlier is looked up again: the user may just have created it.
    state.sabCategories = ['*', 'sonarr-anime', 'radarr-anime']
    assert.deepEqual(await adapter.unknownCategories?.(['radarr-anime']), [])
    assert.equal(categoryReads(), 2)
    assert.deepEqual(await adapter.unknownCategories?.(['missing']), ['missing'])
    assert.equal(categoryReads(), 3, 'a missing category is always confirmed by a fresh read')

    // Changing settings forgets the list, even for a category it held.
    state.sabCategories = ['*']
    saveSettings({})
    assert.deepEqual(await adapter.unknownCategories?.(['sonarr-anime']), ['sonarr-anime'])
    assert.equal(categoryReads(), 4)
  } finally {
    restore()
  }
})

/**
 * A fetch holding every request until `expected` are in flight together, or 250 ms pass, then answering with
 * `answer`. `peak` is the most requests that were in flight at once.
 */
function gatheringFetch(expected: number, answer: (url: URL) => Response) {
  let inFlight = 0
  let release!: () => void
  const gathered = new Promise<void>(resolve => {
    release = resolve
  })
  const timer = setTimeout(() => release(), 250)
  const state = {
    peak: 0,
    fetchImpl: (async (input: RequestInfo | URL) => {
      inFlight += 1
      state.peak = Math.max(state.peak, inFlight)
      if (inFlight >= expected) {
        clearTimeout(timer)
        release()
      }
      await gathered
      inFlight -= 1
      return answer(new URL(String(input)))
    }) as typeof fetch,
  }
  return state
}

test('the SABnzbd connection test sends its version, key and category reads at once and reports as before', async () => {
  const original = globalThis.fetch
  const sab = gatheringFetch(3, url => {
    const mode = url.searchParams.get('mode')
    if (mode === 'version') return Response.json({ version: '4.3.0' })
    if (mode === 'get_cats') return Response.json({ categories: ['*', 'sonarr-anime', 'radarr-anime'] })
    return Response.json({ queue: { paused_all: false, slots: [] } })
  })
  globalThis.fetch = sab.fetchImpl
  try {
    assert.equal(await testIntegration(baseConfig(), 'sabnzbd'), 'Connected to SABnzbd 4.3.0')
    assert.equal(sab.peak, 3, 'version, key and category reads are in flight together')
  } finally {
    globalThis.fetch = original
  }

  // A rejected key is still the failure reported, though the category read found a category missing.
  const rejected = gatheringFetch(3, url => {
    const mode = url.searchParams.get('mode')
    if (mode === 'version') return Response.json({ version: '4.3.0' })
    if (mode === 'get_cats') return Response.json({ categories: ['*'] })
    return Response.json({ error: 'API Key Incorrect' })
  })
  globalThis.fetch = rejected.fetchImpl
  try {
    await assert.rejects(testIntegration(baseConfig(), 'sabnzbd'), /full API key/)
  } finally {
    globalThis.fetch = original
  }
})

test('the SABnzbd connection test reports each failing read in the words it used before the reads ran at once', async () => {
  const original = globalThis.fetch
  const cases: [string, (mode: string | null) => Response, string | RegExp][] = [
    [
      'an unreachable server',
      mode => {
        if (mode === 'version') throw new TypeError('fetch failed')
        if (mode === 'get_cats') throw new TypeError('fetch failed')
        return Response.json({ queue: { slots: [] } })
      },
      /Could not reach SABnzbd: /,
    ],
    [
      'a failed version check, though the category read failed too',
      mode => {
        if (mode === 'version') return Response.json({}, { status: 503 })
        if (mode === 'get_cats') return Response.json({}, { status: 503 })
        return Response.json({ queue: { slots: [] } })
      },
      'SABnzbd version check failed (HTTP 503)',
    ],
    [
      'a failed key check',
      mode => {
        if (mode === 'version') return Response.json({ version: '4.3.0' })
        if (mode === 'get_cats') return Response.json({ categories: ['*', 'sonarr-anime', 'radarr-anime'] })
        return Response.json({}, { status: 500 })
      },
      'SABnzbd API key check failed (HTTP 500)',
    ],
    [
      'a category list answered with an error',
      mode => {
        if (mode === 'version') return Response.json({ version: '4.3.0' })
        if (mode === 'get_cats') return new Response('busy', { status: 500 })
        return Response.json({ queue: { slots: [] } })
      },
      'Connected to SABnzbd 4.3.0, but its category list could not be read to check the configured categories',
    ],
    [
      'a category list that could not be reached',
      mode => {
        if (mode === 'version') return Response.json({ version: '4.3.0' })
        if (mode === 'get_cats') throw new TypeError('fetch failed')
        return Response.json({ queue: { slots: [] } })
      },
      'Connected to SABnzbd 4.3.0, but its category list could not be read to check the configured categories',
    ],
    [
      'a missing category',
      mode => {
        if (mode === 'version') return Response.json({ version: '4.3.0' })
        if (mode === 'get_cats') return Response.json({ categories: ['*', 'sonarr-anime'] })
        return Response.json({ queue: { slots: [] } })
      },
      /Connected to SABnzbd 4.3.0, but it has no category named "radarr-anime"/,
    ],
  ]
  try {
    for (const [name, answer, message] of cases) {
      globalThis.fetch = async (input: RequestInfo | URL) => answer(new URL(String(input)).searchParams.get('mode'))
      await assert.rejects(testIntegration(baseConfig(), 'sabnzbd'), { message }, name)
    }
  } finally {
    globalThis.fetch = original
  }
})

test('the Prowlarr connection test reads its status and indexers at once and reports as before', async t => {
  testUsenetRuntime(t)
  const prowlarr = gatheringFetch(2, url =>
    url.pathname === '/api/v1/system/status'
      ? Response.json({ appName: 'Prowlarr', version: '1.30.2' })
      : Response.json([
          { id: 1, name: 'AnimeBytes', protocol: 'torrent', privacy: 'private', enable: true },
          { id: 2, name: 'Geek', protocol: 'usenet', privacy: 'private', enable: true },
        ]),
  )
  assert.equal(
    await testProwlarr({ baseUrl: 'http://prowlarr.test:9696', apiKey: 'key' }, prowlarr.fetchImpl),
    'Connected to Prowlarr 1.30.2 · 1 Usenet indexer, 1 private torrent indexer',
  )
  assert.equal(prowlarr.peak, 2, 'status and indexer reads are in flight together')

  // A URL that does not answer like Prowlarr is still the failure reported.
  const wrong = gatheringFetch(2, url =>
    url.pathname === '/api/v1/system/status' ? Response.json({ hello: 'world' }) : Response.json([]),
  )
  await assert.rejects(
    testProwlarr({ baseUrl: 'http://other.test', apiKey: 'key' }, wrong.fetchImpl),
    /did not answer like Prowlarr/,
  )
})
