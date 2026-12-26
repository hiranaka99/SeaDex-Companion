import assert from 'node:assert/strict'
import { createLiveEvents, type EventSourceLike } from '../../frontend/src/live-events.js'
import type { PageEnvironment } from '../../frontend/src/page-environment.js'
import type { StatusSubscriber } from '../../frontend/src/status-store.js'
import type { Status } from '../../frontend/src/types.js'

interface FakeTimer {
  run: () => void
  delay: number
}

export function fakePage({ hidden = false }: { hidden?: boolean } = {}) {
  const timers = new Map<number, FakeTimer>()
  const visibility = new Set<() => void>()
  const hides = new Set<() => void>()
  const shows = new Set<() => void>()
  let next = 0
  let isHidden = hidden

  const clear = (id: unknown) => void timers.delete(id as number)
  const fire = (id: number) => {
    const timer = timers.get(id)
    if (!timer) return
    clear(id)
    timer.run()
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
    setTimeout: (run, delay) => {
      timers.set(++next, { run, delay })
      return next
    },
    clearTimeout: clear,
    hidden: () => isHidden,
    onVisibilityChange: listener => listen(visibility, listener),
    onPageHide: listener => listen(hides, listener),
    onPageShow: listener => listen(shows, listener),
  }
  return {
    page,
    delays: () => [...timers.values()].map(timer => timer.delay).sort((a, b) => a - b),
    run(delay: number) {
      const due = [...timers].filter(([, timer]) => timer.delay === delay)
      assert.ok(due.length, `a timer waits ${delay} ms`)
      for (const [id] of due) fire(id)
    },
    runAll() {
      for (const id of [...timers.keys()]) fire(id)
    },
    hide: () => flip(true),
    show: () => flip(false),
    close: () => tell(hides),
    reopen: () => tell(shows),
    listening: () => visibility.size,
  }
}

export type FakePage = ReturnType<typeof fakePage>

export class FakeEventSource extends EventTarget implements EventSourceLike {
  readyState = 0
  closed = false
  constructor(readonly url: string) {
    super()
  }
  open(intervalMs = 20_000) {
    this.openSilently()
    this.heartbeat(intervalMs)
  }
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
  fail(closed = false) {
    this.readyState = closed ? 2 : 0
    this.dispatchEvent(new Event('error'))
  }
  close() {
    this.readyState = 2
    this.closed = true
  }
}

export function fakeLiveEvents({
  page = fakePage(),
  eventSource = true,
}: { page?: FakePage; eventSource?: boolean } = {}) {
  const opened: FakeEventSource[] = []
  const events = createLiveEvents(url => {
    if (!eventSource) return null
    const source = new FakeEventSource(url)
    opened.push(source)
    return source
  }, page.page)
  return { page, events, opened, stream: () => opened.at(-1) as FakeEventSource }
}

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
    followed: () => subscribers.size > 0,
  }
}
