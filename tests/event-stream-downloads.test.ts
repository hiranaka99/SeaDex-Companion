// Download progress over the live event stream, against an event hub served over HTTP in this process: the downloads
// are held by in-memory clients and the ledger is real, so a test changes a download and watches the events follow.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import type { LiveJob } from '../server/download-client-types.js'
import { invalidateProgressSnapshot, progressSnapshot } from '../server/download-progress.js'
import { addDownloadRecord, markDownloadRemoved, resetOwnedRuntime } from '../server/download-store.js'
import { DOWNLOADS_TICK_MS, createEventHub, downloadProgressTopic } from '../server/event-stream.js'
import { currentStatus } from '../server/scan-routes.js'
import type { AllDownloadProgress } from '../shared/download-contracts.js'
import type { Status } from '../shared/contracts.js'
import { memoryDownloadClients } from './support/download-clients.js'
import { HASH, baseConfig, purgeTestDataDir } from './support/download-fixtures.js'
import { openEventStream, type OpenEventStream } from './support/event-stream.js'

const downloading = (progress: number): LiveJob => ({
  phase: 'downloading',
  state: 'downloading',
  progress,
  downloaded: progress * 1000,
  total_size: 1000,
  speed: 10,
  capabilities: { pause: true, resume: false, remove: true, remove_files: true },
  active: true,
})

/**
 * An event hub serving download progress, and status when asked, with one torrent client and an empty ledger. Its
 * progress reads go through the shared progress reader and are counted; the clock that paces them is the test's.
 */
async function serveDownloads(t: TestContext, { status = false } = {}) {
  invalidateProgressSnapshot()
  resetOwnedRuntime()
  purgeTestDataDir()
  t.mock.timers.enable({ apis: ['setInterval'] })
  const config = baseConfig()
  const memory = memoryDownloadClients()
  let reads = 0
  const hub = createEventHub({
    snapshots: status ? { status: currentStatus } : {},
    ticked: {
      downloads: downloadProgressTopic(() => {
        reads++
        return progressSnapshot(config, memory.clients)
      }),
    },
  })
  const server: Server = createServer((request, response) => hub.open(request, response))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const streams: OpenEventStream[] = []
  const closed = new Set<Promise<unknown>>()
  server.on('request', (_request, response) => closed.add(once(response, 'close')))
  t.after(async () => {
    // The hub stops hearing signals, so a later test's signal reads nothing for it.
    hub.close()
    for (const stream of streams) stream.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    // The hub clears its timers as each stream closes; done here, it cannot clear the next test's timers instead.
    await Promise.all(closed)
    invalidateProgressSnapshot()
    resetOwnedRuntime()
    purgeTestDataDir()
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/events`
  return {
    memory,
    reads: () => reads,
    /**
     * Resolves once the server has seen every stream opened so far close. A client that drops its stream sees it end
     * at once, while the hub hears of it only when the server does, which may be a turn of the event loop later.
     */
    closedOnServer: () => Promise.all(closed),
    async open() {
      const stream = await openEventStream(url)
      streams.push(stream)
      return stream
    },
    /** Sends a torrent to the in-memory client and records it in the ledger, as an accepted download is. */
    send(job: LiveJob = downloading(0.25)) {
      memory.torrent.jobs.set(HASH, job)
      return addDownloadRecord({
        protocol: 'torrent',
        client: 'qbittorrent',
        endpoint: memory.torrent.adapter.endpointId,
        native_id: HASH,
        state: 'accepted',
        source_hash: HASH,
        category: 'sonarr-anime',
      })
    },
    /** Lets one progress tick pass, longer than a progress read is shared, and the read it starts finish. */
    async tick() {
      invalidateProgressSnapshot()
      t.mock.timers.tick(DOWNLOADS_TICK_MS)
      for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
    },
  }
}

/** The next event, which must be a `downloads` event, as the progress it carries. */
async function nextDownloads(stream: OpenEventStream): Promise<AllDownloadProgress> {
  const event = await stream.next(500)
  assert.equal(event.event, 'downloads')
  return JSON.parse(event.data) as AllDownloadProgress
}

test('with a stream open, a download’s phase and progress changes arrive as downloads events', async t => {
  const hub = await serveDownloads(t)
  const record = hub.send()
  const stream = await hub.open()

  await hub.tick()
  const first = await nextDownloads(stream)
  assert.equal(first.downloads[record.id].phase, 'downloading')
  assert.equal(first.downloads[record.id].progress, 0.25)

  hub.memory.torrent.jobs.set(HASH, downloading(0.5))
  await hub.tick()
  assert.equal((await nextDownloads(stream)).downloads[record.id].progress, 0.5)

  hub.memory.torrent.jobs.set(HASH, { ...downloading(0.5), phase: 'paused', state: 'pausedDL', speed: 0 })
  await hub.tick()
  assert.equal((await nextDownloads(stream)).downloads[record.id].phase, 'paused')
})

test('a tick that finds the same progress sends nothing', async t => {
  const hub = await serveDownloads(t)
  hub.send()
  const stream = await hub.open()
  hub.memory.torrent.jobs.set(HASH, downloading(0.5))
  await hub.tick()
  await nextDownloads(stream)
  hub.memory.torrent.jobs.set(HASH, downloading(0.75))
  await hub.tick()
  const shown = await nextDownloads(stream)
  await hub.tick()
  assert.equal(hub.reads(), 3)
  await assert.rejects(stream.next(200), /No event arrived/)
  assert.equal(shown.downloads[Object.keys(shown.downloads)[0]].progress, 0.75)
})

test('with no stream open the server reads no progress for the stream', async t => {
  const hub = await serveDownloads(t)
  hub.send()
  await hub.tick()
  await hub.tick()
  assert.equal(hub.reads(), 0)

  const stream = await hub.open()
  await hub.tick()
  assert.equal(hub.reads(), 1)
  stream.close()
  await hub.closedOnServer()
  await hub.tick()
  assert.equal(hub.reads(), 1, 'Once the last stream closed, reading stops')
})

test('with no active download the server reads no progress, and begins once one is sent', async t => {
  const hub = await serveDownloads(t)
  const stream = await hub.open()
  await hub.tick()
  await hub.tick()
  assert.equal(hub.reads(), 0)
  await assert.rejects(stream.next(100), /No event arrived/)

  const record = hub.send()
  await hub.tick()
  assert.equal(hub.reads(), 1)
  assert.equal((await nextDownloads(stream)).downloads[record.id].phase, 'downloading')

  hub.memory.torrent.jobs.set(HASH, { ...downloading(1), phase: 'complete', state: 'uploading', speed: 0 })
  await hub.tick()
  assert.equal(
    (await nextDownloads(stream)).downloads[record.id].phase,
    'complete',
    'The read that saw it finish is sent',
  )
  await hub.tick()
  await hub.tick()
  assert.equal(hub.reads(), 2, 'With nothing on its way any more, reading stops')
})

test('several open streams share one progress read per tick', async t => {
  const hub = await serveDownloads(t)
  const record = hub.send()
  const streams = [await hub.open(), await hub.open(), await hub.open()]
  await hub.tick()
  assert.equal(hub.reads(), 1)
  for (const stream of streams) assert.equal((await nextDownloads(stream)).downloads[record.id].progress, 0.25)

  hub.memory.torrent.jobs.set(HASH, downloading(0.75))
  await hub.tick()
  assert.equal(hub.reads(), 2)
  for (const stream of streams) assert.equal((await nextDownloads(stream)).downloads[record.id].progress, 0.75)

  const late = await hub.open()
  assert.equal(
    (await nextDownloads(late)).downloads[record.id].progress,
    0.75,
    'A new stream is sent the progress at once',
  )
  assert.equal(hub.reads(), 2, 'without a read of its own')
})

test('a new stream is not sent progress the ledger has moved on from since it was read', async t => {
  const hub = await serveDownloads(t)
  const record = hub.send()
  const stream = await hub.open()
  await hub.tick()
  assert.ok((await nextDownloads(stream)).downloads[record.id])

  // Removed from another browser: nothing is on its way, so no tick reads the progress again.
  markDownloadRemoved(record.id)
  const late = await hub.open()
  await assert.rejects(late.next(200), /No event arrived/, 'the progress naming the removed download is not sent')
})

test('a progress event comes before the status event naming the ledger revision its read left', async t => {
  const hub = await serveDownloads(t, { status: true })
  hub.send()
  const stream = await hub.open()
  const opened = await stream.next(500)
  assert.equal(opened.event, 'status')

  await hub.tick()
  const progress = await nextDownloads(stream)
  const status = await stream.next(500)
  assert.equal(status.event, 'status')
  assert.equal((JSON.parse(status.data) as Status).active_downloads?.revision, progress.revision)
})
