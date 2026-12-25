import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, test, type TestContext } from 'node:test'
import { AUTH_FILE, AUTH_SESSIONS_FILE } from '../server/auth.js'
import {
  createEventHub,
  statusChanges,
  DOWNLOADS_TICK_MS,
  LOG_REPLAY_LINES,
  MAX_STREAMS_PER_SESSION,
} from '../server/event-stream.js'
import { closeServer, makeServer } from '../server/index.js'
import { beginScanResults, discardScanResults, resultsRevision } from '../server/current-results.js'
import { downloadJobs } from '../server/download-jobs.js'
import { addDownloadRecord, resetOwnedRuntime } from '../server/download-store.js'
import { liveChanged } from '../server/live-changes.js'
import { LOG_LINES_KEPT, log } from '../server/logging.js'
import { arrWebhookEvent } from '../server/arr-webhook-events.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { createScanCoordinator, type AdmittedScan, type ScanStarter } from '../server/scan-coordinator.js'
import { createScanService } from '../server/scan.js'
import { CONFIG_FILE } from '../server/paths.js'
import { shutDown } from '../server/shutdown.js'
import { usenetParts } from '../server/usenet-runtime.js'
import { LIVE_HEARTBEAT_MS, type Status } from '../shared/contracts.js'
import type { DownloadJobStatus } from '../shared/download-contracts.js'
import { HASH, purgeTestDataDir } from './support/download-fixtures.js'
import { openEventStream, type OpenEventStream, type StreamedEvent } from './support/event-stream.js'
import { resultItem } from './support/season-result.js'

const PASSWORD = 'correct horse battery staple'

let sharedSession: string | undefined

function forgetAccount(): void {
  sharedSession = undefined
  rmSync(AUTH_FILE, { force: true })
  rmSync(AUTH_SESSIONS_FILE, { force: true })
}

after(forgetAccount)

async function serve(t: TestContext): Promise<{ baseUrl: string; session: string; server: Server }> {
  const server = makeServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    if (server.listening) await new Promise<void>(resolve => closeServer(server, () => resolve()))
  })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  if (!sharedSession) {
    forgetAccount()
    const setup = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'administrator', password: PASSWORD }),
    })
    assert.equal(setup.status, 201)
    const cookie = setup.headers.get('set-cookie')
    assert.ok(cookie, 'account setup should start a session')
    sharedSession = cookie.split(';', 1)[0]
  }
  return { baseUrl, session: sharedSession, server }
}

test('the event stream needs a session', async t => {
  const { baseUrl } = await serve(t)
  const stream = await openEventStream(`${baseUrl}/api/events`)
  await stream.ended
  assert.equal(stream.status, 401)
  assert.deepEqual(JSON.parse(stream.received()), { error: 'Authentication required' })
})

test('the event stream is proxy-safe, never compressed, and opens with the status the status endpoint answers', async t => {
  const { baseUrl, session } = await serve(t)
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session, 'Accept-Encoding': 'br, gzip' })
  t.after(() => stream.close())
  assert.equal(stream.status, 200)
  assert.equal(stream.headers['content-type'], 'text/event-stream; charset=utf-8')
  assert.equal(stream.headers['cache-control'], 'no-cache, no-transform')
  assert.equal(stream.headers.connection, 'keep-alive')
  assert.equal(stream.headers['x-accel-buffering'], 'no')
  assert.equal(stream.headers['content-encoding'], undefined)
  assert.equal(stream.headers['x-content-type-options'], 'nosniff')
  const first = await stream.next()
  assert.equal(first.event, 'status')
  const polled = await (await fetch(`${baseUrl}/api/status`, { headers: { Cookie: session } })).json()
  assert.deepEqual(JSON.parse(first.data), polled)
})

async function nextOf(stream: OpenEventStream, name: string, timeoutMs: number): Promise<unknown> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const event = await stream.next(Math.max(1, deadline - Date.now()))
    if (event.event === name) return JSON.parse(event.data)
  }
}

async function nextStatus(stream: OpenEventStream): Promise<Status> {
  return (await nextOf(stream, 'status', 500)) as Status
}

test("a scan's progress, phases and completion arrive as status events in order", async t => {
  const { baseUrl, session } = await serve(t)
  const coordinator = createScanCoordinator()
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  await nextStatus(stream)

  let scan!: AdmittedScan
  let finish!: () => void
  const finished = coordinator.admit(async admitted => {
    scan = admitted
    await new Promise<void>(resolve => {
      finish = resolve
    })
  })
  t.after(async () => {
    finish()
    await finished
  })
  assert.deepEqual(pick(await nextStatus(stream)), [true, 0, 0, 'Idle'])
  scan.report({ progress: 0, total: 3, message: 'Loading SeaDex best releases…' })
  assert.deepEqual(pick(await nextStatus(stream)), [true, 0, 3, 'Loading SeaDex best releases…'])
  scan.report({ message: 'Resolving: Frieren' })
  assert.deepEqual(pick(await nextStatus(stream)), [true, 0, 3, 'Resolving: Frieren'])
  scan.report({ progress: 1 })
  assert.deepEqual(pick(await nextStatus(stream)), [true, 1, 3, 'Resolving: Frieren'])
  scan.report({ progress: 3, message: 'Done' })
  assert.deepEqual(pick(await nextStatus(stream)), [true, 3, 3, 'Done'])
  finish()
  await finished
  assert.deepEqual(pick(await nextStatus(stream)), [false, 3, 3, 'Done'])
})

const pick = (status: Status) => [status.running, status.progress, status.total, status.message]

test('two scans that fail alike each send a status, also when the second starts and ends between two events', async t => {
  const { baseUrl, session } = await serve(t)
  const coordinator = createScanCoordinator()
  t.after(() => createScanCoordinator())
  const scans = createScanService({
    seadexBest: async () => Promise.reject(new Error('SeaDex is unreachable')),
    localItems: async () => [],
  })
  const failScan = async () => {
    let finished!: Promise<void>
    const start: ScanStarter = (config, trigger, scope) => (finished = scans.run(config, trigger, scope))
    assert.ok(coordinator.startManual(DEFAULT_CONFIG, {}, start))
    await finished
  }
  await failScan()
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  const first = await nextStatus(stream)
  assert.deepEqual([first.running, first.error], [false, 'SeaDex is unreachable'])

  await failScan()
  const second = await endedStatus(stream)
  assert.equal(second.error, 'SeaDex is unreachable')
  assert.deepEqual({ ...second, scan_revision: first.scan_revision }, first, 'only the scan it names differs')

  const unseen = coordinator.admit(async scan => scan.report({ error: 'SeaDex is unreachable' }))
  await unseen
  const third = await nextStatus(stream)
  assert.deepEqual([third.running, third.error], [false, 'SeaDex is unreachable'], 'its start was never sent')

  liveChanged('status')
  await assert.rejects(nextOf(stream, 'status', 300), /No event arrived/, 'an unchanged status is not sent again')
})

async function endedStatus(stream: OpenEventStream): Promise<Status> {
  for (;;) {
    const status = await nextStatus(stream)
    if (!status.running) return status
  }
}

test('a results revision bump arrives as one status event', async t => {
  const { baseUrl, session } = await serve(t)
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  const before = (await nextStatus(stream)).results_revision
  const scan = beginScanResults(() => true)
  t.after(() => discardScanResults())
  scan.add([resultItem({})])
  const after = (await nextStatus(stream)).results_revision
  assert.notEqual(after, before)
  assert.equal(after, resultsRevision())
  await assert.rejects(stream.next(300), /No event arrived/, 'one bump is one event')
})

test('Usenet sweep progress arrives as status events', async t => {
  const { baseUrl, session } = await serve(t)
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  await nextStatus(stream)
  const { sweep } = usenetParts()
  t.after(() => sweep.stop())
  sweep.progress = { running: true, checked: 0, total: 4 }
  assert.deepEqual((await nextStatus(stream)).usenet_prefetch, { running: true, checked: 0, total: 4 })
  sweep.progress = { running: true, checked: 1, total: 4 }
  assert.deepEqual((await nextStatus(stream)).usenet_prefetch, { running: true, checked: 1, total: 4 })
  sweep.stop()
  assert.deepEqual((await nextStatus(stream)).usenet_prefetch, { running: false, checked: 0, total: 0 })
})

test('webhook scan queue changes arrive as status events', async t => {
  const { baseUrl, session } = await serve(t)
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  await nextStatus(stream)
  const coordinator = createScanCoordinator()
  t.after(() => createScanCoordinator())
  const queued = coordinator.queueWebhook(arrWebhookEvent('sonarr', 'SeriesAdd'), 42, 1_000)
  assert.ok(queued.accepted)
  assert.deepEqual((await nextStatus(stream)).webhook_scan, { queued: true, due_at: queued.dueAt, sources: ['sonarr'] })
  assert.ok(coordinator.startManual(DEFAULT_CONFIG, {}, async () => {}))
  assert.deepEqual((await nextStatus(stream)).webhook_scan, { queued: false, due_at: null, sources: [] })
  coordinator.queueImport({ id: 'sonarr' }, 7, 2_000)
  assert.equal((await nextStatus(stream)).webhook_scan.queued, true)
})

test('a provider pause counting down is sent as its wait moves a step, not at every second', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let wait = 45
  let checked = 0
  const paused = () => ({
    usenet_prefetch: {
      running: true,
      checked,
      total: 4,
      paused: [{ provider: { id: 'animetosho', label: 'AnimeTosho' }, resume_in_seconds: wait, rate_limited: true }],
    },
  })
  const hub = createEventHub({ snapshots: { status: paused }, changes: { status: statusChanges } })
  const server = createServer((request, response) => hub.open(request, response))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const stream = await openEventStream(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)
  t.after(async () => {
    hub.close()
    stream.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const waitSent = async () => ((await nextOf(stream, 'status', 500)) as Status).usenet_prefetch?.paused?.[0]
  assert.equal((await waitSent())?.resume_in_seconds, 45)
  const second = async () => {
    wait--
    t.mock.timers.tick(1_000)
    await new Promise(resolve => setTimeout(resolve, 70))
  }
  while (wait > 41) await second()
  await assert.rejects(stream.next(100), /No event arrived/, 'a countdown within one step sends nothing')
  await second()
  assert.equal((await waitSent())?.resume_in_seconds, 40, 'the next step is sent with the wait as it reads now')
  checked = 1
  t.mock.timers.tick(1_000)
  assert.equal(((await nextOf(stream, 'status', 500)) as Status).usenet_prefetch?.checked, 1, 'other changes still are')
})

const jobUnit = (index: number) => {
  const hash = index.toString(16).padStart(40, '0')
  return {
    unit_id: `torrent:${hash}`,
    protocol: 'torrent' as const,
    source_hash: hash,
    label: `Unit ${index}`,
    selections: [{ key: 'show-1', release: 0 }],
  }
}

const nextJob = async (stream: OpenEventStream) => (await nextOf(stream, 'download_job', 200)) as DownloadJobStatus

function finishRunningJob(): void {
  const running = downloadJobs.activeId()
  if (running) downloadJobs.finish(running)
}

test("a bulk download's acceptance, each unit completion and its finish arrive as download_job events in order", async t => {
  const { baseUrl, session } = await serve(t)
  t.after(finishRunningJob)
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  const latest = await (await fetch(`${baseUrl}/api/download-jobs/latest`, { headers: { Cookie: session } })).json()
  assert.deepEqual(await nextJob(stream), latest, 'a stream opens with the latest job, as the job endpoint answers it')

  const units = [jobUnit(1), jobUnit(2), jobUnit(3)]
  const job = downloadJobs.begin([{ key: 'show-1', release: 0 }], units)
  const accepted = await nextJob(stream)
  assert.deepEqual(accepted, { ok: true, ...job })
  downloadJobs.added(job.id, units[1].unit_id, { native_id: units[1].source_hash })
  downloadJobs.failure(job.id, { ...units[0], code: 'client', error: 'refused' })
  downloadJobs.added(job.id, units[2].unit_id)
  const steps = [await nextJob(stream), await nextJob(stream), await nextJob(stream)]
  assert.deepEqual(
    steps.map(step => [step.pending.length, step.added.map(unit => unit.label), step.failures.length]),
    [
      [2, ['Unit 2'], 0],
      [1, ['Unit 2'], 1],
      [0, ['Unit 2', 'Unit 3'], 1],
    ],
    'one event per unit completion, none merged with the next',
  )
  assert.ok(steps.every(step => step.id === job.id && !step.finished))
  const finished = downloadJobs.finish(job.id)
  assert.deepEqual(await nextJob(stream), { ok: true, ...finished })
  await assert.rejects(
    nextOf(stream, 'download_job', 300),
    /No event arrived/,
    'a job that stops changing sends no more',
  )
})

test('a stream that opens while a job runs is sent that job, and follows it to its finish', async t => {
  const { baseUrl, session } = await serve(t)
  t.after(finishRunningJob)
  const units = [jobUnit(4)]
  const job = downloadJobs.begin([{ key: 'show-1', release: 0 }], units)
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  assert.deepEqual(await nextJob(stream), { ok: true, ...job })
  downloadJobs.added(job.id, units[0].unit_id)
  assert.equal((await nextJob(stream)).added.length, 1)
  downloadJobs.finish(job.id)
  assert.equal((await nextJob(stream)).finished, true)
})

async function heartbeats(stream: OpenEventStream, count: number): Promise<void> {
  for (let wait = 0; wait < 50 && stream.heartbeats().length < count; wait++)
    await new Promise(resolve => setImmediate(resolve))
  assert.equal(stream.heartbeats().length, count)
}

test('an open stream carries a heartbeat event as it opens and every 20 seconds, naming the interval', async t => {
  const { baseUrl, session } = await serve(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  await nextStatus(stream)
  assert.equal(LIVE_HEARTBEAT_MS, 20_000)
  assert.ok(stream.received().startsWith('event: heartbeat\n'), 'the heartbeat is the first thing a stream carries')
  assert.deepEqual(
    stream.heartbeats().map(data => (JSON.parse(data) as { interval_ms: number }).interval_ms),
    [20_000],
  )
  t.mock.timers.tick(LIVE_HEARTBEAT_MS - 1)
  await heartbeats(stream, 1)
  t.mock.timers.tick(1)
  await heartbeats(stream, 2)
  t.mock.timers.tick(LIVE_HEARTBEAT_MS)
  await heartbeats(stream, 3)
})

test('signing out ends the stream at its next heartbeat', async t => {
  const { baseUrl } = await serve(t)
  const session = await signIn(baseUrl)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  await nextStatus(stream)
  const logout = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { Cookie: session } })
  assert.equal(logout.status, 200)
  t.mock.timers.tick(LIVE_HEARTBEAT_MS)
  await stream.ended
  assert.equal(stream.heartbeats().length, 1, 'a signed-out stream is sent nothing after its opening heartbeat')
})

async function shutDownServer(server: Server): Promise<{ code: number; ms: number }> {
  const started = Date.now()
  const exited = Promise.withResolvers<number>()
  const alive = setInterval(() => undefined, 1_000)
  try {
    shutDown(
      {
        close: done => closeServer(server, done),
        flush: () => true,
        exit: code => exited.resolve(code),
        deadline: 3_000,
      },
      false,
    )
    return { code: await exited.promise, ms: Date.now() - started }
  } finally {
    clearInterval(alive)
  }
}

test('graceful shutdown ends an open stream at once and exits as it does with none open', async t => {
  const quiet = await serve(t)
  const open = await serve(t)
  const stream = await openEventStream(`${open.baseUrl}/api/events`, { Cookie: open.session })
  t.after(() => stream.close())
  await nextStatus(stream)

  const withoutStream = await shutDownServer(quiet.server)
  const withStream = await shutDownServer(open.server)
  assert.equal(withoutStream.code, 0)
  assert.equal(withStream.code, 0, 'the shutdown did not wait out its deadline')
  assert.ok(withStream.ms < 1_000, `the shutdown took ${withStream.ms} ms`)
  await stream.ended
})

async function signIn(baseUrl: string): Promise<string> {
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'administrator', password: PASSWORD }),
  })
  assert.equal(login.status, 200)
  return (login.headers.get('set-cookie') as string).split(';', 1)[0]
}

async function assertRefused(stream: OpenEventStream): Promise<void> {
  await stream.ended
  assert.equal(stream.status, 429)
  assert.match(stream.headers['content-type'] ?? '', /^application\/json/)
  assert.deepEqual(JSON.parse(stream.received()), { error: 'Too many live event streams' })
}

test('a session holds four streams at most; another is refused until one closes, and other sessions are not held back', async t => {
  const { baseUrl, session } = await serve(t)
  assert.equal(MAX_STREAMS_PER_SESSION, 4)
  const streams: OpenEventStream[] = []
  t.after(() => streams.forEach(stream => stream.close()))
  for (let opened = 0; opened < MAX_STREAMS_PER_SESSION; opened++) {
    streams.push(await openEventStream(`${baseUrl}/api/events`, { Cookie: session }))
    assert.equal(streams.at(-1)?.status, 200)
  }
  await assertRefused(await openEventStream(`${baseUrl}/api/events`, { Cookie: session }))

  const other = await openEventStream(`${baseUrl}/api/events`, { Cookie: await signIn(baseUrl) })
  streams.push(other)
  assert.equal(other.status, 200, 'another session opens its own stream')

  streams[0].close()
  let again: OpenEventStream | undefined
  for (let attempt = 0; attempt < 50; attempt++) {
    again = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
    if (again.status === 200) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  streams.push(again as OpenEventStream)
  assert.equal(again?.status, 200, 'a closed stream frees its place')
})

const streamId = (stream: OpenEventStream): string => (JSON.parse(stream.heartbeats()[0]) as { stream: string }).stream

test('a stream that replaces another of its session ends it first, so a swap never counts against the cap', async t => {
  const { baseUrl, session } = await serve(t)
  const streams: OpenEventStream[] = []
  t.after(() => streams.forEach(stream => stream.close()))
  for (let opened = 0; opened < MAX_STREAMS_PER_SESSION; opened++) {
    streams.push(await openEventStream(`${baseUrl}/api/events`, { Cookie: session }))
    await streams.at(-1)?.next()
  }
  const replaced = streams[0]
  assert.equal(typeof streamId(replaced), 'string', 'the opening heartbeat names the stream')

  const other = await signIn(baseUrl)
  const foreign = await openEventStream(`${baseUrl}/api/events?replaces=${streamId(streams[1])}`, { Cookie: other })
  streams.push(foreign)
  assert.equal(foreign.status, 200)
  const theirs = await openEventStream(`${baseUrl}/api/events?replaces=${streamId(foreign)}`, { Cookie: session })
  await assertRefused(theirs)

  const swap = await openEventStream(`${baseUrl}/api/events?opt_in=log&replaces=${streamId(replaced)}`, {
    Cookie: session,
  })
  streams.push(swap)
  assert.equal(swap.status, 200, 'the replacement is not refused')
  await replaced.ended
  assert.notEqual(streamId(swap), streamId(replaced))
})

test('job subscribers reuse a revision and receive every new one', async t => {
  let revision = 0
  let reads = 0
  const hub = createEventHub({
    snapshots: { download_job: () => ({ revision, read: ++reads }) },
    revisions: { download_job: () => revision },
    stepped: ['download_job'],
  })
  const server = createServer((request, response) => hub.open(request, response))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  t.after(async () => {
    hub.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const first = await openEventStream(url)
  const second = await openEventStream(url)
  assert.equal((await first.next()).data, (await second.next()).data)
  liveChanged('download_job')
  assert.equal(reads, 1)
  revision++
  liveChanged('download_job')
  revision++
  liveChanged('download_job')
  for (const stream of [first, second]) {
    assert.deepEqual(JSON.parse((await stream.next()).data), { revision: 1, read: 2 })
    assert.deepEqual(JSON.parse((await stream.next()).data), { revision: 2, read: 3 })
    stream.close()
  }
})

test('a hub holds no more streams than its total cap, whatever the sessions', async t => {
  const hub = createEventHub({ snapshots: {}, maxStreams: 2 })
  const server = createServer((request, response) => hub.open(request, response))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const streams: OpenEventStream[] = []
  t.after(async () => {
    hub.close()
    streams.forEach(stream => stream.close())
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  for (const token of ['first', 'second']) {
    streams.push(await openEventStream(url, { Cookie: `seadex_session=${token}` }))
    assert.equal(streams.at(-1)?.status, 200)
  }
  await assertRefused(await openEventStream(url, { Cookie: 'seadex_session=third' }))
})

test('a closed hub ends its streams, refuses new ones and reads nothing more on a signal', async t => {
  let reads = 0
  const hub = createEventHub({
    snapshots: {
      status: () => {
        reads++
        return { reads }
      },
    },
  })
  const server = createServer((request, response) => hub.open(request, response))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    hub.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const stream = await openEventStream(url)
  assert.equal((await stream.next(500)).event, 'status')

  hub.close()
  await stream.ended
  const late = await openEventStream(url)
  await late.ended
  assert.equal(late.status, 503, 'a stream asked for after the hub closed is refused')
  const before = reads
  liveChanged('status')
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(reads, before, 'a closed hub no longer hears signals')
})

test('a stream whose client stops reading is ended once more than the hub allows waits to be sent to it', async t => {
  let job = 0
  const hub = createEventHub({
    snapshots: { download_job: () => ({ job: ++job, padding: 'x'.repeat(16 * 1024) }) },
    stepped: ['download_job'],
    maxBufferedBytes: 256 * 1024,
  })
  const answered: ServerResponse[] = []
  const server = createServer((request, response) => {
    answered.push(response)
    hub.open(request, response)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const reading = await openEventStream(url)
  const stalled = request(url)
  stalled.on('error', () => {})
  stalled.end()
  const [stalledResponse] = (await once(stalled, 'response')) as [IncomingMessage]
  stalledResponse.on('error', () => {})
  stalledResponse.pause()
  t.after(async () => {
    hub.close()
    reading.close()
    stalled.destroy()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const [, stalledStream] = answered
  for (let change = 0; change < 4000 && !stalledStream.destroyed; change++) {
    liveChanged('download_job')
    await reading.next()
  }
  assert.ok(stalledStream.destroyed, 'the stream the client stopped reading was ended')
  liveChanged('download_job')
  assert.equal((await reading.next()).event, 'download_job', 'and a stream read as it arrives stays open')
})

test('a stream opens with an event larger than the hub lets wait and the log lines after it', async t => {
  const line = { id: 'e.0.1', line: 'A line after the large event' }
  const hub = createEventHub({
    snapshots: { status: () => ({ padding: 'x'.repeat(4 * 1024) }) },
    log: { since: () => ({ lines: [line], lastId: line.id }), onLine: () => () => undefined },
    maxBufferedBytes: 1024,
  })
  const server = createServer((request, response) => hub.open(request, response))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const stream = await openEventStream(`http://127.0.0.1:${(server.address() as AddressInfo).port}/?opt_in=log`)
  t.after(async () => {
    hub.close()
    stream.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  assert.equal((await stream.next()).event, 'status')
  assert.deepEqual(JSON.parse((await stream.next()).data), line)
})

test('a session that expires while the data folder cannot be written ends its stream and stops nothing else', async t => {
  const { baseUrl, session } = await serve(t)
  t.after(forgetAccount)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  await nextStatus(stream)

  const unwritable = `${AUTH_SESSIONS_FILE}.tmp`
  mkdirSync(unwritable)
  t.after(() => rmSync(unwritable, { recursive: true, force: true }))
  const now = Date.now
  t.mock.method(Date, 'now', () => now() + 8 * 24 * 60 * 60_000)
  // An error thrown by an interval is caught by nothing, so it would end the server.
  assert.doesNotThrow(() => t.mock.timers.tick(LIVE_HEARTBEAT_MS))
  await stream.ended
})

test('a configuration that cannot be read while a download is on its way does not end the server', async t => {
  const { baseUrl, session } = await serve(t)
  t.after(() => {
    rmSync(CONFIG_FILE, { force: true })
    resetOwnedRuntime()
    purgeTestDataDir()
    forgetAccount()
  })
  addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint: 'http://qb.test:8080',
    state: 'accepted',
    source_hash: HASH,
    category: 'sonarr-anime',
  })
  t.mock.timers.enable({ apis: ['setInterval'] })
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  await nextStatus(stream)

  writeFileSync(CONFIG_FILE, JSON.stringify({ sabnzbd_url: 'nas:8080' }))
  // An error thrown by an interval is caught by nothing, so it would end the server.
  assert.doesNotThrow(() => t.mock.timers.tick(DOWNLOADS_TICK_MS))
  assert.equal((await fetch(`${baseUrl}/api/status`, { headers: { Cookie: session } })).status, 200)
})

async function nextLogEvent(stream: OpenEventStream, timeoutMs = 500): Promise<StreamedEvent> {
  for (;;) {
    const event = await stream.next(timeoutMs)
    if (event.event === 'log' || event.event === 'log_reset') return event
  }
}

async function lastLogId(baseUrl: string, session: string): Promise<string> {
  const read = await fetch(`${baseUrl}/api/logs?lines=1`, { headers: { Cookie: session } })
  return ((await read.json()) as { last_id: string }).last_id
}

test('with log lines asked for, a line written on the server arrives as one log event whose id is its sequence number', async t => {
  const { baseUrl, session } = await serve(t)
  const stream = await openEventStream(`${baseUrl}/api/events?opt_in=log`, { Cookie: session })
  t.after(() => stream.close())
  const reset = await nextLogEvent(stream)
  assert.equal(reset.event, 'log_reset', 'a stream with no last id is told to read the log once')
  assert.equal(reset.id, await lastLogId(baseUrl, session))

  log('INFO', 'A line for the live log')
  const event = await nextLogEvent(stream)
  assert.equal(event.event, 'log')
  const line = JSON.parse(event.data) as { id: string; line: string }
  assert.match(line.line, /\[INFO\] A line for the live log$/)
  assert.equal(event.id, line.id)
  assert.equal(event.id, await lastLogId(baseUrl, session), 'the id is the one a full read names for that line')
  assert.equal(sequenceOf(event.id), sequenceOf(reset.id) + 1, 'the next line has the next sequence number')
  await assert.rejects(nextLogEvent(stream, 80), /No event arrived/, 'one line is one event')
  assert.equal(stream.heartbeats().length, 1, 'the stream opened with its heartbeat')
  assert.doesNotMatch(stream.received(), /id: [^\n]*\nevent: heartbeat/, 'a heartbeat carries no event id')
})

const sequenceOf = (id: string | undefined): number => Number(id?.slice(id.lastIndexOf('.') + 1))

test('a stream that did not ask for log lines is sent none', async t => {
  const { baseUrl, session } = await serve(t)
  const quiet = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => quiet.close())
  await nextStatus(quiet)
  log('INFO', 'A line nobody asked for')
  await assert.rejects(nextLogEvent(quiet, 80), /No event arrived/)

  const asking = await openEventStream(`${baseUrl}/api/events?opt_in=log`, { Cookie: session })
  t.after(() => asking.close())
  assert.equal((await nextLogEvent(asking)).event, 'log_reset')
  log('INFO', 'A line one stream asked for')
  assert.equal((await nextLogEvent(asking)).event, 'log')
  await assert.rejects(nextLogEvent(quiet, 80), /No event arrived/, 'only the stream that asked is sent lines')
  assert.ok(!quiet.received().includes('A line'), 'no log line reached the stream that did not ask')
})

async function loggedLines(stream: OpenEventStream): Promise<string[]> {
  const lines: string[] = []
  for (;;) {
    let event: StreamedEvent
    try {
      event = await nextLogEvent(stream, 80)
    } catch {
      return lines
    }
    assert.equal(event.event, 'log')
    lines.push((JSON.parse(event.data) as { line: string }).line.replace(/^.*\] /, ''))
  }
}

test('reconnecting with Last-Event-ID replays exactly the lines written since, in order', async t => {
  const { baseUrl, session } = await serve(t)
  const first = await openEventStream(`${baseUrl}/api/events?opt_in=log`, { Cookie: session })
  await nextLogEvent(first)
  log('INFO', 'Replay one')
  const taken = await nextLogEvent(first)
  first.close()
  for (const name of ['two', 'three', 'four']) log('INFO', `Replay ${name}`)

  const byHeader = await openEventStream(`${baseUrl}/api/events?opt_in=log`, {
    Cookie: session,
    'Last-Event-ID': taken.id as string,
  })
  t.after(() => byHeader.close())
  assert.deepEqual(await loggedLines(byHeader), ['Replay two', 'Replay three', 'Replay four'])

  const byQuery = await openEventStream(
    `${baseUrl}/api/events?opt_in=log&last_event_id=${encodeURIComponent(taken.id as string)}`,
    { Cookie: session },
  )
  t.after(() => byQuery.close())
  assert.deepEqual(await loggedLines(byQuery), ['Replay two', 'Replay three', 'Replay four'])
  log('INFO', 'Replay five')
  assert.deepEqual(await loggedLines(byQuery), ['Replay five'], 'then each new line, once')
  assert.deepEqual(await loggedLines(byHeader), ['Replay five'])
})

test('an id the log no longer holds, or one from before a restart, is answered with a log_reset', async t => {
  const { baseUrl, session } = await serve(t)
  const newest = await lastLogId(baseUrl, session)
  const epoch = newest.slice(0, newest.lastIndexOf('.'))
  const resetFor = async (id: string) => {
    const stream = await openEventStream(`${baseUrl}/api/events?opt_in=log`, { Cookie: session, 'Last-Event-ID': id })
    try {
      const event = await nextLogEvent(stream)
      assert.equal(event.event, 'log_reset', `${id} is answered with a reset`)
      assert.deepEqual(JSON.parse(event.data), { id: await lastLogId(baseUrl, session) })
      await assert.rejects(nextLogEvent(stream, 80), /No event arrived/, 'and no lines')
    } finally {
      stream.close()
    }
  }
  await resetFor(`0123abcd.1.${sequenceOf(newest)}`)
  await resetFor('not an id')

  t.mock.method(console, 'log', () => undefined)
  log('INFO', 'The oldest line')
  const oldest = await lastLogId(baseUrl, session)
  for (let line = 0; line < LOG_LINES_KEPT * 2; line++) log('INFO', `Filler ${line}`)
  t.mock.restoreAll()
  await resetFor(oldest)
  assert.ok(oldest.startsWith(`${epoch}.`), 'the line was numbered in the same epoch')
})

test('more lines since the last id than the Log page shows are answered with a log_reset instead', async t => {
  const { baseUrl, session } = await serve(t)
  const taken = await lastLogId(baseUrl, session)
  t.mock.method(console, 'log', () => undefined)
  for (let line = 0; line < LOG_REPLAY_LINES + 1; line++) log('INFO', `Missed ${line}`)
  t.mock.restoreAll()
  const stream = await openEventStream(`${baseUrl}/api/events?opt_in=log`, { Cookie: session, 'Last-Event-ID': taken })
  t.after(() => stream.close())
  const event = await nextLogEvent(stream)
  assert.equal(event.event, 'log_reset', 'a read is the cheaper way to catch up')
  assert.equal(event.id, await lastLogId(baseUrl, session))
})

test('a status change is sent at once after the server clock was set back', async t => {
  const { baseUrl, session } = await serve(t)
  const coordinator = createScanCoordinator()
  t.after(() => createScanCoordinator())
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  await nextStatus(stream)
  await coordinator.admit(async scan => scan.report({ message: 'Before the clock moved' }))
  assert.equal((await nextStatus(stream)).message, 'Before the clock moved')

  const clock = Date.now
  t.mock.method(Date, 'now', () => clock() - 60 * 60_000)
  await coordinator.admit(async scan => scan.report({ message: 'After the clock moved' }))
  assert.equal(((await nextOf(stream, 'status', 5_000)) as Status).message, 'After the clock moved')
})
