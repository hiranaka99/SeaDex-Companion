// The browser's live event client and the status poll that falls back on it, without React or a browser: the event
// stream is a stand-in for the browser's EventSource, opened and dropped as the test says.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { createLiveEvents, type EventSourceLike } from '../frontend/src/live-events.js'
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
  send(event: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }))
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
