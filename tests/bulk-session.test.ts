import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { DownloadCancelResult, DownloadJobStatus } from '../shared/download-contracts.js'
import { createBulkJobStore } from '../frontend/src/bulk-job-store.js'
import { createBulkOperation } from '../frontend/src/bulk-operation.js'
import { createBulkSession, type BulkReviewSnapshot } from '../frontend/src/bulk-session.js'
import type { ResultItem } from '../frontend/src/types.js'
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
const failure = (name: string) => ({ ...unit(name), code: 'client_error', error: `${name} timed out` })

function job(id: string | null, changes: Partial<DownloadJobStatus> = {}): DownloadJobStatus {
  return { id, ok: true, finished: false, pending: [], added: [], existing: [], failures: [], targets: [], ...changes }
}

const result = (key: string) => ({ key, title: key }) as ResultItem
const SNAPSHOT: BulkReviewSnapshot = {
  filtered: [result('one'), result('two')],
  all: [result('one'), result('two'), result('three')],
  counts: { filtered: 2, all: 3 },
  description: 'Search: one',
}

function tab() {
  const { page, events } = fakeLiveEvents({ eventSource: false })
  const jobs = { current: job(null, { finished: true }) }
  const store = createBulkJobStore({
    events,
    statuses: fakeStatusFeed(),
    page: page.page,
    read: async () => jobs.current,
  })
  const stored = new Map<string, string>()
  const operation = createBulkOperation({
    jobs: store,
    storage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => void stored.set(key, value) },
  })
  const toasts: string[] = []
  const counts = { invalidated: 0 }
  const requests: unknown[][] = []
  let startJob: () => Promise<{ job_id: string }> = async () => ({ job_id: 'job-1' })
  let cancel: () => Promise<DownloadCancelResult> = async () => ({ ok: true, removed: [], failures: [] })
  const session = createBulkSession({
    api: {
      startDownloadJob: (planId, acknowledge) => {
        requests.push(['start', planId, acknowledge])
        return startJob()
      },
      cancelDownloads: (recordIds, deleteFiles) => {
        requests.push(['cancel', recordIds, deleteFiles])
        return cancel()
      },
    },
    jobs: store,
    operation,
    downloads: {
      invalidateDownloadProgress: () => {
        counts.invalidated++
      },
    },
    notify: (message, tone) => void toasts.push(`${tone}: ${message}`),
  })
  const stop = session.subscribe(() => {})
  return {
    session,
    operation,
    jobs,
    page,
    toasts,
    counts,
    requests,
    view: () => session.getSnapshot(),
    answerStart(answer: () => Promise<{ job_id: string }>) {
      startJob = answer
    },
    answerCancel(answer: () => Promise<DownloadCancelResult>) {
      cancel = answer
    },
    async finish(finished: DownloadJobStatus) {
      jobs.current = finished
      page.runAll()
      await settle()
      await settle()
    },
    stop,
  }
}

async function startBatch(t: ReturnType<typeof tab>, running = job('job-1', { pending: [unit('a'), unit('b')] })) {
  await settle()
  t.session.open('start', SNAPSHOT)
  t.jobs.current = running
  const started = t.session.start('plan-1', { whole_source: true })
  await settle()
  await settle()
  return { started }
}

test('a batch that sends every download says how many were sent, and reads the download progress again', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    assert.equal(t.view().busy, 'start')
    assert.deepEqual(t.requests, [['start', 'plan-1', { whole_source: true }]])
    await t.finish(job('job-1', { finished: true, added: [unit('a'), unit('b')] }))
    await started
    assert.deepEqual(t.toasts, ['success: Sent 2 downloads'])
    assert.equal(t.counts.invalidated, 1)
    assert.equal(t.view().busy, null)
    assert.equal(t.view().reviewing, 'start', 'The review stays open on its outcome')
  } finally {
    t.stop()
  }
})

test('a batch with failures says what was sent and what failed', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true, added: [unit('a')], failures: [failure('b')] }))
    await started
    assert.deepEqual(t.toasts, ['info: Sent 1 download; 1 failed: b — b timed out'])
  } finally {
    t.stop()
  }
})

test('a batch counts the downloads that were already queued apart from those it sent', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true, added: [unit('a')], existing: [unit('b'), unit('c')] }))
    await started
    assert.deepEqual(t.toasts, ['success: Sent 1 download; 2 already queued'])
  } finally {
    t.stop()
  }
})

test('a batch whose downloads were all queued already says nothing new was sent', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true, existing: [unit('a'), unit('b')] }))
    await started
    assert.deepEqual(t.toasts, ['info: Nothing new was sent; 2 already queued'])
  } finally {
    t.stop()
  }
})

test('a batch that sent some, found some queued and failed on others names all three and why they failed', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(
      job('job-1', { finished: true, added: [unit('a')], existing: [unit('b'), unit('c')], failures: [failure('d')] }),
    )
    await started
    assert.deepEqual(t.toasts, ['info: Sent 1 download; 2 already queued; 1 failed: d — d timed out'])
  } finally {
    t.stop()
  }
})

test('a batch that sent nothing says so beside what was queued and what failed', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true, existing: [unit('a')], failures: [failure('b')] }))
    await started
    assert.deepEqual(t.toasts, ['error: Nothing new was sent; 1 already queued; 1 failed: b — b timed out'])
  } finally {
    t.stop()
  }
})

test('a batch with nothing new says the releases are already queued', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true }))
    await started
    assert.deepEqual(t.toasts, ['info: Selected releases are already queued or no longer upgradable'])
  } finally {
    t.stop()
  }
})

test('a batch where every download failed says which could not be added', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true, failures: [failure('a'), failure('b')] }))
    await started
    assert.deepEqual(t.toasts, ['error: 2 downloads could not be added: a — a timed out; b — b timed out'])
  } finally {
    t.stop()
  }
})

test('a batch the server refuses to start says so, and the banner shows the error', async () => {
  const t = tab()
  t.answerStart(async () => {
    throw new Error('Plan expired')
  })
  try {
    await settle()
    t.session.open('start', SNAPSHOT)
    await t.session.start('plan-1', {})
    assert.deepEqual(t.toasts, ['error: Bulk download failed: Plan expired'])
    assert.equal(t.operation.getSnapshot().operation?.phase, 'error')
    assert.equal(t.operation.getSnapshot().reviewAvailable, true, 'The review can be reopened from the banner')
    assert.deepEqual([t.view().busy, t.view().reviewing, t.view().locked], [null, 'start', false])
    assert.equal(t.counts.invalidated, 0)
  } finally {
    t.stop()
  }
})

test('a cancellation that left downloads behind keeps its review open; one that removed them all closes it', async () => {
  const t = tab()
  const removed = { record_id: 'r1', client: 'qbittorrent' as const }
  try {
    await settle()
    t.session.open('cancel', SNAPSHOT)
    t.answerCancel(async () => ({
      ok: true,
      removed: [removed],
      failures: [{ record_id: 'r2', client: 'qbittorrent', label: 'Show', error: 'Not found' }],
    }))
    const cancelling = t.session.cancel(['r1', 'r2'], true)
    assert.equal(t.view().busy, 'cancel')
    await cancelling
    assert.deepEqual(t.requests, [['cancel', ['r1', 'r2'], true]])
    assert.deepEqual(t.toasts, ['info: Cancelled 1 download; downloaded files were deleted; 1 could not be removed'])
    assert.equal(t.view().reviewing, 'cancel', 'The review stays open on what could not be removed')
    assert.equal(t.operation.getSnapshot().operation?.message, 'Removed 1 download; files deleted')
    assert.equal(t.counts.invalidated, 1)

    t.answerCancel(async () => ({ ok: true, removed: [{ ...removed, record_id: 'r2' }], failures: [] }))
    await t.session.cancel(['r2'], false)
    assert.equal(t.toasts.at(-1), 'success: Cancelled 1 download; files were kept')
    assert.equal(t.view().reviewing, null)
  } finally {
    t.stop()
  }
})

test('one bulk action runs at a time, and none starts while a bulk operation runs elsewhere', async () => {
  const t = tab()
  try {
    await settle()
    assert.equal(t.view().locked, false)
    const { started } = await startBatch(t)
    assert.equal(t.view().locked, true)
    await t.session.cancel(['r1'], false)
    await t.session.start('plan-2', {})
    assert.equal(t.requests.length, 1, 'Nothing else is sent while the batch is being sent')
    await t.finish(job('job-1', { finished: true, added: [unit('a'), unit('b')] }))
    await started
    assert.equal(t.view().locked, false)

    t.operation.downloadStarting()
    assert.equal(t.view().locked, true)
    await t.session.cancel(['r1'], false)
    assert.equal(t.requests.length, 1)
  } finally {
    t.stop()
  }
})

test('the review covers the results of its scope, which no longer changes once a batch starts', async () => {
  const t = tab()
  try {
    await settle()
    t.session.open('start', SNAPSHOT)
    const opened = t.view()
    assert.deepEqual(
      [opened.scope, opened.results, opened.counts, opened.description],
      ['filtered', SNAPSHOT.filtered, SNAPSHOT.counts, 'Search: one'],
    )
    t.session.setScope('all')
    assert.equal(t.view().results, SNAPSHOT.all)

    const { started } = await startBatch(t)
    assert.deepEqual(
      [t.view().scope, t.view().scopeLocked],
      ['filtered', true],
      'Opening starts over in the page scope',
    )
    t.session.setScope('all')
    assert.equal(t.view().scope, 'filtered')
    await t.finish(job('job-1', { finished: true, added: [unit('a')] }))
    await started
    t.session.setScope('all')
    assert.equal(t.view().scope, 'filtered', 'The finished batch keeps its scope')

    t.session.open('start', SNAPSHOT)
    assert.equal(t.view().scopeLocked, false, 'A new review can choose its scope again')
  } finally {
    t.stop()
  }
})

test('the review reads the batch it started as it is started, runs and finishes', async () => {
  const t = tab()
  const seen: string[] = []
  const stopReading = t.session.submission.subscribe(() => {
    const { job: current, busy } = t.session.submission.get()
    seen.push(`${busy ? 'starting' : 'idle'}:${current ? `${current.id}:${current.finished}` : 'none'}`)
  })
  try {
    const { started } = await startBatch(t)
    t.session.close()
    await t.finish(job('job-1', { finished: true, added: [unit('a'), unit('b')] }))
    await started
    assert.deepEqual(seen, ['starting:none', 'starting:job-1:false', 'starting:job-1:true', 'idle:job-1:true'])

    t.operation.requestReview()
    assert.equal(t.view().reviewing, 'start')
    assert.equal(t.session.submission.get().job?.finished, true)

    t.session.open('start', SNAPSHOT)
    assert.deepEqual(t.session.submission.get(), { job: null, busy: false }, 'A new review starts with no batch')
  } finally {
    stopReading()
    t.stop()
  }
})
