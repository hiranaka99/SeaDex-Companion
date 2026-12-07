// The live event stream over HTTP, against the composed server in this process, so a test can change the state the
// status reports through the code that owns it and watch the events that follow.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { AUTH_FILE, AUTH_SESSIONS_FILE } from '../server/auth.js'
import { HEARTBEAT_MS, LOG_REPLAY_LINES } from '../server/event-stream.js'
import { closeServer, makeServer } from '../server/index.js'
import { beginScanResults, discardScanResults, resultsRevision } from '../server/current-results.js'
import { LOG_LINES_KEPT, log } from '../server/logging.js'
import { getState, setState } from '../server/scan-state.js'
import { shutDown } from '../server/shutdown.js'
import { queueImportScan, queueWebhookScan, resetWebhookScanState } from '../server/scheduler.js'
import { usenetParts } from '../server/usenet-runtime.js'
import type { Status } from '../shared/contracts.js'
import { openEventStream, type OpenEventStream, type StreamedEvent } from './support/event-stream.js'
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

/** The next `status` event's status, which must arrive within half a second. */
async function nextStatus(stream: OpenEventStream): Promise<Status> {
  // Sooner than the stream reads the status again on its own, so only the change itself can have sent it.
  const event = await stream.next(500)
  assert.equal(event.event, 'status')
  return JSON.parse(event.data) as Status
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

/** Resolves once `stream` has received `text` in all, giving the event loop a moment to deliver it. */
async function received(stream: OpenEventStream, text: string, count: number): Promise<void> {
  for (let wait = 0; wait < 50 && stream.received().split(text).length - 1 < count; wait++)
    await new Promise(resolve => setImmediate(resolve))
  assert.equal(stream.received().split(text).length - 1, count)
}

test('an open stream carries a comment heartbeat every 20 seconds', async t => {
  const { baseUrl, session } = await serve(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const stream = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => stream.close())
  await nextStatus(stream)
  assert.equal(HEARTBEAT_MS, 20_000)
  t.mock.timers.tick(HEARTBEAT_MS - 1)
  await received(stream, ': heartbeat\n\n', 0)
  t.mock.timers.tick(1)
  await received(stream, ': heartbeat\n\n', 1)
  t.mock.timers.tick(HEARTBEAT_MS)
  await received(stream, ': heartbeat\n\n', 2)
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
  assert.ok(!stream.received().includes(': heartbeat'), 'a signed-out stream is sent nothing more')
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

/** The `log` events and the `log_reset` of a stream that asked for log lines, after the status it opens with. */
async function nextLogEvent(stream: OpenEventStream, timeoutMs = 500): Promise<StreamedEvent> {
  for (;;) {
    const event = await stream.next(timeoutMs)
    if (event.event !== 'status') return event
  }
}

/** The id of the newest log line, as a full read of the log answers it. */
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
  await assert.rejects(nextLogEvent(stream, 300), /No event arrived/, 'one line is one event')
})

/** The sequence number a log event id ends with. */
const sequenceOf = (id: string | undefined): number => Number(id?.slice(id.lastIndexOf('.') + 1))

test('a stream that did not ask for log lines is sent none', async t => {
  const { baseUrl, session } = await serve(t)
  const quiet = await openEventStream(`${baseUrl}/api/events`, { Cookie: session })
  t.after(() => quiet.close())
  await nextStatus(quiet)
  log('INFO', 'A line nobody asked for')
  await assert.rejects(nextLogEvent(quiet, 300), /No event arrived/)

  const asking = await openEventStream(`${baseUrl}/api/events?opt_in=log`, { Cookie: session })
  t.after(() => asking.close())
  assert.equal((await nextLogEvent(asking)).event, 'log_reset')
  log('INFO', 'A line one stream asked for')
  assert.equal((await nextLogEvent(asking)).event, 'log')
  await assert.rejects(nextLogEvent(quiet, 300), /No event arrived/, 'only the stream that asked is sent lines')
  assert.ok(!quiet.received().includes('A line'), 'no log line reached the stream that did not ask')
})

/** The lines of log events, in the order they arrived, until none arrives for 300 ms. */
async function loggedLines(stream: OpenEventStream): Promise<string[]> {
  const lines: string[] = []
  for (;;) {
    let event: StreamedEvent
    try {
      event = await nextLogEvent(stream, 300)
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

  // A new EventSource cannot send headers: it names the id in the query instead. The header, when sent, comes first.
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
      await assert.rejects(nextLogEvent(stream, 300), /No event arrived/, 'and no lines')
    } finally {
      stream.close()
    }
  }
  await resetFor(`0123abcd.1.${sequenceOf(newest)}`)
  await resetFor('not an id')

  // Twice the kept lines makes the log drop the older half, the first line included.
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
