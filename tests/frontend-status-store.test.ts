import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { DownloadJobStatus } from '../frontend/src/api.js'
import { createBulkJobStore } from '../frontend/src/bulk-job-store.js'
import { createDownloadStore } from '../frontend/src/download-store.js'
import { resultsReadDue } from '../frontend/src/results-read.js'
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

  const taken: string[] = []
  const failures: string[] = []
  const stop = statuses.subscribeStatus({
    take: status => void taken.push(status.message),
    failed: error => void failures.push((error as Error).message),
  })
  t.after(stop)
  await settle()
  assert.equal(reads, 1, 'the first subscriber reads the status at once')
  assert.deepEqual(taken, ['Idle'], 'and is handed it')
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
  assert.deepEqual(failures, ['offline'], 'a failed read is handed over')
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

test('while polling during a scan, a slow results read is never dropped by the polls meanwhile, and at most one starts every ten seconds', async t => {
  let clock = 0
  let revision = 0
  const { page, events } = fakeLiveEvents({ eventSource: false })
  const statuses = createStatusStore({
    events,
    page: page.page,
    read: async () => idleStatus({ running: true, message: 'Scanning', results_revision: `r${++revision}` }),
  })
  let loaded: string | undefined
  let loadedAt = -60_000
  const started: string[] = []
  const shown: string[] = []
  const answers: (() => void)[] = []
  t.after(
    statuses.subscribeStatus({
      take: async status => {
        if (!resultsReadDue(status, { revision: loaded, loadedAt }, clock)) return
        started.push(status.results_revision!)
        await new Promise<void>(resolve => answers.push(resolve))
        loaded = status.results_revision
        loadedAt = clock
        shown.push(status.results_revision!)
      },
    }),
  )
  const poll = async () => {
    clock += 1500
    page.run(1500)
    await settle()
  }
  await settle()
  assert.deepEqual(started, ['r1'], 'the first status names results not read yet')

  for (let polls = 0; polls < 3; polls++) await poll()
  assert.deepEqual(started, ['r1'], 'the polls meanwhile start no other results read')
  answers.shift()!()
  await settle()
  assert.deepEqual(shown, ['r1'], 'and the results read on its way is taken')

  const readAt = clock
  while (clock + 1500 - readAt < 10_000) {
    await poll()
    assert.deepEqual(started, ['r1'], `no results read starts ${clock - readAt} ms after the last`)
  }
  await poll()
  assert.equal(started.length, 2, 'one more starts once ten seconds have passed')
  for (let polls = 0; polls < 3; polls++) await poll()
  answers.shift()!()
  await settle()
  assert.equal(started.length, 2, 'and no other starts while it is on its way')
  assert.deepEqual(shown, ['r1', started[1]], 'which is taken in turn')
})

test('results are read again once their revision moved, at once when no scan runs', () => {
  const shown = { revision: 'r1', loadedAt: 0 }
  assert.equal(resultsReadDue({ running: false, results_revision: 'r1' }, shown, 60_000), false)
  assert.equal(resultsReadDue({ running: false, results_revision: 'r2' }, shown, 1), true)
  assert.equal(resultsReadDue({ running: false }, shown, 1), true, 'a status naming no revision may be a new one')
  assert.equal(resultsReadDue({ running: true, results_revision: 'r1' }, shown, 60_000), false)
  assert.equal(resultsReadDue({ running: true, results_revision: 'r2' }, shown, 9999), false)
  assert.equal(resultsReadDue({ running: true, results_revision: 'r2' }, shown, 10_000), true)
})

test('a subscriber is not told of a failed read while it is still taking a status', async t => {
  let answered = false
  const failing: ((error: Error) => void)[] = []
  const { page, events } = fakeLiveEvents({ eventSource: false })
  const statuses = createStatusStore({
    events,
    page: page.page,
    read: () => {
      if (answered) return new Promise<Status>((_, reject) => failing.push(reject))
      answered = true
      return Promise.resolve(idleStatus({ running: true }))
    },
  })
  const failures: string[] = []
  const releases: (() => void)[] = []
  t.after(
    statuses.subscribeStatus({
      take: () => new Promise<void>(resolve => releases.push(resolve)),
      failed: error => void failures.push((error as Error).message),
    }),
  )
  await settle()

  page.run(1500)
  await settle()
  failing.shift()!(new Error('still taking'))
  await settle()
  assert.deepEqual(failures, [])

  page.run(3000)
  await settle()
  releases.shift()!()
  await settle()
  failing.shift()!(new Error('taken by now'))
  await settle()
  assert.deepEqual(failures, ['taken by now'], 'the read tried again is reported once it took the status')
})

test('a failed read that an event overtook is not reported, as the event is newer', async t => {
  const failing: ((error: Error) => void)[] = []
  const { page, events, stream } = fakeLiveEvents()
  const statuses = createStatusStore({
    events,
    page: page.page,
    read: () => new Promise<Status>((_, reject) => failing.push(reject)),
  })
  const taken: string[] = []
  const failures: unknown[] = []
  t.after(
    statuses.subscribeStatus({
      take: status => void taken.push(status.message),
      failed: error => void failures.push(error),
    }),
  )
  await settle()
  stream().open()
  stream().send('status', idleStatus({ message: 'Streamed' }))
  failing.shift()!(new Error('offline'))
  await settle()
  assert.deepEqual(taken, ['Streamed'])
  assert.deepEqual(failures, [])
})

function scanningPage(t: TestContext) {
  const { page, events, stream } = fakeLiveEvents()
  const asked: (string | undefined)[] = []
  const starts: ((answer: { ok: boolean; error?: string }) => void)[] = []
  const statuses = createStatusStore({
    events,
    page: page.page,
    read: async () => idleStatus({ scan_revision: 'run:1', error: 'refused' }),
    startScan: libraryKey => {
      asked.push(libraryKey)
      return new Promise(resolve => starts.push(resolve))
    },
  })
  const shown: string[] = []
  t.after(
    statuses.subscribeStatus({
      take: status => void shown.push(status.running ? status.message : (status.error ?? 'Idle')),
      starting: () => shown.push('Starting scan…'),
    }),
  )
  const answer = (value: { ok: boolean; error?: string }) => starts.shift()!(value)
  return { statuses, stream, shown, asked, answer }
}

test('a started scan shows as starting until its first status arrives', async t => {
  const { statuses, stream, shown, asked, answer } = scanningPage(t)
  await settle()
  stream().open()
  const started = statuses.startScan('Sonarr:item1')
  stream().send('status', idleStatus({ scan_revision: 'run:1', error: 'refused', next_check: 5 }))
  answer({ ok: true })
  await started
  assert.deepEqual(asked, ['Sonarr:item1'])
  assert.deepEqual(
    shown,
    ['refused', 'refused', 'Starting scan…'],
    'a status of the scan before says nothing of this one',
  )
  stream().send('status', idleStatus({ scan_revision: 'run:2', error: 'refused' }))
  assert.equal(shown.at(-1), 'refused')
})

test('a scan that ended before its start was answered never shows as starting', async t => {
  const { statuses, stream, shown, answer } = scanningPage(t)
  await settle()
  stream().open()
  const started = statuses.startScan()
  stream().send('status', idleStatus({ scan_revision: 'run:2', error: 'refused' }))
  answer({ ok: true })
  await started
  assert.deepEqual(shown, ['refused', 'refused'])
})

test('a scan the server refuses rejects with its reason and never shows as starting', async t => {
  const { statuses, shown, answer } = scanningPage(t)
  await settle()
  const started = statuses.startScan()
  answer({ ok: false, error: 'Scan already running' })
  await assert.rejects(started, /Scan already running/)
  assert.deepEqual(shown, ['refused'])
})
