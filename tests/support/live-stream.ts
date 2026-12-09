// A tab's live event client over a stand-in for the browser's EventSource, a browser clock the test runs by hand and
// the requests the frontend stores send, for testing those stores without React or a browser.
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { createLiveEvents, type EventSourceLike } from '../../frontend/src/live-events.js'
import type { StatusSubscriber } from '../../frontend/src/status-store.js'
import type { Status } from '../../frontend/src/types.js'

/** A stand-in for the browser's EventSource that the test opens, feeds and drops. */
export class FakeEventSource extends EventTarget implements EventSourceLike {
  readyState = 0
  closed = false
  constructor(readonly url: string) {
    super()
  }
  /** Opens the stream as the server does: its first event is a heartbeat naming the interval. */
  open(intervalMs = 20_000) {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
    this.send('heartbeat', { interval_ms: intervalMs })
  }
  send(event: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }))
  }
  /** Drops the stream as a dropped connection does; the event client closes it and opens another after a pause. */
  drop() {
    this.readyState = 0
    this.dispatchEvent(new Event('error'))
  }
  close() {
    this.readyState = 2
    this.closed = true
  }
}

/** A live event client of a tab that shares its stream with no other, over stand-in streams. */
export function fakeLiveEvents() {
  const opened: FakeEventSource[] = []
  const events = createLiveEvents(
    url => {
      const source = new FakeEventSource(url)
      opened.push(source)
      return source
    },
    { channel: () => null },
  )
  return { events, opened, stream: () => opened.at(-1) as FakeEventSource }
}

/**
 * Puts a browser clock whose timers wait until the test runs them in place of `window` for test `t`, and gives back
 * the window when the test ends, after what is handed to `stopping`.
 */
export function useFakeTimers(t: TestContext) {
  const original = globalThis.window
  const pending = new Map<number, { callback: () => void; delay: number }>()
  const stops: Array<() => void> = []
  let next = 0
  globalThis.window = {
    setTimeout: (callback: () => void, delay = 0) => {
      pending.set(++next, { callback, delay })
      return next
    },
    clearTimeout: (id: number | undefined) => {
      if (id !== undefined) pending.delete(id)
    },
  } as unknown as Window & typeof globalThis
  t.after(() => {
    for (const stop of stops) stop()
    globalThis.window = original
  })
  return {
    /** The delays of the timers waiting now. */
    delays: () => [...pending.values()].map(timer => timer.delay).sort((a, b) => a - b),
    /** Runs the timers set to wait `delay`, as if that long had passed for them only. */
    run(delay: number) {
      const due = [...pending].filter(([, timer]) => timer.delay === delay)
      assert.ok(due.length, `a timer waits ${delay} ms`)
      for (const [id, timer] of due) {
        pending.delete(id)
        timer.callback()
      }
    },
    /** Runs `stop` when the test ends, before the clock goes, so it clears its timers on the clock that set them. */
    stopping: (stop: () => void) => void stops.push(stop),
  }
}

/**
 * Answers each request the stores send by its path, with what `routes` gives for it (a route answering undefined
 * fails the request), and lists the paths asked, for test `t`.
 */
export function fakeRequests(t: TestContext, routes: Record<string, () => unknown>) {
  const original = globalThis.fetch
  const paths: string[] = []
  globalThis.fetch = async input => {
    const path = String(input)
    paths.push(path)
    const route = routes[path]
    assert.ok(route, `nothing answers ${path}`)
    const answer = route()
    if (answer === undefined) throw new Error('offline')
    return Response.json(answer)
  }
  t.after(() => {
    globalThis.fetch = original
  })
  return {
    paths,
    /** How many times `path` was asked. */
    count: (path: string) => paths.filter(asked => asked === path).length,
  }
}

/** An idle server's status, with `changes`. */
export const idleStatus = (changes: Partial<Status> = {}): Status => ({
  results_revision: 'r1',
  running: false,
  progress: 0,
  total: 0,
  message: 'Idle',
  error: null,
  cancelled: false,
  trigger: null,
  source_errors: {},
  last_run: '2026-12-01T10:00:00.000Z',
  next_check: null,
  webhook_scan: { queued: false, due_at: null, sources: [] },
  ...changes,
})

/**
 * A status the test reports by hand, in place of the status store, to the stores built on it: `report` hands every
 * subscriber and observer an idle status with `changes`.
 */
export function fakeStatusFeed() {
  const subscribers = new Set<StatusSubscriber<unknown>>()
  const observers = new Set<(status: Status) => void>()
  return {
    subscribeStatus<T>(subscriber: StatusSubscriber<T>) {
      const added = subscriber as StatusSubscriber<unknown>
      subscribers.add(added)
      return () => void subscribers.delete(added)
    },
    observeStatus(observer: (status: Status) => void) {
      observers.add(observer)
      return () => void observers.delete(observer)
    },
    report(changes: Partial<Status>) {
      const status = idleStatus(changes)
      for (const observer of [...observers]) observer(status)
      for (const subscriber of [...subscribers]) void subscriber.take(status, subscriber.asking?.())
    },
    /** Whether anyone follows the status. */
    followed: () => subscribers.size > 0,
  }
}
