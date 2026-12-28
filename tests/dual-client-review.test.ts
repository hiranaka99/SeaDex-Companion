import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import type {
  DownloadClientAdapter,
  DownloadClients,
  SubmissionUnit,
  UnitPlan,
  UnitReview,
  UnitRow,
} from '../server/download-client-types.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { downloadSpace } from '../server/download-space.js'
import { testIntegration } from '../server/integration-tests.js'
import { testProwlarr } from '../server/prowlarr.js'
import type { DownloadProtocol } from '../shared/download-contracts.js'
import { memoryDownloadClients } from './support/download-clients.js'
import { baseConfig, installRouter, releaseFixture, resultFixture } from './support/download-fixtures.js'
import { testUsenetRuntime } from './support/usenet-runtime.js'

const MEETING_TIMEOUT_MS = 10_000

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
      async diskChecks(units) {
        await arrive('diskChecks')
        return await client.diskChecks(units)
      },
      async freeSpace(categories) {
        await arrive('freeSpace')
        return await client.freeSpace(categories)
      },
    }
  }
  return { torrent: wrap(clients.torrent), usenet: wrap(clients.usenet) }
}

function planner(protocol: DownloadProtocol) {
  return (rows: UnitRow[], review: UnitReview): UnitPlan => ({
    sources: row => [{ id: `${protocol}:${row.key}`, releases: [] }],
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
)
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
  const { plan_id: _planId, ...shown } = review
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
        ['u-held', true],
        ['t-held', true],
      ],
    )
    assert.deepEqual(
      review.disk_space.map(check => [check.client, check.free_bytes]),
      [
        ['qbittorrent', 1000],
        ['sabnzbd', 2000],
      ],
    )

    assert.deepEqual(review, await dualReview())
  } finally {
    restore()
  }
})

test('a review that fails in both clients reports the torrent client failure', async () => {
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

type SabAnswer = () => Response
const unreachable: SabAnswer = () => {
  throw new TypeError('fetch failed')
}
const sabStatus =
  (status: number): SabAnswer =>
  () =>
    Response.json({}, { status })
const SAB_ANSWERS: Record<string, SabAnswer> = {
  version: () => Response.json({ version: '4.3.0' }),
  get_cats: () => Response.json({ categories: ['*', 'sonarr-anime', 'radarr-anime'] }),
  queue: () => Response.json({ queue: { paused_all: false, slots: [] } }),
}
const sabAnswer = (url: URL, changed: Record<string, SabAnswer> = {}) =>
  ({ ...SAB_ANSWERS, ...changed })[url.searchParams.get('mode')!]()

test('the SABnzbd connection test sends its version, key and category reads at once', async t => {
  const sab = gatheringFetch(3, url => sabAnswer(url))
  t.mock.method(globalThis, 'fetch', sab.fetchImpl)
  assert.equal(await testIntegration(baseConfig(), 'sabnzbd'), 'Connected to SABnzbd 4.3.0')
  assert.equal(sab.peak, 3, 'version, key and category reads are in flight together')
})

test('the SABnzbd connection test names the read that failed', async t => {
  const unread =
    'Connected to SABnzbd 4.3.0, but its category list could not be read to check the configured categories'
  const cases: [name: string, changed: Record<string, SabAnswer>, message: string | RegExp][] = [
    ['an unreachable server', { version: unreachable, get_cats: unreachable }, /Could not reach SABnzbd: /],
    [
      'a failed version check, though the category read failed too',
      { version: sabStatus(503), get_cats: sabStatus(503) },
      'SABnzbd version check failed (HTTP 503)',
    ],
    ['a failed key check', { queue: sabStatus(500) }, 'SABnzbd API key check failed (HTTP 500)'],
    [
      'a refused key, though the configured categories are missing too',
      {
        queue: () => new Response('API Key Incorrect', { status: 403 }),
        get_cats: () => Response.json({ categories: ['*'] }),
      },
      /full API key/,
    ],
    ['a category list answered with an error', { get_cats: sabStatus(500) }, unread],
    ['a category list that could not be reached', { get_cats: unreachable }, unread],
    [
      'a missing category',
      { get_cats: () => Response.json({ categories: ['*', 'sonarr-anime'] }) },
      /Connected to SABnzbd 4.3.0, but it has no category named "radarr-anime"/,
    ],
  ]
  let answers: Record<string, SabAnswer> = {}
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => sabAnswer(new URL(String(input)), answers))
  for (const [name, changed, message] of cases) {
    answers = changed
    await assert.rejects(testIntegration(baseConfig(), 'sabnzbd'), { message }, name)
  }
})

test('the Prowlarr connection test reads its status and indexers at once', async t => {
  const prowlarr = gatheringFetch(2, url =>
    url.pathname === '/api/v1/system/status'
      ? Response.json({ appName: 'Prowlarr', version: '1.30.2' })
      : Response.json([
          { id: 1, name: 'AnimeBytes', protocol: 'torrent', privacy: 'private', enable: true },
          { id: 2, name: 'Geek', protocol: 'usenet', privacy: 'private', enable: true },
        ]),
  )
  testUsenetRuntime(t, { fetch: prowlarr.fetchImpl })
  assert.equal(
    await testProwlarr({ baseUrl: 'http://prowlarr.test:9696', apiKey: 'key' }),
    'Connected to Prowlarr 1.30.2 · 1 Usenet indexer, 1 private torrent indexer',
  )
  assert.equal(prowlarr.peak, 2, 'status and indexer reads are in flight together')

  const wrong = gatheringFetch(2, url =>
    url.pathname === '/api/v1/system/status' ? Response.json({ hello: 'world' }) : Response.json([]),
  )
  testUsenetRuntime(t, { fetch: wrong.fetchImpl })
  await assert.rejects(testProwlarr({ baseUrl: 'http://other.test', apiKey: 'key' }), /did not answer like Prowlarr/)
})
