// Duplicate protection asks qBittorrent only about the torrents a review or acceptance is about.
// Runs inside the shared temp DATA_DIR (tests/run-tests.mjs) or standalone with DATA_DIR set.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { downloadClients } from '../server/download-clients.js'
import { consumePlan } from '../server/download-plans.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { acceptDownloadPlan } from '../server/download-submit.js'
import { qbittorrentAdapter } from '../server/qbittorrent-adapter.js'
import { type ResultItem } from '../server/types.js'
import {
  HASH,
  QB,
  baseConfig,
  installRouter,
  releaseFixture,
  resultFixture,
  type RouterState,
} from './support/download-fixtures.js'

const OTHER = 'b'.repeat(40)
const SEEDING = [
  { hash: 'c'.repeat(40), state: 'uploading', progress: 1, size: 1000 },
  { hash: 'd'.repeat(40), state: 'uploading', progress: 1, size: 1000 },
]

const FULL_LIST = `GET ${QB}/api/v2/torrents/info`
const fullListReads = (state: RouterState) => state.calls.filter(call => call === FULL_LIST)
/** The hashes each targeted torrent-list read asked for, sorted. */
const targetedReads = (state: RouterState) =>
  state.calls
    .filter(call => call.startsWith(`${FULL_LIST}?hashes=`))
    .map(call => decodeURIComponent(call.split('hashes=')[1]).split('|').sort())

const otherRelease = () =>
  releaseFixture({
    part: 'Cour 2',
    info_hashes: [OTHER],
    torrent_files: [{ hash: OTHER, files: [{ name: 'Show - 13.mkv', length: 1_000_000 }] }],
  })

test('a single review asks qBittorrent about its own torrent only, and still finds it held', async () => {
  const state: RouterState = {
    calls: [],
    qbTorrents: [...SEEDING, { hash: HASH, state: 'uploading', progress: 0.5, size: 1000 }],
  }
  const cleanup = installRouter(state)
  try {
    const config = baseConfig()
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const built = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'torrent' }], {
      kind: 'single',
      results,
      clients: downloadClients(config),
    })
    assert.equal(built.review.units[0].status, 'existing')
    assert.deepEqual(targetedReads(state), [[HASH]])
    assert.deepEqual(fullListReads(state), [])
  } finally {
    cleanup()
  }
})

test('a bulk review asks qBittorrent about all its torrents in one targeted read', async () => {
  const state: RouterState = {
    calls: [],
    qbTorrents: [...SEEDING, { hash: OTHER, state: 'uploading', progress: 1, size: 1000 }],
  }
  const cleanup = installRouter(state)
  try {
    const config = baseConfig()
    const results = [
      resultFixture([releaseFixture()]),
      resultFixture([otherRelease()], { key: 'show-2' }),
    ] as unknown as ResultItem[]
    const built = await buildDownloadPlan(
      config,
      [
        { key: 'show-1', release: 0, protocol: 'torrent' },
        { key: 'show-2', release: 0, protocol: 'torrent' },
      ],
      { kind: 'bulk', results, clients: downloadClients(config) },
    )
    assert.deepEqual(Object.fromEntries(built.review.units.map(unit => [unit.source_hash, unit.status])), {
      [HASH]: 'new',
      [OTHER]: 'existing',
    })
    assert.deepEqual(targetedReads(state), [[HASH, OTHER].sort()])
    assert.deepEqual(fullListReads(state), [])
  } finally {
    cleanup()
  }
})

test('accepting a review re-checks only its own torrents before sending them', async () => {
  const state: RouterState = { calls: [], qbTorrents: [...SEEDING] }
  const cleanup = installRouter(state)
  try {
    const config = baseConfig()
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const built = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'torrent' }], {
      kind: 'single',
      results,
      clients: downloadClients(config),
    })
    const plan = consumePlan(built.review.plan_id)!
    state.calls.length = 0
    const { completion } = await acceptDownloadPlan(config, plan, undefined, results, downloadClients(config))
    assert.equal((await completion).count, 1)
    const beforeAdd = state.calls.slice(
      0,
      state.calls.findIndex(call => call.includes('/torrents/add')),
    )
    // The acceptance's presence check and the add's own existence check both ask about this torrent alone.
    assert.deepEqual(targetedReads({ calls: beforeAdd }), [[HASH], [HASH]])
    assert.deepEqual(fullListReads(state), [])
  } finally {
    cleanup()
  }
})

test('presence reads the whole torrent list only for more than 100 unique hashes', async () => {
  const state: RouterState = { calls: [], qbTorrents: [...SEEDING] }
  const cleanup = installRouter(state)
  try {
    const adapter = qbittorrentAdapter(baseConfig())
    const hashes = (count: number) => Array.from({ length: count }, (_, index) => index.toString(16).padStart(40, '0'))

    // Upper- and lower-case spellings of one hash are one hash.
    const hundred = await adapter.presence([], [...hashes(100), ...hashes(100).map(hash => hash.toUpperCase())])
    assert.equal(hundred.complete, true)
    assert.deepEqual(
      targetedReads(state).map(read => read.length),
      [100],
    )
    assert.deepEqual(fullListReads(state), [])

    state.calls.length = 0
    const many = await adapter.presence([], [...hashes(100), SEEDING[0].hash])
    assert.equal(many.complete, true)
    assert.ok(many.ids.has(SEEDING[0].hash))
    assert.deepEqual(targetedReads(state), [])
    assert.deepEqual(fullListReads(state), [FULL_LIST])
  } finally {
    cleanup()
  }
})

test('a failed targeted read proves nothing about the wanted torrents', async () => {
  const state: RouterState = { calls: [] }
  const cleanup = installRouter(state)
  const routed = globalThis.fetch
  globalThis.fetch = async (input, init) =>
    String(input).includes('/torrents/info?hashes=') ? new Response('busy', { status: 503 }) : routed(input, init)
  try {
    const presence = await qbittorrentAdapter(baseConfig()).presence([], [HASH])
    assert.deepEqual(presence, { ids: new Set(), complete: false })
  } finally {
    globalThis.fetch = routed
    cleanup()
  }
})
