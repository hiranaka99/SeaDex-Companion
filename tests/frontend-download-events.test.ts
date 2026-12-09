// The browser's download store over the live event stream, without React or a browser: the tab runs on a page of its
// own whose clock the test runs, its event client opens a stand-in for the browser's EventSource that the test feeds
// and drops, and the store's progress reads are counted. The tab shares its stream with no other.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { AllDownloadProgress, DownloadProgress } from '../frontend/src/api.js'
import { createDownloadStore } from '../frontend/src/download-store.js'
import { fakeLiveEvents, fakeStatusFeed } from './support/live-stream.js'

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
 * A tab for the store: a page whose timers wait until the test runs them, progress reads that answer `answer` (or
 * what `read` answers, once a test replaces it) and are counted, and the stand-in event stream.
 */
function fakeTab(t: TestContext) {
  const { page, events, opened, stream } = fakeLiveEvents()
  const feed = fakeStatusFeed()
  const tab: {
    feed: typeof feed
    answer: AllDownloadProgress
    reads: number
    read: () => Promise<AllDownloadProgress>
    page: typeof page
    opened: typeof opened
    stream: typeof stream
    subscribe: () => void
    store: ReturnType<typeof createDownloadStore>
  } = {
    /** The status the store follows, which the test reports by hand. */
    feed,
    answer: progress('r1', row('one')),
    reads: 0,
    read: async (): Promise<AllDownloadProgress> => tab.answer,
    page,
    opened,
    stream,
    /** Gives the store a reader until the test ends. */
    subscribe() {
      t.after(tab.store.subscribeDownloads(() => {}))
    },
    store: createDownloadStore({
      events,
      statuses: feed,
      page: page.page,
      read: () => {
        tab.reads++
        return tab.read()
      },
    }),
  }
  return tab
}

test('downloads events reach the store, which polls nothing while the stream is connected', async t => {
  const tab = fakeTab(t)
  tab.subscribe()
  await settle()
  assert.equal(tab.reads, 1, 'The store reads once as it starts')
  assert.equal(tab.opened.length, 1, 'and follows the event stream')
  tab.stream().open()
  assert.deepEqual(tab.page.delays(), [WATCH_MS], 'While the stream is connected no poll waits, only its watch')

  tab.stream().send('downloads', progress('r2', row('one', { progress: 0.75 }), row('two')))
  assert.equal(tab.store.getDownloadSnapshot().one.progress, 0.75)
  assert.equal(tab.store.getDownloadSnapshot().two.phase, 'downloading')

  tab.feed.report({ active_downloads: { count: 2, revision: 'r2', finished: '' } })
  await settle()
  assert.equal(tab.reads, 1, 'A status naming the revision the event carried asks nothing')
  assert.deepEqual(tab.page.delays(), [WATCH_MS])

  await tab.store.reloadDownloads()
  assert.equal(tab.reads, 2, 'A download command still refreshes progress at once')
  assert.deepEqual(tab.page.delays(), [WATCH_MS], 'and leaves no poll waiting')
})

test('an event repeating the progress keeps the snapshot, and one changing a download keeps the others', async t => {
  const tab = fakeTab(t)
  tab.subscribe()
  await settle()
  const stream = tab.stream()
  stream.open()
  stream.send('downloads', progress('r2', row('one'), row('two')))
  const shown = tab.store.getDownloadSnapshot()
  stream.send('downloads', progress('r2', row('one'), row('two')))
  assert.equal(tab.store.getDownloadSnapshot(), shown, 'A repeated event keeps the snapshot object')

  stream.send('downloads', progress('r3', row('one', { progress: 0.9 }), row('two')))
  assert.notEqual(tab.store.getDownloadSnapshot(), shown)
  assert.equal(tab.store.getDownloadSnapshot().two, shown.two, 'An unchanged download keeps its object')
  assert.equal(tab.store.getDownloadSnapshot().one.progress, 0.9)
})

test('progress older than what the store holds is ignored, wherever it comes from', async t => {
  const tab = fakeTab(t)
  tab.answer = progress('boot:5', row('one'))
  tab.subscribe()
  await settle()
  const stream = tab.stream()
  stream.open()
  // Read before a download was removed in another browser, and arriving after the read that saw it go.
  stream.send('downloads', progress('boot:4', row('one'), row('gone')))
  assert.equal(tab.store.getDownloadSnapshot().gone, undefined)

  stream.send('downloads', progress('boot:5', row('one', { progress: 0.6 })))
  assert.equal(tab.store.getDownloadSnapshot().one.progress, 0.6, 'progress of the same ledger revision is taken')
  stream.send('downloads', progress('restarted:1', row('two')))
  assert.deepEqual(Object.keys(tab.store.getDownloadSnapshot()), ['two'], 'as is progress from a server started again')
})

test('invalidating progress drops the reads on their way and reads again while the store has readers', async t => {
  const tab = fakeTab(t)
  // Each read waits until the test answers it.
  const answers: ((answer: AllDownloadProgress) => void)[] = []
  tab.read = () => new Promise<AllDownloadProgress>(resolve => answers.push(resolve))
  const stop = tab.store.subscribeDownloads(() => {})
  t.after(stop)
  await settle()
  assert.equal(tab.reads, 1, 'The store reads once as it starts')

  tab.store.invalidateDownloadProgress()
  await settle()
  assert.equal(tab.reads, 2, 'Invalidating reads again at once, beside the read on its way')
  answers[0](progress('invalidated:1', row('before')))
  await settle()
  assert.equal(tab.store.getDownloadSnapshot().before, undefined, 'The read already on its way is dropped')
  answers[1](progress('invalidated:2', row('after')))
  await settle()
  assert.equal(tab.store.getDownloadSnapshot().after?.phase, 'downloading', 'The read sent after invalidating is taken')

  stop()
  tab.store.invalidateDownloadProgress()
  await settle()
  assert.equal(tab.reads, 2, 'A store without readers reads nothing')
})
