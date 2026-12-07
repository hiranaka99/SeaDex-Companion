// The live event stream over HTTP, against the composed server in this process, so a test can change the state the
// status reports through the code that owns it and watch the events that follow.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { AUTH_FILE, AUTH_SESSIONS_FILE } from '../server/auth.js'
import { createEventHub, HEARTBEAT_MS, MAX_STREAMS_PER_SESSION } from '../server/event-stream.js'
import { closeServer, makeServer } from '../server/index.js'
import { beginScanResults, discardScanResults, resultsRevision } from '../server/current-results.js'
import { downloadJobs } from '../server/download-jobs.js'
import { getState, setState } from '../server/scan-state.js'
import { shutDown } from '../server/shutdown.js'
import { queueImportScan, queueWebhookScan, resetWebhookScanState } from '../server/scheduler.js'
import { usenetParts } from '../server/usenet-runtime.js'
import type { Status } from '../shared/contracts.js'
import type { DownloadJobStatus } from '../shared/download-contracts.js'
import { openEventStream, type OpenEventStream } from './support/event-stream.js'
import { resultItem } from './support/season-result.js'

const PASSWORD = 'correct horse battery staple'

/** A server for one test with an account set up; it stops, and the account is removed, when the test ends. */
async function serve(t: TestContext): Promise<{ baseUrl: string; session: string; server: Server }> {
  rmSync(AUTH_FILE, { force: true })
  const server = makeServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    if (server.listening) await new Promise<void>(resolve => closeServer(server, () => resolve()))
    rmSync(AUTH_FILE, { force: true })
    rmSync(AUTH_SESSIONS_FILE, { force: true })
  })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const setup = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'administrator', password: PASSWORD }),
  })
  assert.equal(setup.status, 201)
  const cookie = setup.headers.get('set-cookie')
  assert.ok(cookie, 'account setup should start a session')
  return { baseUrl, session: cookie.split(';', 1)[0], server }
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

/**
 * The data of the next event named `name`, which must arrive within `timeoutMs`; events of other topics before it are
 * passed over, since each topic is sent as its own state changes.
 */
async function nextOf(stream: OpenEventStream, name: string, timeoutMs: number): Promise<unknown> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const event = await stream.next(Math.max(1, deadline - Date.now()))
    if (event.event === name) return JSON.parse(event.data)
  }
}

/** The next `status` event's status, which must arrive within half a second. */
async function nextStatus(stream: OpenEventStream): Promise<Status> {
  // Sooner than the stream reads the status again on its own, so only the change itself can have sent it.
  return (await nextOf(stream, 'status', 500)) as Status
}

test("a scan's progress, phases and completion arrive as status events in order", async t => {
  const { baseUrl, session } = await serve(t)
  const idle = getState()
  t.after(() => setState(idle))
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  await nextStatus(stream)

  setState({ running: true, progress: 0, total: 3, message: 'Loading SeaDex best releases…' })
  assert.deepEqual(pick(await nextStatus(stream)), [true, 0, 3, 'Loading SeaDex best releases…'])
  setState({ message: 'Resolving: Frieren' })
  assert.deepEqual(pick(await nextStatus(stream)), [true, 0, 3, 'Resolving: Frieren'])
  setState({ progress: 1 })
  assert.deepEqual(pick(await nextStatus(stream)), [true, 1, 3, 'Resolving: Frieren'])
  setState({ running: false, progress: 3, message: 'Done' })
  assert.deepEqual(pick(await nextStatus(stream)), [false, 3, 3, 'Done'])
})

/** The scan fields of a status, in a fixed order. */
const pick = (status: Status) => [status.running, status.progress, status.total, status.message]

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
  t.after(() => resetWebhookScanState())
  const queued = queueWebhookScan('sonarr', 'SeriesAdd', 42, 1_000)
  assert.ok(queued.accepted)
  assert.deepEqual((await nextStatus(stream)).webhook_scan, { queued: true, due_at: queued.dueAt, sources: ['sonarr'] })
  resetWebhookScanState()
  assert.deepEqual((await nextStatus(stream)).webhook_scan, { queued: false, due_at: null, sources: [] })
  queueImportScan({ id: 'sonarr' }, 7, 2_000)
  assert.equal((await nextStatus(stream)).webhook_scan.queued, true)
})

/** One unit of a bulk download, ready to begin. */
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

/** The next `download_job` event's job; it is sent as the job changes, long before the stream would read it again. */
const nextJob = async (stream: OpenEventStream) => (await nextOf(stream, 'download_job', 200)) as DownloadJobStatus

/** Finishes whatever download job a test left running, so the next one can begin. */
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

/** Resolves once `stream` has received `count` heartbeats in all, giving the event loop a moment to deliver them. */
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
  assert.equal(HEARTBEAT_MS, 20_000)
  assert.ok(stream.received().startsWith('event: heartbeat\n'), 'the heartbeat is the first thing a stream carries')
  assert.deepEqual(
    stream.heartbeats().map(data => JSON.parse(data)),
    [{ interval_ms: 20_000 }],
  )
  t.mock.timers.tick(HEARTBEAT_MS - 1)
  await heartbeats(stream, 1)
  t.mock.timers.tick(1)
  await heartbeats(stream, 2)
  t.mock.timers.tick(HEARTBEAT_MS)
  await heartbeats(stream, 3)
})

test('signing out ends the stream at its next heartbeat', async t => {
  const { baseUrl, session } = await serve(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  await nextStatus(stream)
  const logout = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { Cookie: session } })
  assert.equal(logout.status, 200)
  t.mock.timers.tick(HEARTBEAT_MS)
  await stream.ended
  assert.equal(stream.heartbeats().length, 1, 'a signed-out stream is sent nothing after its opening heartbeat')
})

/** Shuts `server` down as the real server does, with stand-in flushes, and resolves with the exit code and time taken. */
async function shutDownServer(server: Server): Promise<{ code: number; ms: number }> {
  const started = Date.now()
  const exited = Promise.withResolvers<number>()
  // The shutdown's own deadline does not hold the process open; this does, until the shutdown exits.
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

/** Signs in again as the test's account, for a second session beside the one `serve` started. */
async function signIn(baseUrl: string): Promise<string> {
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'administrator', password: PASSWORD }),
  })
  assert.equal(login.status, 200)
  return (login.headers.get('set-cookie') as string).split(';', 1)[0]
}

/** Asserts that `stream` was refused as over a cap: a 429 the browser's EventSource gives up on, so it polls. */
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

test('a hub holds no more streams than its total cap, whatever the sessions', async t => {
  const hub = createEventHub({ snapshots: {}, maxStreams: 2 })
  const server = createServer((request, response) => hub.open(request, response))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const streams: OpenEventStream[] = []
  t.after(async () => {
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
