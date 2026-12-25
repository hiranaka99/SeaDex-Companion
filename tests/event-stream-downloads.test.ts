import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { LiveJob } from '../server/download-client-types.js'
import { createDownloadStore } from '../frontend/src/download-store.js'
import {
  cancelRecords,
  controlRecord,
  invalidateProgressSnapshot,
  progressSnapshot,
} from '../server/download-progress.js'
import { addDownloadRecord, markDownloadRemoved, resetOwnedRuntime } from '../server/download-store.js'
import { DOWNLOADS_TICK_MS, MAX_BUFFERED_BYTES, createEventHub, downloadProgressTopic } from '../server/event-stream.js'
import { DATA_DIR } from '../server/paths.js'
import { currentStatus } from '../server/scan-routes.js'
import type { AllDownloadProgress } from '../shared/download-contracts.js'
import type { Status } from '../shared/contracts.js'
import { memoryDownloadClients } from './support/download-clients.js'
import { HASH, baseConfig, purgeTestDataDir } from './support/download-fixtures.js'
import { openEventStream, type OpenEventStream } from './support/event-stream.js'
import { fakeLiveEvents, fakeStatusFeed } from './support/live-stream.js'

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
    hub.close()
    for (const stream of streams) stream.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await Promise.all(closed)
    invalidateProgressSnapshot()
    resetOwnedRuntime()
    purgeTestDataDir()
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/events`
  return {
    memory,
    reads: () => reads,
    closedOnServer: () => Promise.all(closed),
    async open() {
      const stream = await openEventStream(url)
      streams.push(stream)
      return stream
    },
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
    async tick() {
      invalidateProgressSnapshot()
      t.mock.timers.tick(DOWNLOADS_TICK_MS)
      for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
    },
  }
}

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

type DownloadsHub = Awaited<ReturnType<typeof serveDownloads>>

async function followingTab(t: TestContext, hub: DownloadsHub) {
  const wire = await hub.open()
  const { events, page, stream } = fakeLiveEvents()
  const feed = fakeStatusFeed()
  const { clients } = hub.memory
  const store = createDownloadStore({
    events,
    statuses: feed,
    page: page.page,
    read: () => progressSnapshot(baseConfig(), clients),
    control: (id, action, deleteFiles) => controlRecord(baseConfig(), id, action, deleteFiles === true, clients),
  })
  t.after(store.subscribeDownloads(() => undefined))
  stream().open()
  return {
    store,
    shown: () => Object.keys(store.getDownloadSnapshot()),
    async passOn() {
      for (;;) {
        const event = await wire.next(200).catch(() => null)
        if (!event) return
        if (event.event === 'status') feed.report(JSON.parse(event.data) as Status)
        else stream().send(event.event, JSON.parse(event.data))
      }
    },
  }
}

function holdNextRead({ adapter }: DownloadsHub['memory']['torrent' | 'usenet']): () => void {
  const read = adapter.read
  const answer = Promise.withResolvers<void>()
  adapter.read = async records => {
    adapter.read = read
    const jobs = await read.call(adapter, records)
    await answer.promise
    return jobs
  }
  return answer.resolve
}

test('a download cancelled while a progress read is on its way does not come back in the other tabs', async t => {
  const hub = await serveDownloads(t, { status: true })
  const record = hub.send()
  const tab = await followingTab(t, hub)
  await hub.tick()
  await tab.passOn()
  assert.deepEqual(tab.shown(), [record.id])

  const answer = holdNextRead(hub.memory.torrent)
  await hub.tick()
  const cancelled = await cancelRecords(baseConfig(), [record.id], false, hub.memory.clients)
  assert.equal(cancelled.removed.length, 1)
  answer()
  for (let ticks = 0; ticks < 3; ticks++) {
    await hub.tick()
    await tab.passOn()
  }
  assert.deepEqual(tab.shown(), [])
})

test('a download removed while SABnzbd is slow to answer a progress read stays removed in the tab that removed it', async t => {
  const hub = await serveDownloads(t, { status: true })
  const removed = hub.send()
  hub.memory.usenet.jobs.set('nzo-1', { ...downloading(0.5), phase: 'paused', state: 'Paused', speed: 0 })
  const kept = addDownloadRecord({
    protocol: 'usenet',
    client: 'sabnzbd',
    endpoint: hub.memory.usenet.adapter.endpointId,
    native_id: 'nzo-1',
    state: 'accepted',
    source_hash: 'b'.repeat(40),
    category: 'sonarr-anime',
  })
  const tab = await followingTab(t, hub)
  await hub.tick()
  await tab.passOn()
  assert.deepEqual(tab.shown().sort(), [removed.id, kept.id].sort())

  const answer = holdNextRead(hub.memory.usenet)
  await hub.tick()
  await tab.store.controlDownload(removed.id, 'remove')
  assert.deepEqual(tab.shown(), [kept.id])
  answer()
  for (let ticks = 0; ticks < 3; ticks++) {
    await hub.tick()
    await tab.passOn()
  }
  assert.deepEqual(tab.shown(), [kept.id])
})

test('a tab that reads its stream keeps it while many finished downloads still seed', async t => {
  const hub = await serveDownloads(t)
  const seeding = 1_500
  const at = '2026-12-01T10:00:00.000Z'
  const records = Array.from({ length: seeding }, (_, index) => {
    const hash = (index + 1).toString(16).padStart(40, '0')
    const title = `Some Anime Title ${index}`
    hub.memory.torrent.jobs.set(hash, {
      ...downloading(1),
      phase: 'seeding',
      state: 'stalledUP',
      speed: 0,
      name: `[Group] ${title} (BD 1080p HEVC FLAC) [Dual Audio]`,
    })
    return {
      id: `t:${hash}`,
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: hub.memory.torrent.adapter.endpointId,
      native_id: hash,
      state: 'accepted',
      source_hash: hash,
      category: 'sonarr-anime',
      added_at: at,
      updated_at: at,
      last_phase: 'seeding',
      card: { title, season: 1, part: '', release_group: 'Group', tracker: 'Nyaa', size: 17_179_869_184 },
      labels: [`${title} - Season 1 - Group`],
      import: { state: 'imported', since: at, completed_at: at },
    }
  })
  const rows = Object.fromEntries(
    records.map((record, index) => [record.id, [{ key: `sonarr:item${index}:s1:12345`, release: 0 }]]),
  )
  writeFileSync(join(DATA_DIR, 'owned_downloads.json'), JSON.stringify({ version: 2, records, rows }))
  resetOwnedRuntime()
  const record = hub.send()
  const stream = await hub.open()
  await hub.tick()
  const event = await stream.next()
  assert.ok(event.data.length > MAX_BUFFERED_BYTES, 'the event alone is larger than what may wait')
  const progress = JSON.parse(event.data) as AllDownloadProgress
  assert.equal(Object.keys(progress.downloads).length, seeding + 1)
  assert.equal(progress.downloads[record.id].progress, 0.25)
})

test('download progress goes on arriving after the server clock was set back', async t => {
  const hub = await serveDownloads(t)
  const wallClock = Date.now
  const steadyClock = performance.now.bind(performance)
  let setBack = 0
  let ticked = 0
  t.mock.method(Date, 'now', () => wallClock() + ticked - setBack)
  t.mock.method(performance, 'now', () => steadyClock() + ticked)
  const record = hub.send()
  const stream = await hub.open()
  const progressAfterTick = async () => {
    ticked += DOWNLOADS_TICK_MS
    t.mock.timers.tick(DOWNLOADS_TICK_MS)
    return (await nextDownloads(stream)).downloads[record.id].progress
  }
  assert.equal(await progressAfterTick(), 0.25)

  setBack = 60 * 60_000
  hub.memory.torrent.jobs.set(HASH, downloading(0.5))
  assert.equal(await progressAfterTick(), 0.5)
})
