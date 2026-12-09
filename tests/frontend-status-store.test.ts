// The status store, and the stores that take the status from it, without React or a browser: the tab runs on a page of
// its own whose clock the test runs, its event client opens a stand-in for the browser's EventSource that the test
// feeds and drops, and each store reads through a reader the test answers.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { DownloadJobStatus } from '../frontend/src/api.js'
import { createBulkJobStore } from '../frontend/src/bulk-job-store.js'
import { createDownloadStore } from '../frontend/src/download-store.js'
import { createStatusStore } from '../frontend/src/status-store.js'
import type { Status } from '../frontend/src/types.js'
import { fakeLiveEvents, idleStatus } from './support/live-stream.js'

test('every subscriber is handed each status at once, while one still taking a status is handed only the latest after it', async t => {
  const { page, events, stream } = fakeLiveEvents()
  const statuses = createStatusStore({ events, page: page.page, read: async () => idleStatus({ message: 'Read' }) })
  const slow: string[] = []
  const releases: (() => void)[] = []
  const quick: string[] = []
  const observed: string[] = []
  t.after(
    statuses.subscribeStatus({
      take: status => {
        slow.push(status.message)
        // A results read on its way, answered when the test says.
        return new Promise<void>(resolve => releases.push(resolve))
      },
    }),
  )
  t.after(statuses.subscribeStatus({ take: status => void quick.push(status.message) }))
  t.after(statuses.observeStatus(status => observed.push(status.message)))
  await settle()
  stream().open()
  releases.shift()!()
  await settle()

  for (const message of ['Scanning 1', 'Scanning 2', 'Scanning 3']) stream().send('status', idleStatus({ message }))
  assert.deepEqual(quick, ['Read', 'Scanning 1', 'Scanning 2', 'Scanning 3'], 'a quick subscriber waits for nobody')
  assert.deepEqual(observed, quick, 'nor does an observer')
  assert.deepEqual(slow, ['Read', 'Scanning 1'], 'a subscriber still taking a status is handed no other meanwhile')

  releases.shift()!()
  await settle()
  assert.deepEqual(slow, ['Read', 'Scanning 1', 'Scanning 3'], 'and then only the latest of those that waited')
})

test('the status is followed only while anyone subscribes, read at once, paced by what the server does and read again soon after a failure', async t => {
  let answer: Status | undefined = idleStatus()
  let reads = 0
  const read = async () => {
    reads++
    if (!answer) throw new Error('offline')
    return answer
  }
  const { page, events } = fakeLiveEvents()
  const statuses = createStatusStore({ events, page: page.page, read })
  const observed: string[] = []
  t.after(statuses.observeStatus(status => observed.push(status.message)))
  await settle()
  assert.equal(reads, 0, 'an observer alone follows nothing')

  let asks = 0
  const taken: [string, number][] = []
  const failures: [unknown, number][] = []
  const stop = statuses.subscribeStatus({
    asking: () => ++asks,
    take: (status, asked) => void taken.push([status.message, asked]),
    failed: (error, asked) => void failures.push([error, asked]),
  })
  t.after(stop)
  await settle()
  assert.equal(reads, 1, 'the first subscriber reads the status at once')
  assert.deepEqual(taken, [['Idle', 1]], 'handed with what the subscriber noted as the read was asked')
  assert.deepEqual(observed, ['Idle'], 'and observers are handed it too')
  assert.notEqual(statuses.getStatusUpdatedAt(), null)
  assert.deepEqual(page.delays(), [10_000, 30_000], 'an idle server is asked again in ten seconds')

  answer = idleStatus({ running: true, message: 'Scanning' })
  page.run(10_000)
  await settle()
  assert.deepEqual(page.delays(), [1500, 30_000], 'a running scan is followed at its faster pace')
  answer = idleStatus({ usenet_prefetch: { running: true, checked: 1, total: 4 } })
  page.run(1500)
  await settle()
  assert.deepEqual(page.delays(), [4000, 30_000], 'a background search at its own')

  answer = undefined
  page.run(4000)
  await settle()
  assert.deepEqual(
    failures.map(([, asked]) => asked),
    [4],
    'a failed read is handed over with what was noted for it',
  )
  assert.deepEqual(
    page.delays(),
    [3000, 30_000],
    'and read again soon, while the stream that never connected is watched',
  )

  const seen: (Date | null)[] = []
  t.after(statuses.subscribeStatusUpdatedAt(() => seen.push(statuses.getStatusUpdatedAt())))
  stop()
  assert.deepEqual(seen, [null], 'once nobody follows, the time of the last answer is forgotten')
  assert.deepEqual(page.delays(), [], 'and nothing more is read')
})

test('a download removed in another tab is read while polling is parked, with nothing else following the status', async t => {
  let ledger = 'boot:1'
  const reads = { status: 0, downloads: 0 }
  const { page, events, stream } = fakeLiveEvents()
  const statuses = createStatusStore({
    events,
    page: page.page,
    read: async () => {
      reads.status++
      return idleStatus({ active_downloads: { count: 0, revision: ledger, finished: ledger } })
    },
  })
  const downloads = createDownloadStore({
    events,
    statuses,
    page: page.page,
    read: async () => {
      reads.downloads++
      return { ok: true, downloads: {}, revision: ledger }
    },
  })
  t.after(downloads.subscribeDownloads(() => undefined))
  await settle()
  assert.equal(reads.status, 1, 'a download reader follows the status')
  assert.equal(reads.downloads, 1)
  stream().open()
  assert.deepEqual(page.delays(), [30_000], 'while the stream is connected nothing is polled')

  ledger = 'boot:2'
  stream().send('status', idleStatus({ active_downloads: { count: 0, revision: ledger, finished: ledger } }))
  await settle()
  assert.equal(reads.downloads, 2, 'a ledger no event carried is read at once')
  assert.deepEqual(page.delays(), [30_000], 'and polling stays parked')
})

test('a bulk job started in another tab is followed, with nothing else following the status', async t => {
  const job = (id: string, finished: boolean): DownloadJobStatus => ({
    ok: true,
    id,
    finished,
    pending: [],
    added: [],
    failures: [],
    existing: [],
    targets: [],
  })
  let running: string | null = null
  let statusReads = 0
  const jobsRead: string[] = []
  const { page, events } = fakeLiveEvents()
  const statuses = createStatusStore({
    events,
    page: page.page,
    read: async () => {
      statusReads++
      return idleStatus({ active_download_job_id: running })
    },
  })
  const jobs = createBulkJobStore({
    events,
    statuses,
    page: page.page,
    read: async id => {
      jobsRead.push(id ?? 'latest')
      return id ? job(id, false) : job('earlier-job', true)
    },
  })
  const seen: string[] = []
  t.after(jobs.watchDownloadJob(shown => seen.push(`${shown.id}:${shown.finished}`)))
  await settle()
  assert.equal(statusReads, 1, 'a job watcher follows the status')
  assert.deepEqual(seen, ['earlier-job:true'])

  running = 'other-tab-job'
  page.run(10_000)
  await settle()
  await settle()
  assert.equal(jobsRead.filter(id => id === 'other-tab-job').length, 1, 'the job the status names is read')
  assert.deepEqual(seen, ['earlier-job:true', 'other-tab-job:false'], 'and shown')
  assert.ok(page.delays().includes(700), 'and followed until it finishes')
})
