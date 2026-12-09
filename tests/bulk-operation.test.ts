import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { DownloadJobStatus } from '../frontend/src/api.js'
import { createBulkJobStore } from '../frontend/src/bulk-job-store.js'
import { createBulkOperation } from '../frontend/src/bulk-operation.js'
import { fakeLiveEvents, fakeStatusFeed } from './support/live-stream.js'

function unit(name: string) {
  return {
    unit_id: `torrent:${name}`,
    protocol: 'torrent' as const,
    source_hash: name.padEnd(40, '0'),
    label: name,
    selections: [{ key: name, release: 0 }],
  }
}

function job(id: string | null, changes: Partial<DownloadJobStatus> = {}): DownloadJobStatus {
  return {
    id,
    ok: true,
    finished: false,
    pending: [],
    added: [],
    existing: [],
    failures: [],
    targets: [],
    ...changes,
  }
}

/**
 * The operation banner of a tab of its own, over a bulk-job store whose event stream never connects and whose job reads
 * answer `answer` (by the ID read, or `latest`); `paths` lists the jobs read. A reload is another tab over the same
 * `stored` dismissal.
 */
function tab(answer: (path: string) => DownloadJobStatus, stored = new Map<string, string>()) {
  const { page, events } = fakeLiveEvents({ eventSource: false })
  const paths: string[] = []
  const jobs = createBulkJobStore({
    events,
    statuses: fakeStatusFeed(),
    page: page.page,
    read: async id => {
      paths.push(id ?? 'latest')
      return answer(id ?? 'latest')
    },
  })
  const banner = createBulkOperation({
    jobs,
    storage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => void stored.set(key, value) },
  })
  return {
    banner,
    jobs,
    paths,
    stored,
    async tick() {
      page.runAll()
      await settle()
      await settle()
    },
  }
}

const failure = (name: string) => ({ ...unit(name), code: 'client_error', error: `${name} timed out` })

test('a live batch shows its progress and then its outcome, failures included', async () => {
  let current = job(null, { finished: true })
  const { banner, jobs, tick } = tab(() => current)
  const unsubscribe = banner.subscribe(() => {})
  try {
    await settle()
    banner.downloadStarting()
    assert.equal(banner.getSnapshot().operation?.message, 'Starting downloads…')
    assert.equal(banner.getSnapshot().operation?.phase, 'running')
    assert.equal(banner.getSnapshot().reviewAvailable, true, 'The batch started here can be reviewed')

    current = job('live-job', { pending: [unit('a'), unit('b'), unit('c')] })
    const finished = jobs.followDownloadJob('live-job')
    await settle()
    await settle()
    assert.deepEqual(
      { ...banner.getSnapshot().operation, failures: undefined },
      {
        action: 'start',
        phase: 'running',
        settled: 0,
        total: 3,
        added: 0,
        failed: 0,
        failures: undefined,
        jobId: 'live-job',
        message: '0 sent · 3 pending',
      },
    )

    current = job('live-job', {
      finished: true,
      added: [unit('a')],
      existing: [unit('b')],
      failures: [failure('c')],
    })
    await tick()
    await finished
    const operation = banner.getSnapshot().operation
    assert.equal(operation?.phase, 'warning')
    assert.equal(operation?.message, '1 sent · 1 already queued · 1 failed')
    assert.equal(`${operation?.settled}/${operation?.total}`, '3/3')
    assert.deepEqual(operation?.failures, [{ label: 'c', error: 'c timed out' }])
  } finally {
    unsubscribe()
  }
})

test('a reload restores the latest job with the banner a live batch would show', async () => {
  const restored = job('reloaded-job', {
    finished: true,
    added: [unit('a')],
    existing: [unit('b')],
    failures: [failure('c')],
  })
  const { banner, paths } = tab(() => restored)
  const unsubscribe = banner.subscribe(() => {})
  try {
    await settle()
    await settle()
    assert.deepEqual(paths, ['latest'])
    const operation = banner.getSnapshot().operation
    assert.equal(operation?.jobId, 'reloaded-job')
    assert.equal(operation?.phase, 'warning')
    assert.equal(operation?.message, '1 sent · 1 already queued · 1 failed')
    assert.equal(`${operation?.settled}/${operation?.total}`, '3/3')
  } finally {
    unsubscribe()
  }
})

test('a dismissed job stays dismissed after a reload, while a newer job appears', async () => {
  let current = job('dismissed-job', { finished: true, added: [unit('a')] })
  const first = tab(() => current)
  const stopFirst = first.banner.subscribe(() => {})
  await settle()
  await settle()
  assert.equal(first.banner.getSnapshot().operation?.jobId, 'dismissed-job')
  first.banner.dismiss()
  stopFirst()
  assert.equal(first.banner.getSnapshot().operation, null)
  assert.equal(first.stored.get('seadex-dismissed-download-job'), 'dismissed-job')

  // After a reload the dismissal is read back from storage, so the restored job stays hidden.
  current = job('dismissed-job', { finished: true, added: [unit('a')], existing: [unit('b')] })
  const reloaded = tab(() => current, first.stored)
  const unsubscribe = reloaded.banner.subscribe(() => {})
  try {
    await settle()
    await settle()
    assert.deepEqual(reloaded.paths, ['latest'])
    assert.equal(reloaded.banner.getSnapshot().operation, null)

    await reloaded.jobs.waitForDownloadJob(job('newer-job', { finished: true, existing: [unit('b')] }))
    const operation = reloaded.banner.getSnapshot().operation
    assert.equal(operation?.jobId, 'newer-job')
    assert.equal(operation?.message, '0 sent · 1 already queued')
    assert.equal(operation?.phase, 'success')
  } finally {
    unsubscribe()
  }
})

test('a bulk cancellation reports its outcome, and a failed request reports the error', () => {
  const { banner } = tab(() => job(null, { finished: true }))
  const unsubscribe = banner.subscribe(() => {})
  try {
    banner.cancelStarting(3)
    assert.equal(banner.getSnapshot().operation?.message, 'Removing selected incomplete downloads…')
    assert.equal(banner.getSnapshot().reviewAvailable, false, 'A cancellation has no download review to reopen')
    banner.cancelFinished(
      {
        ok: true,
        removed: [
          { record_id: 'r1', client: 'qbittorrent' },
          { record_id: 'r2', client: 'sabnzbd' },
        ],
        failures: [{ record_id: 'r3', client: 'qbittorrent', label: 'Show', error: 'Not found' }],
      },
      3,
      true,
    )
    assert.deepEqual(banner.getSnapshot().operation, {
      action: 'cancel',
      phase: 'warning',
      settled: 3,
      total: 3,
      added: 0,
      failed: 1,
      failures: [{ label: 'Show', error: 'Not found' }],
      message: 'Removed 2 downloads; files deleted',
    })

    banner.failed('cancel', 2, 'Network down')
    assert.deepEqual(banner.getSnapshot().operation, {
      action: 'cancel',
      phase: 'error',
      settled: 0,
      total: 2,
      added: 0,
      failed: 2,
      message: 'Network down',
    })
  } finally {
    unsubscribe()
  }
})

test('progress ticks of a running batch leave whether it runs, shows and asks for a review unchanged', async () => {
  let current = job(null, { finished: true })
  const { banner, jobs, tick } = tab(() => current)
  const unsubscribe = banner.subscribe(() => {})
  const readings = () => [banner.isRunning(), banner.isShown(), banner.reviewRequest()]
  try {
    await settle()
    assert.equal(banner.isRunning(), false)
    banner.downloadStarting()
    current = job('ticking-job', { pending: [unit('a'), unit('b'), unit('c')] })
    const finished = jobs.followDownloadJob('ticking-job')
    await settle()
    await settle()
    const reviewRequest = banner.reviewRequest()
    assert.deepEqual([banner.isRunning(), banner.isShown()], [true, true])

    const shown = banner.getSnapshot()
    current = job('ticking-job', { added: [unit('a')], pending: [unit('b'), unit('c')] })
    await tick()
    assert.notEqual(banner.getSnapshot(), shown, 'The banner follows the tick')
    assert.equal(banner.getSnapshot().operation?.message, '1 sent · 2 pending')
    assert.deepEqual(readings(), [true, true, reviewRequest])

    current = job('ticking-job', { added: [unit('a'), unit('b')], pending: [unit('c')] })
    await tick()
    assert.deepEqual(readings(), [true, true, reviewRequest])

    current = job('ticking-job', { finished: true, added: [unit('a'), unit('b'), unit('c')] })
    await tick()
    await finished
    assert.deepEqual([banner.isRunning(), banner.isShown()], [false, true], 'The outcome stays shown')

    banner.requestReview()
    assert.equal(banner.reviewRequest(), reviewRequest + 1)
    banner.dismiss()
    assert.equal(banner.isShown(), false)
  } finally {
    unsubscribe()
  }
})
