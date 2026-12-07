// The browser's live event client and the status poll that falls back on it, without React or a browser: the event
// stream is a stand-in for the browser's EventSource, opened and dropped as the test says.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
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
  /** Opens the stream as the server does: its first event is a heartbeat naming the interval. */
  open(intervalMs = 20_000) {
    this.openSilently()
    this.heartbeat(intervalMs)
  }
  /** Opens the stream with nothing delivered, as through a proxy that holds events back. */
  openSilently() {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }
  heartbeat(intervalMs = 20_000) {
    this.send('heartbeat', { interval_ms: intervalMs })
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
    /** Runs the timers set to wait `delay`, as if that long had passed for them only. */
    run: (delay: number) => {
      const due = [...pending].filter(([, timer]) => timer.delay === delay)
      assert.ok(due.length, `a timer waits ${delay} ms`)
      for (const [id, timer] of due) {
        pending.delete(id)
        timer.callback()
      }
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

test('the event client delivers each event to its readers and reports whether the stream is connected', t => {
  const clock = useFakeTimers(t)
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
    clock.run(1000)
    latest().open()
    assert.deepEqual(seen, ['Resolving: Frieren'])
    assert.deepEqual(connections, [true, false, true])
  } finally {
    stop()
    stopConnection()
  }
})

/**
 * Puts a fake browser clock in place of `window` for test `t`. What is handed to `stopping` runs when the test ends,
 * before the clock goes, so it clears its timers on the clock that set them.
 */
function useFakeTimers(t: TestContext) {
  const originalWindow = globalThis.window
  const clock = fakeTimers()
  const stops: Array<() => void> = []
  globalThis.window = clock.window
  t.after(() => {
    for (const stop of stops) stop()
    globalThis.window = originalWindow
  })
  return { ...clock, stopping: (stop: () => void) => stops.push(stop) }
}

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
    assert.deepEqual(clock.delays().sort(), [1500, 30_000], 'polled, while the stream is watched')

    latest().open()
    assert.deepEqual(clock.delays(), [30_000], 'a connected stream leaves no poll waiting')
    latest().send('status', status('Resolving: Frieren'))
    await settle()
    poll.restart()
    await settle()
    assert.equal(reads, 1, 'nothing is read while the stream is connected')
    assert.deepEqual(taken, ['Read 1', 'Resolving: Frieren'])

    latest().fail(false)
    await settle()
    assert.equal(reads, 2, 'a dropped stream reads the status at once')
    assert.deepEqual(clock.delays().sort(), [1000, 1500], 'and polls on until the stream is opened again')

    clock.run(1000)
    latest().open()
    latest().fail(true)
    await settle()
    assert.equal(reads, 3, 'a refused stream leaves the status polled')
    assert.deepEqual(clock.delays().sort(), [1500, 2000], 'and is tried again after a longer pause')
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

test('a stream connects only once it delivers, so one that opens but delivers nothing in time leaves polling on and is opened again', async t => {
  const clock = useFakeTimers(t)
  const originalFetch = globalThis.fetch
  let reads = 0
  globalThis.fetch = async () => {
    reads++
    return Response.json(status(`Read ${reads}`))
  }
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  const { events, opened, latest } = fakeLiveEvents()
  const poll = statusPoll({ asking: () => null, answered: async () => true, failed: () => true }, events)
  clock.stopping(() => poll.stop())
  await settle()
  assert.equal(reads, 1)

  latest().openSilently()
  assert.equal(events.connected(), false, 'an open stream that delivered nothing is not connected')
  assert.deepEqual(clock.delays().sort(), [1500, 30_000], 'the status is still polled, and the stream is watched')
  clock.run(1500)
  await settle()
  assert.equal(reads, 2, 'polling goes on')

  clock.run(30_000)
  assert.equal(opened[0].closed, true, 'a stream silent for longer than the heartbeat allows is closed')
  assert.deepEqual(clock.delays().sort(), [1000, 1500], 'and opened again after a pause')
  clock.run(1000)
  assert.equal(opened.length, 2)
})

test('a connected stream that misses its heartbeat is treated as down: polling starts at once', async t => {
  const clock = useFakeTimers(t)
  const originalFetch = globalThis.fetch
  let reads = 0
  globalThis.fetch = async () => {
    reads++
    return Response.json(status(`Read ${reads}`))
  }
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  const { events, opened, latest } = fakeLiveEvents()
  const poll = statusPoll({ asking: () => null, answered: async () => true, failed: () => true }, events)
  clock.stopping(() => poll.stop())
  await settle()

  latest().open(10_000)
  assert.equal(events.connected(), true)
  assert.deepEqual(
    clock.delays(),
    [15_000],
    'the heartbeat names its interval, and the stream may stay silent half again',
  )
  latest().send('status', status('Resolving: Frieren'))
  assert.deepEqual(clock.delays(), [15_000], 'every event restarts the watch')
  clock.run(15_000)
  await settle()
  assert.equal(events.connected(), false)
  assert.equal(opened[0].closed, true)
  assert.equal(reads, 2, 'the status is read at once')
  assert.deepEqual(clock.delays().sort(), [1000, 1500])
})

test('a stream that keeps failing is opened again after longer and longer pauses, up to a minute', t => {
  const clock = useFakeTimers(t)
  const { events, opened, latest } = fakeLiveEvents()
  const stop = events.subscribe('status', () => undefined)
  clock.stopping(stop)
  const pauses: number[] = []
  for (let attempt = 0; attempt < 8; attempt++) {
    latest().fail(attempt % 2 === 0)
    pauses.push(...clock.delays())
    clock.run(clock.delays()[0])
  }
  assert.deepEqual(pauses, [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000])
  assert.equal(opened.length, 9)
  assert.ok(
    opened.slice(0, -1).every(source => source.closed),
    'each failed stream is closed, never left to retry',
  )
})

test('the pauses start afresh once a stream has stayed connected for a heartbeat', t => {
  const clock = useFakeTimers(t)
  const { events, latest } = fakeLiveEvents()
  const stop = events.subscribe('status', () => undefined)
  clock.stopping(stop)
  latest().fail(false)
  clock.run(1000)
  latest().fail(false)
  clock.run(2000)
  latest().open()
  latest().fail(false)
  assert.deepEqual(clock.delays(), [4000], 'a stream that drops as soon as it delivers keeps the pauses growing')
  clock.run(4000)
  latest().open()
  latest().heartbeat()
  latest().fail(false)
  assert.deepEqual(clock.delays(), [1000], 'one that delivered a heartbeat after connecting starts them afresh')
})

test('the last reader leaving stops the watch and any pending reopen', t => {
  const clock = useFakeTimers(t)
  const { events, opened, latest } = fakeLiveEvents()
  const stopWatched = events.subscribe('status', () => undefined)
  latest().open()
  assert.deepEqual(clock.delays(), [30_000])
  stopWatched()
  assert.deepEqual(clock.delays(), [])

  const stopRetrying = events.subscribe('status', () => undefined)
  latest().fail(true)
  stopRetrying()
  assert.deepEqual(clock.delays(), [])
  assert.equal(opened.length, 2)
})

test('a hidden page opens no failed stream again until it is shown, and showing it opens one at once', t => {
  const clock = useFakeTimers(t)
  const page = Object.assign(new EventTarget(), { hidden: false })
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { value: page, configurable: true, writable: true })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'document', original)
    else delete (globalThis as { document?: unknown }).document
  })
  const flip = (hidden: boolean) => {
    page.hidden = hidden
    page.dispatchEvent(new Event('visibilitychange'))
  }
  const { events, opened, latest } = fakeLiveEvents()
  const stop = events.subscribe('status', () => undefined)
  clock.stopping(stop)
  latest().open()
  flip(true)
  latest().fail(false)
  assert.deepEqual(clock.delays(), [], 'nothing waits to open the stream in a hidden page')
  flip(false)
  assert.equal(opened.length, 2, 'showing the page opens the stream at once')
})
