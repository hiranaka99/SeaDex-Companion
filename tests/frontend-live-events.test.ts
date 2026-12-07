// The browser's live event client and the status poll that falls back on it, without React or a browser: the event
// stream is a stand-in for the browser's EventSource, opened and dropped as the test says.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as settle, setTimeout as pause } from 'node:timers/promises'
import type { DownloadJobStatus } from '../frontend/src/api.js'
import { createBulkJobStore } from '../frontend/src/bulk-job-store.js'
import type { LiveEventName } from '../shared/contracts.js'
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
    assert.deepEqual(
      clock.delays().sort((a, b) => a - b),
      [1500, 30_000],
      'polled, while the stream is watched',
    )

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
    assert.deepEqual(
      clock.delays().sort((a, b) => a - b),
      [1000, 1500],
      'and polls on until the stream is opened again',
    )

    clock.run(1000)
    latest().open()
    latest().fail(true)
    await settle()
    assert.equal(reads, 3, 'a refused stream leaves the status polled')
    assert.deepEqual(
      clock.delays().sort((a, b) => a - b),
      [1500, 2000],
      'and is tried again after a longer pause',
    )
  } finally {
    poll.stop()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('a status poll started while the stream is already connected reads the status once, and polls nothing after', async t => {
  const clock = useFakeTimers(t)
  const originalFetch = globalThis.fetch
  let reads = 0
  globalThis.fetch = async () => {
    reads++
    return Response.json(status('Read'))
  }
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  const { events, latest } = fakeLiveEvents()
  clock.stopping(events.subscribe('download_job', () => undefined))
  latest().open()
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
  clock.stopping(() => poll.stop())
  await settle()
  assert.equal(reads, 1, 'the stream sent its status before this poll listened, so it reads its own')
  assert.deepEqual(taken, ['Read'])
  assert.deepEqual(clock.delays(), [30_000], 'and leaves no poll waiting, only the watch of the stream')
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
  assert.deepEqual(
    clock.delays().sort((a, b) => a - b),
    [1500, 30_000],
    'the status is still polled, and the stream is watched',
  )
  clock.run(1500)
  await settle()
  assert.equal(reads, 2, 'polling goes on')

  clock.run(30_000)
  assert.equal(opened[0].closed, true, 'a stream silent for longer than the heartbeat allows is closed')
  assert.deepEqual(
    clock.delays().sort((a, b) => a - b),
    [1000, 1500],
    'and opened again after a pause',
  )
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
  assert.deepEqual(
    clock.delays().sort((a, b) => a - b),
    [1000, 1500],
  )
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

/** A bulk download job of three units, `settled` of them sent. */
const bulkJob = (id: string, settled: number): DownloadJobStatus => {
  const units = [1, 2, 3].map(index => ({
    unit_id: `torrent:${index}`,
    protocol: 'torrent' as const,
    source_hash: String(index),
    label: `Unit ${index}`,
    selections: [{ key: 'show-1', release: 0 }],
  }))
  return {
    ok: true,
    id,
    finished: settled === units.length,
    pending: units.slice(settled),
    added: units.slice(0, settled),
    failures: [],
    existing: [],
    targets: [{ key: 'show-1', release: 0 }],
  }
}

/** Answers each job read with `jobs`, by the ID read or `latest`, and lists the paths read. */
function fakeJobReads(jobs: Record<string, DownloadJobStatus>) {
  const paths: string[] = []
  globalThis.fetch = async input => {
    const path = String(input)
    paths.push(path)
    return Response.json(jobs[path.slice('/api/download-jobs/'.length)])
  }
  return paths
}

/** The ID, units sent and finish of each job a watcher saw, in order. */
const progress = (job: DownloadJobStatus) => `${job.id}:${job.added.length}${job.finished ? ':finished' : ''}`

test('download_job events reach the bulk-job store as poll answers do, and a repeated event notifies nobody', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const paths = fakeJobReads({ latest: bulkJob('earlier-job', 3) })
  const { events, latest } = fakeLiveEvents()
  const store = createBulkJobStore(events)
  const seen: string[] = []
  const stop = store.watchDownloadJob(job => seen.push(progress(job)))
  try {
    await settle()
    assert.deepEqual(paths, ['/api/download-jobs/latest'], 'the latest job is read at once, before the stream connects')
    latest().open()
    latest().send('download_job', bulkJob('earlier-job', 3))
    // A job another tab or browser started arrives as events, and is shown until it finishes.
    latest().send('download_job', bulkJob('other-tab-job', 0))
    store.observeActiveDownloadJob('other-tab-job')
    latest().send('download_job', bulkJob('other-tab-job', 1))
    latest().send('download_job', bulkJob('other-tab-job', 1))
    latest().send('download_job', bulkJob('other-tab-job', 2))
    latest().send('download_job', bulkJob('other-tab-job', 3))
    latest().send('download_job', bulkJob('other-tab-job', 3))
    await settle()
    assert.deepEqual(seen, [
      'earlier-job:3:finished',
      'other-tab-job:0',
      'other-tab-job:1',
      'other-tab-job:2',
      'other-tab-job:3:finished',
    ])
    assert.equal(paths.length, 1, 'nothing is read while the stream is connected')
    assert.deepEqual(clock.delays(), [30_000], 'only the watch on the stream waits')
  } finally {
    stop()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('while the event stream is connected the bulk-job store polls nothing, and polls the job it followed when it drops', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const jobs: Record<string, DownloadJobStatus> = { latest: bulkJob('running-job', 0) }
  const paths = fakeJobReads(jobs)
  const { events, latest } = fakeLiveEvents()
  const store = createBulkJobStore(events)
  const seen: string[] = []
  const stop = store.watchDownloadJob(job => seen.push(progress(job)))
  try {
    await settle()
    assert.deepEqual(
      clock.delays().sort((a, b) => a - b),
      [700, 30_000],
      'a running job is polled while the stream is not connected',
    )
    latest().open()
    assert.deepEqual(clock.delays(), [30_000], 'a connected stream leaves no poll waiting')
    latest().send('download_job', bulkJob('running-job', 1))
    await settle()
    assert.equal(paths.length, 1, 'nothing is read while the stream is connected')

    jobs['running-job'] = bulkJob('running-job', 2)
    latest().fail(false)
    await settle()
    assert.deepEqual(paths.slice(1), ['/api/download-jobs/running-job'], 'a dropped stream reads the job it followed')
    assert.deepEqual(
      clock.delays().sort((a, b) => a - b),
      [700, 1000],
      'and polls it on until the stream is opened again',
    )

    clock.run(1000)
    latest().open()
    assert.deepEqual(clock.delays(), [30_000])
    jobs['running-job'] = bulkJob('running-job', 3)
    latest().fail(true)
    await settle()
    assert.equal(paths.length, 3, 'a refused stream leaves the job polled')
    assert.deepEqual(clock.delays(), [2000], 'until it finishes, while the stream waits to be tried again')
    assert.deepEqual(seen, ['running-job:0', 'running-job:1', 'running-job:2', 'running-job:3:finished'])
  } finally {
    stop()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('a download_job event outdates a job read asked before it', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  globalThis.window = fakeTimers().window
  let answer: (job: DownloadJobStatus) => void = () => undefined
  globalThis.fetch = () => new Promise(resolve => (answer = job => resolve(Response.json(job))))
  const { events, latest } = fakeLiveEvents()
  const store = createBulkJobStore(events)
  const seen: string[] = []
  const stop = store.watchDownloadJob(job => seen.push(progress(job)))
  try {
    latest().open()
    latest().send('download_job', bulkJob('running-job', 2))
    answer(bulkJob('running-job', 1))
    await settle()
    await settle()
    assert.deepEqual(seen, ['running-job:2'], 'the read answered after the event shows nothing older')
  } finally {
    stop()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('a job read on its way when the stream connects is still shown', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  let answer: (job: DownloadJobStatus) => void = () => undefined
  globalThis.fetch = () => new Promise(resolve => (answer = job => resolve(Response.json(job))))
  const { events, latest } = fakeLiveEvents()
  const store = createBulkJobStore(events)
  const seen: string[] = []
  const stop = store.watchDownloadJob(job => seen.push(progress(job)))
  try {
    // A tab that shares another tab's stream is not sent the job that stream opened with.
    latest().open()
    answer(bulkJob('running-job', 1))
    await settle()
    await settle()
    assert.deepEqual(seen, ['running-job:1'])
    assert.deepEqual(clock.delays(), [30_000], 'and nothing more is polled while the stream is connected')
  } finally {
    stop()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('a job followed after its events arrived resolves without a read', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  globalThis.window = fakeTimers().window
  const paths = fakeJobReads({ latest: bulkJob('earlier-job', 3) })
  const { events, latest } = fakeLiveEvents()
  const store = createBulkJobStore(events)
  const stop = store.watchDownloadJob(() => undefined)
  try {
    await settle()
    latest().open()
    // The stream can carry a whole job before the request that started it is answered.
    for (const settled of [0, 1, 2, 3]) latest().send('download_job', bulkJob('new-job', settled))
    const followed: string[] = []
    const finished = await store.followDownloadJob('new-job', job => followed.push(progress(job)))
    assert.equal(progress(finished), 'new-job:3:finished')
    assert.deepEqual(followed, ['new-job:3:finished'])

    const next = store.followDownloadJob('next-job', job => followed.push(progress(job)))
    latest().send('download_job', bulkJob('next-job', 0))
    latest().send('download_job', bulkJob('next-job', 3))
    assert.equal(progress(await next), 'next-job:3:finished')
    assert.deepEqual(paths, ['/api/download-jobs/latest'], 'a followed job is read only while the stream is down')
  } finally {
    stop()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

/** Timings short enough for a test: a leader is given up after 120 ms of silence. */
const FAST = { electionMs: 30, beaconMs: 30, leaderTimeoutMs: 120 }

/** Waits until `condition` holds, failing with `what` after two seconds. */
async function until(condition: () => boolean, what: string) {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited >= 2000) assert.fail('Timed out waiting until ' + what)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

let channels = 0

/**
 * Tabs of one origin, each with its own live event client and stand-in streams, sharing a real BroadcastChannel no
 * other test uses. Each tab's page can be told `pagehide`, as when the tab closes, hidden and shown, and its channel
 * cut, as when the tab crashes or freezes without a word.
 */
function fakeTabs(count: number, optIns: string[] = []) {
  const name = `seadex-live-events-test-${++channels}`
  const opened: FakeEventSource[] = []
  const tabs = Array.from({ length: count }, (_, index) => {
    const own: FakeEventSource[] = []
    const page = new EventTarget()
    const visibility = Object.assign(new EventTarget(), { hidden: false })
    const setHidden = (hidden: boolean) => {
      visibility.hidden = hidden
      visibility.dispatchEvent(new Event('visibilitychange'))
    }
    let cut = false
    const events = createLiveEvents(
      url => {
        const source = new FakeEventSource(url)
        own.push(source)
        opened.push(source)
        return source
      },
      {
        channel: () => {
          const channel = new BroadcastChannel(name)
          return {
            postMessage: (message: unknown) => {
              if (!cut) channel.postMessage(message)
            },
            set onmessage(listener: ((event: MessageEvent) => void) | null) {
              channel.onmessage = listener && (event => !cut && listener(event))
            },
            close: () => channel.close(),
          }
        },
        page,
        visibility,
        optIns: optIns as LiveEventName[],
        ...FAST,
      },
    )
    return {
      index,
      events,
      opened: own,
      /** The stream this tab holds open, if it holds one. */
      stream: () => own.find(source => !source.closed),
      close: () => page.dispatchEvent(new Event('pagehide')),
      hide: () => setHidden(true),
      show: () => setHidden(false),
      crash: () => (cut = true),
    }
  })
  return {
    tabs,
    /** Every stream the tabs hold open now. */
    open: () => opened.filter(source => !source.closed),
    /** The one tab holding a stream; fails unless exactly one does. */
    leader: () => {
      const leaders = tabs.filter(tab => tab.stream())
      assert.equal(leaders.length, 1, 'one tab holds the stream')
      return leaders[0]
    },
  }
}

/** Subscribes every tab to status events; `seen[i]` lists the messages tab i was given. */
function followStatus(tabs: ReturnType<typeof fakeTabs>['tabs']) {
  const seen = tabs.map(() => [] as string[])
  const stops = tabs.map(tab => tab.events.subscribe('status', polled => seen[tab.index].push(polled.message)))
  return { seen, stop: () => stops.forEach(stop => stop()) }
}

test('open tabs elect one leader that holds the only event stream and passes every event to the others', async () => {
  const { tabs, open, leader } = fakeTabs(3)
  const { seen, stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    await pause(100)
    assert.equal(open().length, 1, 'three tabs hold one stream')
    leader().stream()?.open()
    await until(() => tabs.every(tab => tab.events.connected()), 'every tab sees the stream connected')
    leader().stream()?.send('status', status('Resolving: Frieren'))
    await until(() => seen.every(messages => messages.length === 1), 'every tab is given the event')
    assert.deepEqual(seen, [['Resolving: Frieren'], ['Resolving: Frieren'], ['Resolving: Frieren']])
  } finally {
    stop()
  }
})

test('the stream drops for every tab when it drops for the leader, so each polls meanwhile', async () => {
  const { tabs, open, leader } = fakeTabs(2)
  const { stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    const stream = leader().stream() as FakeEventSource
    stream.open()
    await until(() => tabs.every(tab => tab.events.connected()), 'both tabs see the stream connected')
    stream.fail(true)
    await until(() => tabs.every(tab => !tab.events.connected()), 'both tabs see the stream down')
  } finally {
    stop()
  }
})

test('closing the leader tab hands the stream to another tab, which resumes from the last event id', async () => {
  const { tabs, open, leader } = fakeTabs(3)
  const { seen, stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    const first = leader()
    const stream = first.stream() as FakeEventSource
    stream.open()
    stream.dispatchEvent(new MessageEvent('status', { data: JSON.stringify(status('Before')), lastEventId: '41' }))
    await until(() => seen.every(messages => messages.includes('Before')), 'every tab is given the event')

    first.close()
    assert.equal(stream.closed, true, 'the closing tab ends its stream')
    await until(() => open().length === 1, 'another tab takes the stream over')
    await pause(100)
    assert.equal(open().length, 1)
    const next = leader()
    assert.notEqual(next, first)
    assert.equal(next.stream()?.url, '/api/events?last_event_id=41', 'the new stream resumes after the last event')

    next.stream()?.open()
    next.stream()?.send('status', status('After'))
    const others = tabs.filter(tab => tab !== first)
    await until(() => others.every(tab => seen[tab.index].includes('After')), 'the remaining tabs are given events')
    assert.ok(others.every(tab => tab.events.connected()))
  } finally {
    stop()
  }
})

test('a leader whose readers all leave, as at sign-out, ends its stream and another tab takes over', async () => {
  const { tabs, open, leader } = fakeTabs(2)
  const stops = tabs.map(tab => tab.events.subscribe('status', () => undefined))
  try {
    await until(() => open().length === 1, 'a stream opens')
    const first = leader()
    const stream = first.stream() as FakeEventSource
    stops[first.index]()
    assert.equal(stream.closed, true, 'the signed-out tab holds no stream')
    await until(() => open().length === 1, 'the other tab opens its own')
    assert.notEqual(leader(), first)
  } finally {
    stops.forEach(stop => stop())
  }
})

test('a leader that falls silent without a word is replaced once its silence outlasts the timeout', async () => {
  const { tabs, open, leader } = fakeTabs(2)
  const { stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    const first = leader()
    first.crash()
    await until(() => tabs.some(tab => tab !== first && tab.stream()), 'the other tab opens its own stream')
  } finally {
    stop()
  }
})

test("a follower's interest in an opt-in event reaches the leader's stream, and leaves it with the follower", async () => {
  const { tabs, open, leader } = fakeTabs(2, ['line'])
  const { stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    await pause(100)
    const first = leader()
    assert.equal(first.stream()?.url, '/api/events', 'nothing opt-in is asked for while no tab wants it')
    const follower = tabs.find(tab => tab !== first) as (typeof tabs)[number]
    const lines: unknown[] = []
    const stopLines = follower.events.subscribe('line' as LiveEventName, line => lines.push(line))
    await until(() => first.stream()?.url === '/api/events?opt_in=line', "the leader's stream asks for it")
    assert.equal(open().length, 1, 'the leader swaps its stream rather than adding one')
    first.stream()?.open()
    first.stream()?.dispatchEvent(new MessageEvent('line', { data: '"a line"', lastEventId: '7' }))
    await until(() => lines.length === 1, 'the follower is given the opt-in event')
    assert.deepEqual(lines, ['a line'])

    stopLines()
    await until(() => first.stream()?.url === '/api/events?last_event_id=7', 'the interest leaves the stream')
  } finally {
    stop()
  }
})

test('a tab in a browser without BroadcastChannel keeps its own stream', () => {
  const opened: FakeEventSource[] = []
  const events = createLiveEvents(
    url => {
      const source = new FakeEventSource(url)
      opened.push(source)
      return source
    },
    { channel: () => null },
  )
  const stop = events.subscribe('status', () => undefined)
  try {
    assert.equal(opened.length, 1, 'the stream opens at once, with no tab to share it with')
    opened[0].open()
    assert.equal(events.connected(), true)
  } finally {
    stop()
  }
})

/**
 * A stand-in for the browser's `document` as far as visibility goes, installed as the global one so the polling loops
 * see it too; `hide` and `show` flip it and tell its listeners, as the browser does.
 */
function fakePage() {
  const page = Object.assign(new EventTarget(), { hidden: false })
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { value: page, configurable: true, writable: true })
  const flip = (hidden: boolean) => {
    page.hidden = hidden
    page.dispatchEvent(new Event('visibilitychange'))
  }
  return {
    page,
    hide: () => flip(true),
    show: () => flip(false),
    restore: () => {
      if (original) Object.defineProperty(globalThis, 'document', original)
      else delete (globalThis as { document?: unknown }).document
    },
  }
}

test('a hidden tab closes its event stream and asks nothing, and showing it resumes the stream and reads the status once', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  let reads = 0
  globalThis.fetch = async () => {
    reads++
    return Response.json(status(`Read ${reads}`))
  }
  const { events, opened, latest } = fakeLiveEvents()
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
    const first = latest()
    first.open()
    first.dispatchEvent(new MessageEvent('status', { data: JSON.stringify(status('Before')), lastEventId: '41' }))
    await settle()
    assert.equal(reads, 1)

    page.hide()
    await settle()
    assert.equal(first.closed, true, 'hiding the tab closes the stream')
    assert.equal(opened.length, 1, 'and opens no other')
    assert.deepEqual(clock.delays(), [], 'no poll waits while hidden')
    assert.equal(reads, 1, 'nothing is read while hidden')

    page.show()
    await settle()
    assert.equal(opened.length, 2, 'showing the tab opens the stream again at once')
    assert.equal(latest().url, '/api/events?last_event_id=41', 'resuming after the last event it saw')
    assert.equal(reads, 2, 'and reads the status once to catch up')
    latest().open()
    assert.deepEqual(clock.delays(), [30_000], 'once the stream is back only its watch waits')
    await settle()
    assert.equal(reads, 2, 'once the stream is back nothing more is polled')
    assert.deepEqual(taken, ['Read 1', 'Before', 'Read 2'])
  } finally {
    poll.stop()
    page.restore()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('the stream stays open while any tab is shown, closes once every tab is hidden, and a tab shown again resumes it', async () => {
  const { tabs, open, leader } = fakeTabs(2)
  const { stop } = followStatus(tabs)
  try {
    await until(() => open().length === 1, 'a stream opens')
    const first = leader()
    const second = tabs.find(tab => tab !== first) as (typeof tabs)[number]
    first.stream()?.open()
    await until(() => second.events.connected(), 'the other tab sees the stream connected')
    first.stream()?.dispatchEvent(new MessageEvent('status', { data: JSON.stringify(status('a')), lastEventId: '7' }))

    first.hide()
    await until(() => second.stream() !== undefined, 'the shown tab takes the stream over from the hidden one')
    assert.equal(first.stream(), undefined, 'the hidden tab holds no stream')
    assert.equal(second.stream()?.url, '/api/events?last_event_id=7')
    second.stream()?.open()
    await pause(100)
    assert.equal(open().length, 1, 'one shown tab keeps the stream open')

    second.hide()
    assert.equal(open().length, 0, 'with every tab hidden the stream is closed')
    await pause(200)
    assert.equal(open().length, 0, 'and no hidden tab opens another')

    first.show()
    await until(() => first.stream() !== undefined, 'the tab shown again opens the stream')
    first.stream()?.open()
    second.show()
    await until(() => second.events.connected(), 'a tab shown while another holds the stream shares it')
    await pause(100)
    assert.equal(open().length, 1)
    assert.equal(leader(), first)
  } finally {
    stop()
  }
})

test('a tab opened in the background reads the status once and opens no stream until it is shown', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  page.page.hidden = true
  let reads = 0
  globalThis.fetch = async () => {
    reads++
    return Response.json(status(`Read ${reads}`))
  }
  const { events, opened, latest } = fakeLiveEvents()
  const poll = statusPoll({ asking: () => null, answered: async () => true, failed: () => true }, events)
  try {
    await settle()
    assert.equal(reads, 1, 'the status is read at once, so the tab is ready when shown')
    assert.equal(opened.length, 0, 'a hidden tab opens no stream')
    assert.deepEqual(clock.delays(), [])

    page.show()
    await settle()
    assert.equal(opened.length, 1, 'showing it opens the stream')
    assert.equal(reads, 2, 'and reads the status at once')
    latest().open()
    assert.deepEqual(clock.delays(), [30_000], 'only the watch on the stream waits')
  } finally {
    poll.stop()
    page.restore()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('a refused stream is asked for again when the tab is shown, while the status is polled meanwhile', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  let reads = 0
  globalThis.fetch = async () => {
    reads++
    return Response.json(status(`Read ${reads}`))
  }
  const { events, opened, latest } = fakeLiveEvents()
  const poll = statusPoll({ asking: () => null, answered: async () => true, failed: () => true }, events)
  try {
    await settle()
    latest().fail(true)
    await settle()
    const polled = reads
    page.hide()
    await settle()
    assert.deepEqual(clock.delays(), [], 'nothing waits while hidden')
    assert.equal(reads, polled)

    page.show()
    await settle()
    assert.equal(opened.length, 2, 'the stream is asked for again')
    assert.equal(reads, polled + 1, 'and the status read at once')
  } finally {
    poll.stop()
    page.restore()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('a bulk-job update made while the tab was hidden is shown at once when it is shown again', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  const jobs: Record<string, DownloadJobStatus> = { latest: bulkJob('running-job', 0) }
  const paths = fakeJobReads(jobs)
  const { events, latest } = fakeLiveEvents()
  const store = createBulkJobStore(events)
  const seen: string[] = []
  const stop = store.watchDownloadJob(job => seen.push(progress(job)))
  try {
    await settle()
    latest().open()
    latest().send('download_job', bulkJob('running-job', 1))
    page.hide()
    jobs['running-job'] = bulkJob('running-job', 2)
    clock.runAll()
    await settle()
    assert.equal(paths.length, 1, 'a hidden tab reads nothing')
    assert.deepEqual(clock.delays(), [])

    page.show()
    await settle()
    assert.deepEqual(paths.slice(1), ['/api/download-jobs/running-job'], 'showing it reads the job at once')
    assert.deepEqual(seen, ['running-job:0', 'running-job:1', 'running-job:2'])
    latest().open()
    assert.deepEqual(clock.delays(), [30_000], 'and nothing more is polled once the stream is back')
  } finally {
    stop()
    page.restore()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test('reading log events swaps the stream for one that asks for them, resuming after the last line taken', () => {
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
    ['/api/events', '/api/events?opt_in=log'],
    'the first log reader swaps the stream once; a log_reset reader needs no swap of its own',
  )
  assert.equal(opened[0].closed, true)
  assert.equal(events.connected(), true, 'swapping the stream to ask for more is not a drop')

  latest().open()
  latest().send('log', { id: 'a.0.7', line: 'Seventh' }, 'a.0.7')
  assert.deepEqual(lines, ['Seventh'])
  const stopOther = events.subscribe('log', () => undefined)
  stopOther()
  assert.equal(opened.length, 2, 'a second log reader shares the stream')

  stopReset()
  stopLog()
  assert.deepEqual(
    opened.map(source => source.url),
    ['/api/events', '/api/events?opt_in=log', '/api/events?last_event_id=a.0.7'],
    'the last log reader leaving swaps the stream for one without them',
  )
  const stopAgain = events.subscribe('log', () => undefined)
  assert.equal(latest().url, '/api/events?opt_in=log&last_event_id=a.0.7', 'a later log reader resumes after it')
  assert.deepEqual(connections, [true])
  stopAgain()
  stopStatus()
  stopConnection()
})

test('a stream swapped for another, or opened again after it failed, names the stream it replaces', t => {
  const clock = useFakeTimers(t)
  const { events, latest } = fakeLiveEvents()
  const stopStatus = events.subscribe('status', () => undefined)
  latest().openSilently()
  latest().send('heartbeat', { interval_ms: 20_000, stream: 'first' })
  const stopLog = events.subscribe('log', () => undefined)
  assert.equal(
    latest().url,
    '/api/events?opt_in=log&replaces=first',
    'so the server ends it before counting the new one',
  )

  latest().openSilently()
  latest().send('heartbeat', { interval_ms: 20_000, stream: 'second' })
  latest().fail(false)
  clock.run(1000)
  assert.equal(latest().url, '/api/events?opt_in=log&replaces=second')
  stopLog()
  stopStatus()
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
    assert.equal(latest().url, '/api/events?opt_in=log', 'the Log page asks the stream for log lines')
    assert.deepEqual(
      clock.delays().sort((a, b) => a - b),
      [3000, 30_000],
    )

    latest().open()
    assert.deepEqual(clock.delays(), [30_000], 'a connected stream leaves no log poll waiting, only its watch')
    latest().send('log_reset', { id: 'e.0.2' }, 'e.0.2')
    await settle()
    assert.equal(server.reads, 1, 'a reset naming the line the page holds reads nothing')
    for (const line of ['line 3', 'line 4']) {
      const event = server.write(line)
      latest().send('log', event, event.id)
    }
    latest().send('log', { id: 'e.0.4', line: 'line 4' }, 'e.0.4')
    poll.restart()
    await settle()
    assert.equal(server.reads, 1, 'nothing is read while the stream is connected')
    assert.deepEqual(clock.delays(), [30_000], 'and no poll waits')
    assert.deepEqual(shown, [
      ['line 1', 'line 2'],
      ['line 1', 'line 2', 'line 3'],
      ['line 2', 'line 3', 'line 4'],
    ])
    assert.deepEqual(streaming, [false, true])

    latest().fail(false)
    await settle()
    assert.equal(server.reads, 2, 'a dropped stream reads the log at once')
    assert.deepEqual(
      clock.delays().sort((a, b) => a - b),
      [1000, 3000],
      'and polls on while the stream waits to be opened again',
    )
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

test('a Log page shown again reads the log once and resumes the stream after its last line, showing no line twice', async () => {
  const originalWindow = globalThis.window,
    originalFetch = globalThis.fetch
  const clock = fakeTimers()
  globalThis.window = clock.window
  const page = fakePage()
  const server = fakeServerLog(2)
  const { events, opened, latest } = fakeLiveEvents()
  const shown: string[][] = []
  const poll = logPoll(5, { lines: lines => shown.push(lines), failed: () => {} }, events)
  try {
    await settle()
    latest().open()
    const third = server.write('line 3')
    latest().send('log', third, third.id)
    page.hide()
    await settle()
    for (const line of ['line 4', 'line 5']) server.write(line)
    clock.runAll()
    await settle()
    assert.equal(server.reads, 1, 'a hidden tab reads nothing')

    page.show()
    await settle()
    assert.equal(server.reads, 2, 'showing it reads the log once')
    assert.equal(latest().url, '/api/events?opt_in=log&last_event_id=e.0.3', 'and resumes after the last line taken')
    assert.equal(opened.length, 2)
    latest().open()
    // The server replays the lines written since the last one taken, which the read already had.
    for (const line of ['line 4', 'line 5'])
      latest().send('log', { id: `e.0.${line.at(-1)}`, line }, `e.0.${line.at(-1)}`)
    const sixth = server.write('line 6')
    latest().send('log', sixth, sixth.id)
    await settle()
    assert.equal(server.reads, 2, 'replayed lines the read already had need no other read')
    assert.deepEqual(shown, [
      ['line 1', 'line 2'],
      ['line 1', 'line 2', 'line 3'],
      ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'],
      ['line 2', 'line 3', 'line 4', 'line 5', 'line 6'],
    ])
  } finally {
    poll.stop()
    page.restore()
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})
