// The browser's download store over the live event stream, without React or a browser: the tab's event client opens a
// stand-in for the browser's EventSource that the test feeds and drops, and the store's polls are counted. The tab
// shares its stream with no other tab.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { AllDownloadProgress, DownloadProgress } from '../frontend/src/api.js'
import { createDownloadStore } from '../frontend/src/download-store.js'
import { liveEvents } from '../frontend/src/live-events.js'
import { fakeStatusFeed } from './support/live-stream.js'

/** A stand-in for the browser's EventSource that the test opens, feeds and drops. */
class FakeEventSource extends EventTarget {
  static opened: FakeEventSource[] = []
  readyState = 0
  constructor(readonly url: string) {
    super()
    FakeEventSource.opened.push(this)
  }
  /** Opens the stream as the server does: its first event is a heartbeat naming the interval. */
  open() {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
    this.send('heartbeat', { interval_ms: 20_000 })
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
  }
}

/** How long the event client lets a connected stream stay silent before it counts as down. */
const WATCH_MS = 30_000

const row = (record_id: string, changes: Partial<DownloadProgress> = {}): DownloadProgress => ({
  record_id,
  protocol: 'torrent',
  client: 'qbittorrent',
  source_hash: 'a'.repeat(40),
  native_id: record_id,
  phase: 'downloading',
  state: 'downloading',
  category: 'anime',
  labels: [],
  title: 'Show',
  season: 1,
  part: '',
  release_group: 'Group',
  tracker: 'Nyaa',
  size: 100,
  associations: [{ key: `${record_id}-1`, release: 0 }],
  progress: 0.5,
  downloaded: 50,
  total_size: 100,
  speed: 10,
  capabilities: { pause: true, resume: false, remove: true, remove_files: true },
  updated_at: '2026-12-01T00:00:00.000Z',
  ...changes,
})

const progress = (revision: string, ...rows: DownloadProgress[]): AllDownloadProgress => ({
  ok: true,
  downloads: Object.fromEntries(rows.map(item => [item.record_id, item])),
  revision,
})

/**
 * A browser for the store: a clock whose timers wait until the test runs them, progress reads that answer `answer`
 * and are counted, and the stand-in EventSource. Everything is put back when the test ends.
 */
function fakeBrowser(t: TestContext) {
  const original = {
    window: globalThis.window,
    fetch: globalThis.fetch,
    EventSource: globalThis.EventSource,
    BroadcastChannel: globalThis.BroadcastChannel,
  }
  const pending = new Map<number, { callback: () => void; delay: number }>()
  let next = 0
  globalThis.window = {
    setTimeout: (callback: () => void, delay = 0) => {
      pending.set(++next, { callback, delay })
      return next
    },
    clearTimeout: (id: number | undefined) => {
      if (id !== undefined) pending.delete(id)
    },
    dispatchEvent: () => true,
    addEventListener: () => {},
  } as unknown as Window & typeof globalThis
  const feed = fakeStatusFeed()
  const store = createDownloadStore(liveEvents, feed)
  const browser = {
    store,
    /** The status the store follows, which the test reports by hand. */
    feed,
    answer: progress('r1', row('one')),
    reads: 0,
    /** The delays of the timers waiting now. */
    delays: () => [...pending.values()].map(timer => timer.delay),
    /** Runs every timer waiting now. */
    runAll() {
      const due = [...pending.values()]
      pending.clear()
      for (const timer of due) timer.callback()
    },
    stream: () => FakeEventSource.opened.at(-1) as FakeEventSource,
    /** Gives the store a reader until the test ends. */
    subscribe() {
      unsubscribe = store.subscribeDownloads(() => {})
    },
  }
  let unsubscribe = () => {}
  globalThis.fetch = async () => {
    browser.reads++
    return Response.json(browser.answer)
  }
  FakeEventSource.opened = []
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource
  // A tab of its own: sharing the stream between tabs is the event client's business, tested with it.
  globalThis.BroadcastChannel = undefined as unknown as typeof BroadcastChannel
  t.after(() => {
    unsubscribe()
    globalThis.window = original.window
    globalThis.fetch = original.fetch
    globalThis.EventSource = original.EventSource
    globalThis.BroadcastChannel = original.BroadcastChannel
  })
  return browser
}

test('downloads events reach the store, which polls nothing while the stream is connected', async t => {
  const browser = fakeBrowser(t)
  browser.subscribe()
  await settle()
  assert.equal(browser.reads, 1, 'The store reads once as it starts')
  assert.equal(FakeEventSource.opened.length, 1, 'and follows the event stream')
  browser.stream().open()
  assert.deepEqual(browser.delays(), [WATCH_MS], 'While the stream is connected no poll waits, only its watch')

  browser.stream().send('downloads', progress('r2', row('one', { progress: 0.75 }), row('two')))
  assert.equal(browser.store.getDownloadSnapshot().one.progress, 0.75)
  assert.equal(browser.store.getDownloadSnapshot().two.phase, 'downloading')

  browser.feed.report({ active_downloads: { count: 2, revision: 'r2', finished: '' } })
  await settle()
  assert.equal(browser.reads, 1, 'A status naming the revision the event carried asks nothing')
  assert.deepEqual(browser.delays(), [WATCH_MS])

  await browser.store.reloadDownloads()
  assert.equal(browser.reads, 2, 'A download command still refreshes progress at once')
  assert.deepEqual(browser.delays(), [WATCH_MS], 'and leaves no poll waiting')
})

test('an event repeating the progress keeps the snapshot, and one changing a download keeps the others', async t => {
  const browser = fakeBrowser(t)
  browser.subscribe()
  await settle()
  const stream = browser.stream()
  stream.open()
  stream.send('downloads', progress('r2', row('one'), row('two')))
  const shown = browser.store.getDownloadSnapshot()
  stream.send('downloads', progress('r2', row('one'), row('two')))
  assert.equal(browser.store.getDownloadSnapshot(), shown, 'A repeated event keeps the snapshot object')

  stream.send('downloads', progress('r3', row('one', { progress: 0.9 }), row('two')))
  assert.notEqual(browser.store.getDownloadSnapshot(), shown)
  assert.equal(browser.store.getDownloadSnapshot().two, shown.two, 'An unchanged download keeps its object')
  assert.equal(browser.store.getDownloadSnapshot().one.progress, 0.9)
})

test('progress older than what the store holds is ignored, wherever it comes from', async t => {
  const browser = fakeBrowser(t)
  browser.answer = progress('boot:5', row('one'))
  browser.subscribe()
  await settle()
  const stream = browser.stream()
  stream.open()
  // Read before a download was removed in another browser, and arriving after the read that saw it go.
  stream.send('downloads', progress('boot:4', row('one'), row('gone')))
  assert.equal(browser.store.getDownloadSnapshot().gone, undefined)

  stream.send('downloads', progress('boot:5', row('one', { progress: 0.6 })))
  assert.equal(browser.store.getDownloadSnapshot().one.progress, 0.6, 'progress of the same ledger revision is taken')
  stream.send('downloads', progress('restarted:1', row('two')))
  assert.deepEqual(
    Object.keys(browser.store.getDownloadSnapshot()),
    ['two'],
    'as is progress from a server started again',
  )
})

test('invalidating progress drops the reads on their way and reads again while the store has readers', async t => {
  const browser = fakeBrowser(t)
  // Each read waits until the test answers it.
  const answers: ((answer: AllDownloadProgress) => void)[] = []
  globalThis.fetch = async () => {
    browser.reads++
    return new Promise<Response>(resolve => answers.push(answer => resolve(Response.json(answer))))
  }
  const stop = browser.store.subscribeDownloads(() => {})
  t.after(stop)
  await settle()
  assert.equal(browser.reads, 1, 'The store reads once as it starts')

  browser.store.invalidateDownloadProgress()
  await settle()
  assert.equal(browser.reads, 2, 'Invalidating reads again at once, beside the read on its way')
  answers[0](progress('invalidated:1', row('before')))
  await settle()
  assert.equal(browser.store.getDownloadSnapshot().before, undefined, 'The read already on its way is dropped')
  answers[1](progress('invalidated:2', row('after')))
  await settle()
  assert.equal(
    browser.store.getDownloadSnapshot().after?.phase,
    'downloading',
    'The read sent after invalidating is taken',
  )

  stop()
  browser.store.invalidateDownloadProgress()
  await settle()
  assert.equal(browser.reads, 2, 'A store without readers reads nothing')
})
