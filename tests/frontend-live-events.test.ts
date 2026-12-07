// The browser's live event client and the status poll that falls back on it, without React or a browser: the event
// stream is a stand-in for the browser's EventSource, opened and dropped as the test says.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { createLiveEvents, type EventSourceLike } from '../frontend/src/live-events.js'
import { logPoll } from '../frontend/src/log-poll.js'
import { statusPoll } from '../frontend/src/status-poll.js'
import type { Status } from '../frontend/src/types.js'

/** A stand-in for the browser's EventSource that the test opens, feeds and drops. */
class FakeEventSource extends EventTarget implements EventSourceLike {
  readyState = 0
  closed = false
  constructor(readonly url: string) {
    super()
  }
  open() {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }
  send(event: string, data: unknown, lastEventId = '') {
    this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data), lastEventId }))
  }
  /** Drops the stream: closed for good, as after a refused stream, or reconnecting, as after a dropped connection. */
  fail(closed: boolean) {
    this.readyState = closed ? 2 : 0
    this.dispatchEvent(new Event('error'))
  }
  close() {
    this.readyState = 2
    this.closed = true
  }
}

/** A live event client over stand-in streams; `opened` lists each stream it opened. */
function fakeLiveEvents() {
  const opened: FakeEventSource[] = []
  const events = createLiveEvents(url => {
    const source = new FakeEventSource(url)
    opened.push(source)
    return source
  })
  return { events, opened, latest: () => opened.at(-1) as FakeEventSource }
}

const status = (message: string): Status => ({
  results_revision: 'r1',
  running: true,
  progress: 1,
  total: 10,
  message,
  error: null,
  cancelled: false,
  trigger: 'manual',
  source_errors: {},
  last_run: null,
  next_check: null,
  webhook_scan: { queued: false, due_at: null, sources: [] },
})

/** A fake browser clock: every timer waits until the test runs it. */
function fakeTimers() {
  const pending = new Map<number, { callback: () => void; delay: number }>()
  let next = 0
  const window = {
    setTimeout: (callback: () => void, delay = 0) => {
      pending.set(++next, { callback, delay })
      return next
    },
    clearTimeout: (id: number | undefined) => {
      if (id !== undefined) pending.delete(id)
    },
  } as unknown as Window & typeof globalThis
  return {
    window,
    delays: () => [...pending.values()].map(timer => timer.delay),
    runAll: () => {
      const due = [...pending.values()]
      pending.clear()
      for (const timer of due) timer.callback()
    },
  }
}

test('the event stream opens with its first event reader and closes with its last', () => {
  const { events, opened } = fakeLiveEvents()
  const stopFirst = events.subscribe('status', () => undefined)
  const stopSecond = events.subscribe('status', () => undefined)
  assert.equal(opened.length, 1, 'readers share one stream')
  assert.equal(opened[0].url, '/api/events')
  stopFirst()
  assert.equal(opened[0].closed, false)
  stopSecond()
  assert.equal(opened[0].closed, true)
})

test('the event client delivers each event to its readers and reports whether the stream is connected', () => {
  const { events, latest } = fakeLiveEvents()
  const seen: string[] = []
  const connections: boolean[] = []
  const stopConnection = events.subscribeConnection(() => connections.push(events.connected()))
  const stop = events.subscribe('status', polled => seen.push(polled.message))
  try {
    assert.equal(events.connected(), false)
    latest().open()
    latest().send('status', status('Resolving: Frieren'))
    latest().fail(false)
    latest().open()
    assert.deepEqual(seen, ['Resolving: Frieren'])
    assert.deepEqual(connections, [true, false, true])
  } finally {
    stop()
    stopConnection()
  }
})

test('a browser without EventSource never connects', () => {
  const events = createLiveEvents(() => null)
  const stop = events.subscribe('status', () => undefined)
  assert.equal(events.connected(), false)
  stop()
})

test('while the event stream is connected the status poll reads nothing, and polls again once it drops', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  let reads = 0
  globalThis.fetch = async input => {
    assert.equal(String(input), '/api/status')
    reads++
    return Response.json(status(`Read ${reads}`))
  }
  const { events, latest } = fakeLiveEvents()
  const taken: string[] = []
  const poll = statusPoll(
    {
      asking: () => null,
      answered: async polled => {
        taken.push(polled.message)
        return true
      },
      failed: () => true,
    },
    events,
  )
  try {
    await settle()
    assert.equal(reads, 1, 'the status is read at once, before the stream connects')
    assert.deepEqual(clock.delays(), [1500])

    latest().open()
    assert.deepEqual(clock.delays(), [], 'a connected stream leaves no poll waiting')
    latest().send('status', status('Resolving: Frieren'))
    await settle()
    poll.restart()
    clock.runAll()
    await settle()
    assert.equal(reads, 1, 'nothing is read while the stream is connected')
    assert.deepEqual(taken, ['Read 1', 'Resolving: Frieren'])

    latest().fail(false)
    await settle()
    assert.equal(reads, 2, 'a dropped stream reads the status at once')
    assert.deepEqual(clock.delays(), [1500], 'and polls on')

    latest().open()
    latest().fail(true)
    await settle()
    assert.equal(reads, 3, 'a stream closed for good leaves the status polled')
    assert.deepEqual(clock.delays(), [1500])
  } finally {
    poll.stop()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('status events are taken one at a time, and only the latest of those that arrive meanwhile', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  globalThis.window = fakeTimers().window
  globalThis.fetch = async () => Response.json(status('Read'))
  const { events, latest } = fakeLiveEvents()
  const taken: string[] = []
  let release: () => void = () => undefined
  const poll = statusPoll(
    {
      asking: () => null,
      answered: async polled => {
        taken.push(polled.message)
        if (polled.message === 'first') await new Promise<void>(resolve => (release = resolve))
        return true
      },
      failed: () => true,
    },
    events,
  )
  try {
    await settle()
    latest().open()
    latest().send('status', status('first'))
    latest().send('status', status('second'))
    latest().send('status', status('third'))
    await settle()
    assert.deepEqual(taken, ['Read', 'first'])
    release()
    await settle()
    await settle()
    assert.deepEqual(taken, ['Read', 'first', 'third'])
  } finally {
    poll.stop()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('reading log events reopens the stream asking for them, resuming after the last log event it took', () => {
  const { events, opened, latest } = fakeLiveEvents()
  const connections: boolean[] = []
  const stopConnection = events.subscribeConnection(() => connections.push(events.connected()))
  const stopStatus = events.subscribe('status', () => undefined)
  latest().open()
  const lines: string[] = []
  const stopLog = events.subscribe('log', line => lines.push(line.line))
  const stopReset = events.subscribe('log_reset', () => undefined)
  assert.deepEqual(
    opened.map(source => source.url),
    ['/api/events', '/api/events?log=1'],
    'the first log reader reopens the stream once',
  )
  assert.equal(opened[0].closed, true)
  assert.equal(events.connected(), true, 'reopening to ask for more is not a drop')

  latest().open()
  latest().send('log', { id: 'a.0.7', line: 'Seventh' }, 'a.0.7')
  assert.deepEqual(lines, ['Seventh'])
  const stopOther = events.subscribe('log', () => undefined)
  stopOther()
  assert.equal(opened.length, 2, 'a second log reader shares the stream')

  stopReset()
  assert.equal(opened.length, 2)
  stopLog()
  assert.deepEqual(
    opened.map(source => source.url),
    ['/api/events', '/api/events?log=1', '/api/events'],
    'the last log reader leaving reopens the stream without them',
  )
  assert.deepEqual(connections, [true])
  stopStatus()
  stopConnection()
})

test('a stream reopened while log events are read names the last log event it took', () => {
  const { events, opened, latest } = fakeLiveEvents()
  const stopLog = events.subscribe('log', () => undefined)
  latest().open()
  latest().send('log_reset', { id: 'a.0.3' }, 'a.0.3')
  latest().send('log', { id: 'a.0.4', line: 'Fourth' }, 'a.0.4')
  events.reopen()
  assert.equal(latest().url, '/api/events?log=1&last_event_id=a.0.4')
  stopLog()
  const stopAgain = events.subscribe('log', () => undefined)
  assert.equal(latest().url, '/api/events?log=1', 'a reader that starts afresh resumes from nothing')
  assert.equal(opened.length, 3)
  stopAgain()
})

/**
 * A stand-in server log the Log page reads through `/api/logs`: lines numbered from 1 in epoch `e.0`, so line `n` has
 * id `e.0.n`. A read waits while `held` is set.
 */
function fakeServerLog(count: number) {
  const log = {
    lines: Array.from({ length: count }, (_, index) => `line ${index + 1}`),
    epoch: 'e.0',
    reads: 0,
    held: null as Promise<void> | null,
    /** Writes a line, answering the log event the server sends for it. */
    write(line: string) {
      log.lines.push(line)
      const id = `${log.epoch}.${log.lines.length}`
      return { id, line }
    },
  }
  globalThis.fetch = async input => {
    const limit = Number(new URL(String(input), 'http://localhost').searchParams.get('lines'))
    log.reads++
    const lines = log.lines.slice(-limit)
    const answer = { lines, total: lines.length, last_id: `${log.epoch}.${log.lines.length}` }
    await log.held
    return Response.json(answer)
  }
  return log
}

test('while the stream is connected the Log page polls nothing and appends each line, and polls once it drops', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const server = fakeServerLog(2)
  const { events, latest } = fakeLiveEvents()
  const shown: string[][] = []
  const streaming: boolean[] = []
  const poll = logPoll(
    3,
    { lines: lines => shown.push(lines), failed: () => {}, streaming: live => streaming.push(live) },
    events,
  )
  try {
    await settle()
    assert.equal(server.reads, 1, 'the log is read at once, before the stream connects')
    assert.equal(latest().url, '/api/events?log=1', 'the Log page asks the stream for log lines')
    assert.deepEqual(clock.delays(), [3000])

    latest().open()
    assert.deepEqual(clock.delays(), [], 'a connected stream leaves no log poll waiting')
    latest().send('log_reset', { id: 'e.0.2' }, 'e.0.2')
    await settle()
    assert.equal(server.reads, 1, 'a reset naming the line the page holds reads nothing')
    for (const line of ['line 3', 'line 4']) {
      const event = server.write(line)
      latest().send('log', event, event.id)
    }
    latest().send('log', { id: 'e.0.4', line: 'line 4' }, 'e.0.4')
    poll.restart()
    clock.runAll()
    await settle()
    assert.equal(server.reads, 1, 'nothing is read while the stream is connected')
    assert.deepEqual(shown, [
      ['line 1', 'line 2'],
      ['line 1', 'line 2', 'line 3'],
      ['line 2', 'line 3', 'line 4'],
    ])
    assert.deepEqual(streaming, [false, true])

    latest().fail(false)
    await settle()
    assert.equal(server.reads, 2, 'a dropped stream reads the log at once')
    assert.deepEqual(clock.delays(), [3000], 'and polls on')
    assert.deepEqual(streaming, [false, true, false])
  } finally {
    poll.stop()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('a reset for lines the page lacks, a gap or another epoch reads the log once, losing and doubling no line', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  globalThis.window = fakeTimers().window
  const server = fakeServerLog(5)
  const { events, latest } = fakeLiveEvents()
  const shown: string[][] = []
  const stopStatus = events.subscribe('status', () => undefined)
  latest().open()
  const poll = logPoll(3, { lines: lines => shown.push(lines), failed: () => {} }, events)
  try {
    assert.equal(server.reads, 0, 'a connected stream is asked for the lines instead')
    let release = () => undefined as void
    server.held = new Promise<void>(resolve => (release = resolve))
    latest().open()
    latest().send('log_reset', { id: 'e.0.5' }, 'e.0.5')
    await settle()
    assert.equal(server.reads, 1, 'a reset for lines the page lacks reads the log')
    // Lines streamed while the read is on its way: one it answers with, and one written after it.
    latest().send('log', { id: 'e.0.5', line: 'line 5' }, 'e.0.5')
    const sixth = server.write('line 6')
    latest().send('log', sixth, sixth.id)
    server.held = null
    release()
    await settle()
    await settle()
    assert.deepEqual(shown, [
      ['line 3', 'line 4', 'line 5'],
      ['line 4', 'line 5', 'line 6'],
    ])

    server.write('line 7')
    const eighth = server.write('line 8')
    latest().send('log', eighth, eighth.id)
    await settle()
    await settle()
    assert.equal(server.reads, 2, 'a gap reads the log')
    assert.deepEqual(shown.at(-1), ['line 6', 'line 7', 'line 8'])

    server.epoch = 'e.1'
    server.lines = ['restarted']
    latest().send('log', { id: 'e.1.1', line: 'restarted' }, 'e.1.1')
    await settle()
    await settle()
    assert.equal(server.reads, 3, 'a line of another epoch reads the log')
    assert.deepEqual(shown.at(-1), ['restarted'])
  } finally {
    poll.stop()
    stopStatus()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})
