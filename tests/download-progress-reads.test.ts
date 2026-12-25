import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import type { DownloadClients, LiveJob } from '../server/download-client-types.js'
import { consumePlan } from '../server/download-plans.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import {
  PROGRESS_SNAPSHOT_TTL_MS,
  cancelRecords,
  collectDownloadProgress,
  controlRecord,
  invalidateProgressSnapshot,
  progressSnapshot,
} from '../server/download-progress.js'
import { acceptDownloadPlan } from '../server/download-submit.js'
import type { ResultItem } from '../server/types.js'
import {
  addDownloadRecord,
  downloadRecords,
  ledgerRevision,
  resetOwnedRuntime,
  setDownloadPhase,
} from '../server/download-store.js'
import { memoryDownloadClients } from './support/download-clients.js'
import { HASH, baseConfig, purgeTestDataDir, releaseFixture, resultFixture } from './support/download-fixtures.js'

const downloading: LiveJob = {
  phase: 'downloading',
  state: 'downloading',
  progress: 0.5,
  downloaded: 500,
  total_size: 1000,
  speed: 10,
  capabilities: { pause: true, resume: false, remove: true, remove_files: true },
  active: true,
}

async function withLedger(run: () => Promise<void>): Promise<void> {
  const originalFetch = globalThis.fetch
  invalidateProgressSnapshot()
  resetOwnedRuntime()
  purgeTestDataDir()
  globalThis.fetch = () => Promise.reject(new Error('unexpected HTTP request'))
  try {
    await run()
  } finally {
    globalThis.fetch = originalFetch
    resetOwnedRuntime()
    purgeTestDataDir()
  }
}

function twoDownloads() {
  const memory = memoryDownloadClients({
    torrent: { jobs: new Map([[HASH, downloading]]) },
    usenet: { jobs: new Map([['nzo-1', { ...downloading, phase: 'paused', state: 'Paused' }]]) },
  })
  const torrent = addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint: memory.torrent.adapter.endpointId,
    native_id: HASH,
    state: 'accepted',
    source_hash: HASH,
    category: 'sonarr-anime',
  })
  const usenet = addDownloadRecord({
    protocol: 'usenet',
    client: 'sabnzbd',
    endpoint: memory.usenet.adapter.endpointId,
    native_id: 'nzo-1',
    state: 'accepted',
    source_hash: 'b'.repeat(40),
    category: 'sonarr-anime',
  })
  return { memory, torrent, usenet }
}

function heldReads(clients: DownloadClients, open: number): { clients: DownloadClients; reads: () => number } {
  let count = 0
  let held: (() => void)[] = []
  const hold = (client: DownloadClients['torrent']): DownloadClients['torrent'] => ({
    ...client,
    read: records => {
      count++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`only ${held.length} of ${open} reads were open at once`)), 500)
        held.push(() => {
          clearTimeout(timer)
          resolve(client.read(records))
        })
        if (held.length === open) {
          const releasing = held.reverse()
          held = []
          for (const release of releasing) release()
        }
      })
    },
  })
  return { clients: { torrent: hold(clients.torrent), usenet: hold(clients.usenet) }, reads: () => count }
}

test('progress asks every client at once and reports torrents before Usenet, as one client after the other would', async () => {
  await withLedger(async () => {
    const config = baseConfig()
    const { memory, torrent, usenet } = twoDownloads()
    await collectDownloadProgress(config, memory.clients)
    const expected = await collectDownloadProgress(config, memory.clients)
    assert.deepEqual(Object.keys(expected.downloads), [torrent.id, usenet.id])

    const held = heldReads(memory.clients, 2)
    const progress = await collectDownloadProgress(config, held.clients)
    assert.equal(held.reads(), 2)
    assert.deepEqual(progress, expected)
    assert.deepEqual(Object.keys(progress.downloads), [torrent.id, usenet.id])
    assert.equal(progress.downloads[usenet.id].phase, 'paused')
  })
})

test('a progress read names the ledger revision it leaves, so the phases it saved are not news to its reader', async () => {
  await withLedger(async () => {
    const config = baseConfig()
    const { memory } = twoDownloads()
    const sent = ledgerRevision()
    const first = await collectDownloadProgress(config, memory.clients)
    assert.notEqual(first.revision, sent, 'The first read saves the phase of each download')
    assert.equal(first.revision, ledgerRevision(), 'and names the ledger as it left it')
    const again = await collectDownloadProgress(config, memory.clients)
    assert.equal(again.revision, first.revision, 'A read that changes nothing names the same revision')
  })
})

test('clients that cannot be read are named torrent first, whichever answers first', async () => {
  await withLedger(async () => {
    const config = baseConfig()
    const { memory } = twoDownloads()
    memory.torrent.readComplete = false
    memory.usenet.readComplete = false
    const progress = await collectDownloadProgress(config, heldReads(memory.clients, 2).clients)
    assert.deepEqual(progress.unavailable_clients, ['qbittorrent', 'sabnzbd'])
  })
})

test('progress requests that arrive while a read runs share that read', async () => {
  await withLedger(async () => {
    const config = baseConfig()
    const { memory, torrent } = twoDownloads()
    const held = heldReads(memory.clients, 2)
    const answers = await Promise.all([1, 2, 3].map(() => progressSnapshot(config, held.clients)))
    assert.equal(held.reads(), 2, 'One read of each client for all three requests')
    for (const answer of answers) assert.equal(answer.downloads[torrent.id].phase, 'downloading')
  })
})

test('a progress request soon after a read is answered from that read, and a later one asks the clients again', async () => {
  await withLedger(async () => {
    // Adding to a fraction rounds, and the last step could then fall short of the limit.
    let time = Math.ceil(performance.now())
    mock.method(performance, 'now', () => time)
    try {
      const config = baseConfig()
      const { memory, torrent } = twoDownloads()
      const held = heldReads(memory.clients, 1)
      assert.equal((await progressSnapshot(config, held.clients)).downloads[torrent.id].phase, 'downloading')
      memory.torrent.jobs.set(HASH, { ...downloading, phase: 'paused', state: 'pausedDL' })

      time += PROGRESS_SNAPSHOT_TTL_MS - 1
      assert.equal((await progressSnapshot(config, held.clients)).downloads[torrent.id].phase, 'downloading')
      assert.equal(held.reads(), 2, 'Served from the snapshot')

      time += 1
      assert.equal((await progressSnapshot(config, held.clients)).downloads[torrent.id].phase, 'paused')
      assert.equal(held.reads(), 4)
    } finally {
      mock.restoreAll()
    }
  })
})

test('a control or a cancellation drops the snapshot, so the next progress request shows its effect', async () => {
  await withLedger(async () => {
    const config = baseConfig()
    const { memory, torrent, usenet } = twoDownloads()
    assert.equal((await progressSnapshot(config, memory.clients)).downloads[torrent.id].phase, 'downloading')

    await controlRecord(config, torrent.id, 'pause', false, memory.clients)
    assert.equal((await progressSnapshot(config, memory.clients)).downloads[torrent.id].phase, 'paused')

    await cancelRecords(config, [usenet.id], false, memory.clients)
    assert.deepEqual(Object.keys((await progressSnapshot(config, memory.clients)).downloads), [torrent.id])

    await controlRecord(config, torrent.id, 'remove', false, memory.clients)
    assert.deepEqual((await progressSnapshot(config, memory.clients)).downloads, {})
  })
})

test('a submission drops the snapshot, so the next progress request lists the new download', async () => {
  await withLedger(async () => {
    const config = baseConfig()
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const memory = memoryDownloadClients()
    assert.deepEqual((await progressSnapshot(config, memory.clients)).downloads, {})

    const built = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'torrent' }], {
      kind: 'single',
      results,
      clients: memory.clients,
    })
    const { completion } = await acceptDownloadPlan(
      config,
      consumePlan(built.plan.id)!,
      undefined,
      results,
      memory.clients,
    )
    await completion
    const listed = Object.values((await progressSnapshot(config, memory.clients)).downloads)
    assert.deepEqual(
      listed.map(view => [view.source_hash, view.phase]),
      [[HASH, 'downloading']],
    )
  })
})

test('removal and cancellation act on a fresh client read, never on the snapshot', async () => {
  await withLedger(async () => {
    const config = baseConfig()
    const { memory, torrent, usenet } = twoDownloads()
    const snapshot = await progressSnapshot(config, memory.clients)
    assert.ok(snapshot.downloads[torrent.id].capabilities.remove && snapshot.downloads[usenet.id].capabilities.remove)
    memory.torrent.jobs.clear()
    memory.usenet.jobs.clear()

    await controlRecord(config, torrent.id, 'remove', true, memory.clients)
    await cancelRecords(config, [usenet.id], true, memory.clients)
    assert.deepEqual(memory.torrent.removed, [], 'A torrent the client no longer holds is never sent a deletion')
    assert.deepEqual(memory.usenet.removed, [], 'A job the client no longer holds is never sent a deletion')
  })
})

test('a read dropped while it runs is not kept for later requests', async () => {
  await withLedger(async () => {
    const config = baseConfig()
    const { memory, torrent } = twoDownloads()
    const held = heldReads(memory.clients, 2)
    const running = progressSnapshot(config, held.clients)
    invalidateProgressSnapshot()
    memory.torrent.jobs.set(HASH, { ...downloading, phase: 'paused', state: 'pausedDL' })
    const [first, second] = await Promise.all([running, progressSnapshot(config, held.clients)])
    assert.equal(held.reads(), 4)
    assert.equal(first.downloads[torrent.id].phase, 'paused')
    assert.equal(second.downloads[torrent.id].phase, 'paused')
    assert.equal((await progressSnapshot(config, held.clients)).downloads[torrent.id].phase, 'paused')
    assert.equal(held.reads(), 4, 'The read that started after the drop is the one kept')
  })
})

test('a torrent sent again while SABnzbd is slow to answer a progress read stays tracked', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await withLedger(async () => {
    const config = baseConfig()
    const { memory } = twoDownloads()
    setDownloadPhase(`t:${HASH}`, 'complete')
    memory.torrent.jobs.delete(HASH)
    const slow = Promise.withResolvers<void>()
    const read = memory.usenet.adapter.read
    memory.usenet.adapter.read = async records => {
      await slow.promise
      return read(records)
    }
    const poll = collectDownloadProgress(config, memory.clients)
    t.mock.timers.tick(1_000)
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const { plan } = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'torrent' }], {
      kind: 'single',
      results,
      clients: memory.clients,
    })
    await (
      await acceptDownloadPlan(config, consumePlan(plan.id)!, undefined, results, memory.clients)
    ).completion
    assert.equal(memory.torrent.submitted.length, 1)
    slow.resolve()
    await poll
    assert.ok(downloadRecords().some(record => record.source_hash === HASH))
  })
})
