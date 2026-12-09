// Stand-ins for what the browser gives a tab's live-update code: the page it runs in (its clock, visibility and
// lifetime), the EventSource the event client opens, and the status the stores follow, for testing the event client
// and the stores built on it without React or a browser. Each tab of a test gets a page of its own, and every store is
// handed its page, event client and reader, so a test patches no global.
import assert from 'node:assert/strict'
import { createLiveEvents, type EventSourceLike, type LiveEventsOptions } from '../../frontend/src/live-events.js'
import type { PageEnvironment } from '../../frontend/src/page-environment.js'
import type { StatusSubscriber } from '../../frontend/src/status-store.js'
import type { Status } from '../../frontend/src/types.js'

/** One timer the page holds: a timeout, or an interval (`every`), with the real timer behind it on a running clock. */
interface FakeTimer {
  run: () => void
  delay: number
  every: boolean
  real?: ReturnType<typeof setTimeout>
}

/**
 * A stand-in page: its timers wait until the test runs them, its clock moves only as the test advances it, and the
 * test hides, shows, closes and reopens it, telling its listeners as the browser does. A page with `running` time also
 * runs each timer once its delay has really passed, and its clock moves with the real one too, as tabs that elect a
 * leader over a real channel need; the test can still run a timer sooner or move the clock on. A page starts `hidden`
 * as a tab opened in the background does.
 */
export function fakePage({ hidden = false, running = false }: { hidden?: boolean; running?: boolean } = {}) {
  const timers = new Map<number, FakeTimer>()
  const visibility = new Set<() => void>()
  const hides = new Set<() => void>()
  const shows = new Set<() => void>()
  let next = 0
  let isHidden = hidden
  /** How far the test moved the clock on; a running page adds the real time passed. */
  let advanced = 0
  const started = Date.now()

  const clear = (id: unknown) => {
    const timer = timers.get(id as number)
    if (!timer) return
    timers.delete(id as number)
    if (timer.real !== undefined) (timer.every ? clearInterval : clearTimeout)(timer.real)
  }
  const fire = (id: number) => {
    const timer = timers.get(id)
    if (!timer) return
    if (!timer.every) clear(id)
    timer.run()
  }
  const schedule = (run: () => void, delay: number, every: boolean) => {
    const id = ++next
    const timer: FakeTimer = { run, delay, every }
    timers.set(id, timer)
    if (running) timer.real = (every ? setInterval : setTimeout)(() => fire(id), delay)
    return id
  }
  const listen = (set: Set<() => void>, listener: () => void) => {
    set.add(listener)
    return () => void set.delete(listener)
  }
  const tell = (set: Set<() => void>) => {
    for (const listener of [...set]) listener()
  }
  const flip = (to: boolean) => {
    isHidden = to
    tell(visibility)
  }

  const page: PageEnvironment = {
    now: () => advanced + (running ? Date.now() - started : 0),
    setTimeout: (run, delay) => schedule(run, delay, false),
    clearTimeout: clear,
    setInterval: (run, every) => schedule(run, every, true),
    clearInterval: clear,
    hidden: () => isHidden,
    onVisibilityChange: listener => listen(visibility, listener),
    onPageHide: listener => listen(hides, listener),
    onPageShow: listener => listen(shows, listener),
  }
  return {
    page,
    /** The delays of the timeouts waiting now, shortest first; intervals are left out. */
    delays: () =>
      [...timers.values()]
        .filter(timer => !timer.every)
        .map(timer => timer.delay)
        .sort((a, b) => a - b),
    /** Runs the timers set to wait `delay`, as if that long had passed for them only. */
    run(delay: number) {
      const due = [...timers].filter(([, timer]) => timer.delay === delay)
      assert.ok(due.length, `a timer waits ${delay} ms`)
      for (const [id] of due) fire(id)
    },
    /** Moves the page's clock on by `ms`, running no timer. */
    advance(ms: number) {
      advanced += ms
    },
    /** Runs every timeout waiting now. */
    runAll() {
      for (const [id, timer] of [...timers]) if (!timer.every) fire(id)
    },
    hide: () => flip(true),
    show: () => flip(false),
    /** The tab closes or navigates away (`pagehide`). */
    close: () => tell(hides),
    /** The tab comes back from the back-forward cache (`pageshow`). */
    reopen: () => tell(shows),
    /** How many visibility listeners are still subscribed. */
    listening: () => visibility.size,
  }
}

export type FakePage = ReturnType<typeof fakePage>

/** A stand-in for the browser's EventSource that the test opens, feeds and drops. */
export class FakeEventSource extends EventTarget implements EventSourceLike {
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
  send(event: string, data: unknown, lastEventId = '') {
    this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data), lastEventId }))
  }
  /**
   * Drops the stream: closed for good, as after a refused stream, or reconnecting, as after a dropped connection. The
   * event client closes it either way and opens another after a pause.
   */
  fail(closed = false) {
    this.readyState = closed ? 2 : 0
    this.dispatchEvent(new Event('error'))
  }
  close() {
    this.readyState = 2
    this.closed = true
  }
}

/**
 * A tab's live event client over stand-in streams, on `page` (a fake page of its own unless given), which it hands
 * back. Unless `options` names a channel, the tab shares its stream with no other: sharing it is the event client's
 * business, tested with it. `opened` lists every stream it opened, and `stream` the latest. A tab in a browser
 * without `eventSource` never connects, and its stores poll.
 */
export function fakeLiveEvents({
  page = fakePage(),
  eventSource = true,
  ...options
}: Omit<LiveEventsOptions, 'page'> & { page?: FakePage; eventSource?: boolean } = {}) {
  const opened: FakeEventSource[] = []
  const events = createLiveEvents(
    url => {
      if (!eventSource) return null
      const source = new FakeEventSource(url)
      opened.push(source)
      return source
    },
    { channel: () => null, ...options, page: page.page },
  )
  return { page, events, opened, stream: () => opened.at(-1) as FakeEventSource }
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
