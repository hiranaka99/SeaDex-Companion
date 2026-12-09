// The status store, and the stores that take the status from it, without React or a browser: the tab's event client
// opens a stand-in for the browser's EventSource that the test feeds and drops, and every request is answered by path.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { DownloadJobStatus } from '../frontend/src/api.js'
import { createBulkJobStore } from '../frontend/src/bulk-job-store.js'
import { createDownloadStore } from '../frontend/src/download-store.js'
import { createStatusStore } from '../frontend/src/status-store.js'
import type { Status } from '../frontend/src/types.js'
import { fakeLiveEvents, fakeRequests, idleStatus, useFakeTimers } from './support/live-stream.js'

test('every subscriber is handed each status at once, while one still taking a status is handed only the latest after it', async t => {
  const clock = useFakeTimers(t)
  fakeRequests(t, { '/api/status': () => idleStatus({ message: 'Read' }) })
  const { events, stream } = fakeLiveEvents()
  const statuses = createStatusStore(events)
  const slow: string[] = []
  const releases: (() => void)[] = []
  const quick: string[] = []
  const observed: string[] = []
  clock.stopping(
    statuses.subscribeStatus({
      take: status => {
        slow.push(status.message)
        // A results read on its way, answered when the test says.
        return new Promise<void>(resolve => releases.push(resolve))
      },
    }),
  )
  clock.stopping(statuses.subscribeStatus({ take: status => void quick.push(status.message) }))
  clock.stopping(statuses.observeStatus(status => observed.push(status.message)))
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
  const clock = useFakeTimers(t)
  let answer: Status | undefined = idleStatus()
  const requests = fakeRequests(t, { '/api/status': () => answer })
  const { events } = fakeLiveEvents()
  const statuses = createStatusStore(events)
  const observed: string[] = []
  clock.stopping(statuses.observeStatus(status => observed.push(status.message)))
  await settle()
  assert.equal(requests.count('/api/status'), 0, 'an observer alone follows nothing')

  let asks = 0
  const taken: [string, number][] = []
  const failures: [unknown, number][] = []
  const stop = statuses.subscribeStatus({
    asking: () => ++asks,
    take: (status, asked) => void taken.push([status.message, asked]),
    failed: (error, asked) => void failures.push([error, asked]),
  })
  clock.stopping(stop)
  await settle()
  assert.equal(requests.count('/api/status'), 1, 'the first subscriber reads the status at once')
  assert.deepEqual(taken, [['Idle', 1]], 'handed with what the subscriber noted as the read was asked')
  assert.deepEqual(observed, ['Idle'], 'and observers are handed it too')
  assert.notEqual(statuses.getStatusUpdatedAt(), null)
  assert.deepEqual(clock.delays(), [10_000, 30_000], 'an idle server is asked again in ten seconds')

  answer = idleStatus({ running: true, message: 'Scanning' })
  clock.run(10_000)
  await settle()
  assert.deepEqual(clock.delays(), [1500, 30_000], 'a running scan is followed at its faster pace')
  answer = idleStatus({ usenet_prefetch: { running: true, checked: 1, total: 4 } })
  clock.run(1500)
  await settle()
  assert.deepEqual(clock.delays(), [4000, 30_000], 'a background search at its own')

  answer = undefined
  clock.run(4000)
  await settle()
  assert.deepEqual(
    failures.map(([, asked]) => asked),
    [4],
    'a failed read is handed over with what was noted for it',
  )
  assert.deepEqual(
    clock.delays(),
    [3000, 30_000],
    'and read again soon, while the stream that never connected is watched',
  )

  const seen: (Date | null)[] = []
  clock.stopping(statuses.subscribeStatusUpdatedAt(() => seen.push(statuses.getStatusUpdatedAt())))
  stop()
  assert.deepEqual(seen, [null], 'once nobody follows, the time of the last answer is forgotten')
  assert.deepEqual(clock.delays(), [], 'and nothing more is read')
})

test('a download removed in another tab is read while polling is parked, with nothing else following the status', async t => {
  const clock = useFakeTimers(t)
  let ledger = 'boot:1'
  const requests = fakeRequests(t, {
    '/api/status': () => idleStatus({ active_downloads: { count: 0, revision: ledger, finished: ledger } }),
    '/api/downloads': () => ({ ok: true, downloads: {}, revision: ledger }),
  })
  const { events, stream } = fakeLiveEvents()
  const statuses = createStatusStore(events)
  const downloads = createDownloadStore(events, statuses)
  clock.stopping(downloads.subscribeDownloads(() => undefined))
  await settle()
  assert.equal(requests.count('/api/status'), 1, 'a download reader follows the status')
  assert.equal(requests.count('/api/downloads'), 1)
  stream().open()
  assert.deepEqual(clock.delays(), [30_000], 'while the stream is connected nothing is polled')

  ledger = 'boot:2'
  stream().send('status', idleStatus({ active_downloads: { count: 0, revision: ledger, finished: ledger } }))
  await settle()
  assert.equal(requests.count('/api/downloads'), 2, 'a ledger no event carried is read at once')
  assert.deepEqual(clock.delays(), [30_000], 'and polling stays parked')
})

test('a bulk job started in another tab is followed, with nothing else following the status', async t => {
  const clock = useFakeTimers(t)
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
  const requests = fakeRequests(t, {
    '/api/status': () => idleStatus({ active_download_job_id: running }),
    '/api/download-jobs/latest': () => job('earlier-job', true),
    '/api/download-jobs/other-tab-job': () => job('other-tab-job', false),
  })
  const { events } = fakeLiveEvents()
  const statuses = createStatusStore(events)
  const jobs = createBulkJobStore(events, statuses)
  const seen: string[] = []
  clock.stopping(jobs.watchDownloadJob(shown => seen.push(`${shown.id}:${shown.finished}`)))
  await settle()
  assert.equal(requests.count('/api/status'), 1, 'a job watcher follows the status')
  assert.deepEqual(seen, ['earlier-job:true'])

  running = 'other-tab-job'
  clock.run(10_000)
  await settle()
  await settle()
  assert.equal(requests.count('/api/download-jobs/other-tab-job'), 1, 'the job the status names is read')
  assert.deepEqual(seen, ['earlier-job:true', 'other-tab-job:false'], 'and shown')
  assert.ok(clock.delays().includes(700), 'and followed until it finishes')
})
