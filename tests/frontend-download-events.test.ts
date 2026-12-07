// The browser's download store over the live event stream, without React or a browser: the tab's event client opens a
// stand-in for the browser's EventSource that the test feeds and drops, and the store's polls are counted. The tab
// shares its stream with no other tab.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { invalidateDownloadProgress, type AllDownloadProgress, type DownloadProgress } from '../frontend/src/api.js'
import {
  getDownloadSnapshot,
  observeActiveDownloads,
  reloadDownloads,
  subscribeDownloads,
} from '../frontend/src/download-store.js'

/** A stand-in for the browser's EventSource that the test opens, feeds and drops. */
class FakeEventSource extends EventTarget {
  static opened: FakeEventSource[] = []
  readyState = 0
  constructor(readonly url: string) {
    super()
    FakeEventSource.opened.push(this)
  }
  open() {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }
  send(event: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }))
  }
  /** Drops the stream as a dropped connection does: the browser tries to reconnect. */
  drop() {
    this.readyState = 0
    this.dispatchEvent(new Event('error'))
  }
  close() {
    this.readyState = 2
  }
}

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
  const browser = {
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
      unsubscribe = subscribeDownloads(() => {})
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
  invalidateDownloadProgress()
  t.after(() => {
    unsubscribe()
    // The next test starts from a status that reports nothing on its way.
    observeActiveDownloads({ count: 0, revision: 'idle', finished: '' })
    globalThis.window = original.window
    globalThis.fetch = original.fetch
    globalThis.EventSource = original.EventSource
    globalThis.BroadcastChannel = original.BroadcastChannel
    invalidateDownloadProgress()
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
  assert.deepEqual(browser.delays(), [], 'While the stream is connected no poll waits')

  browser.stream().send('downloads', progress('r2', row('one', { progress: 0.75 }), row('two')))
  assert.equal(getDownloadSnapshot().one.progress, 0.75)
  assert.equal(getDownloadSnapshot().two.phase, 'downloading')

  observeActiveDownloads({ count: 2, revision: 'r2', finished: '' })
  browser.runAll()
  await settle()
  assert.equal(browser.reads, 1, 'A status naming the revision the event carried asks nothing')
  assert.deepEqual(browser.delays(), [])

  await reloadDownloads()
  assert.equal(browser.reads, 2, 'A download command still refreshes progress at once')
  assert.deepEqual(browser.delays(), [], 'and leaves no poll waiting')
})

test('an event repeating the progress keeps the snapshot, and one changing a download keeps the others', async t => {
  const browser = fakeBrowser(t)
  browser.subscribe()
  await settle()
  const stream = browser.stream()
  stream.open()
  stream.send('downloads', progress('r2', row('one'), row('two')))
  const shown = getDownloadSnapshot()
  stream.send('downloads', progress('r2', row('one'), row('two')))
  assert.equal(getDownloadSnapshot(), shown, 'A repeated event keeps the snapshot object')

  stream.send('downloads', progress('r3', row('one', { progress: 0.9 }), row('two')))
  assert.notEqual(getDownloadSnapshot(), shown)
  assert.equal(getDownloadSnapshot().two, shown.two, 'An unchanged download keeps its object')
  assert.equal(getDownloadSnapshot().one.progress, 0.9)
})

test('when the stream drops the store polls at once and on, and stops again once it reconnects', async t => {
  const browser = fakeBrowser(t)
  browser.subscribe()
  await settle()
  browser.stream().open()
  assert.equal(browser.reads, 1)

  browser.answer = progress('r2', row('one', { progress: 0.8 }))
  browser.stream().drop()
  await settle()
  assert.equal(browser.reads, 2, 'A dropped stream is followed by a read at once')
  assert.equal(getDownloadSnapshot().one.progress, 0.8)
  assert.deepEqual(browser.delays(), [3000], 'and by polling at the pace of a moving download')
  browser.runAll()
  await settle()
  assert.equal(browser.reads, 3)

  browser.stream().open()
  assert.deepEqual(browser.delays(), [], 'A reconnected stream stops the polling')
  browser.runAll()
  await settle()
  assert.equal(browser.reads, 3)
})
