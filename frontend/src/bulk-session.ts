import type { DownloadCancelResult, DownloadUnitFailure } from '../../shared/download-contracts.js'
import { errorMessage } from '../../shared/errors.js'
import type { DownloadAcknowledge, DownloadJobStatus } from './api.js'
import type { BulkJobStore } from './bulk-job-store.js'
import type { BulkOperation } from './bulk-operation.js'
import type { Submission, SubmissionPort } from './bulk-review.js'
import type { Notify } from './release-actions.js'
import type { ResultItem } from './types.js'

export type BulkAction = 'start' | 'cancel'

export type BulkScope = 'filtered' | 'all'

export interface BulkReviewSnapshot {
  filtered: ResultItem[]
  all: ResultItem[]
  counts: { filtered: number; all: number }
  description: string
}

export interface BulkSessionView {
  reviewing: BulkAction | null
  busy: BulkAction | null
  locked: boolean
  operationShown: boolean
  scope: BulkScope
  scopeLocked: boolean
  results: ResultItem[]
  counts: { filtered: number; all: number }
  description: string
}

export interface BulkSessionPorts {
  api: {
    startDownloadJob(planId: string, acknowledge?: DownloadAcknowledge): Promise<{ job_id: string }>
    cancelDownloads(recordIds: string[], deleteFiles: boolean): Promise<DownloadCancelResult>
  }
  jobs: Pick<BulkJobStore, 'followDownloadJob'>
  operation: BulkOperation
  downloads: { invalidateDownloadProgress(): void }
  notify: Notify
}

export interface BulkSession {
  subscribe(this: void, listener: () => void): () => void
  getSnapshot(this: void): BulkSessionView
  submission: SubmissionPort
  open(this: void, action: BulkAction, covered: BulkReviewSnapshot): void
  close(this: void): void
  setScope(this: void, scope: BulkScope): void
  start(this: void, planId: string, acknowledge: DownloadAcknowledge): Promise<void>
  cancel(this: void, recordIds: string[], deleteFiles: boolean): Promise<void>
}

const NO_RESULTS: ResultItem[] = []
const NO_COUNTS = { filtered: 0, all: 0 }

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

function describeFailures(failures: DownloadUnitFailure[]): string {
  const shown = failures.slice(0, 3).map(failure => `${failure.label} — ${failure.error}`)
  return shown.join('; ') + (failures.length > 3 ? `; and ${failures.length - 3} more` : '')
}

function batchMessage({ added, existing, failures }: DownloadJobStatus): {
  message: string
  tone: Parameters<Notify>[1]
} {
  if (!added.length && !existing.length)
    return failures.length
      ? {
          message: `${plural(failures.length, 'download')} could not be added: ${describeFailures(failures)}`,
          tone: 'error',
        }
      : { message: 'Selected releases are already queued or no longer upgradable', tone: 'info' }
  const parts = [added.length ? `Sent ${plural(added.length, 'download')}` : 'Nothing new was sent']
  if (existing.length) parts.push(`${existing.length} already queued`)
  if (failures.length) parts.push(`${failures.length} failed: ${describeFailures(failures)}`)
  return {
    message: parts.join('; '),
    tone: failures.length ? (added.length ? 'info' : 'error') : added.length ? 'success' : 'info',
  }
}

function cancelMessage(
  result: DownloadCancelResult,
  deleteFiles: boolean,
): { message: string; tone: Parameters<Notify>[1] } {
  const removed = result.removed.length
  const failed = result.failures.length
  return {
    message: removed
      ? `Cancelled ${plural(removed, 'download')}; ${deleteFiles ? 'downloaded files were deleted' : 'files were kept'}${failed ? `; ${failed} could not be removed` : ''}`
      : 'No downloads were removed',
    tone: failed ? 'info' : 'success',
  }
}

export function createBulkSession({ api, jobs, operation, downloads, notify }: BulkSessionPorts): BulkSession {
  let reviewing: BulkAction | null = null
  let busy: BulkAction | null = null
  let scope: BulkScope = 'filtered'
  let covered: BulkReviewSnapshot | null = null
  let jobStarted = false
  let job: DownloadJobStatus | null = null
  let submission: Submission = { job: null, busy: false }

  const readers = new Set<() => void>()
  const submissionReaders = new Set<() => void>()
  let view: BulkSessionView | null = null
  let stopOperation: (() => void) | undefined
  let seenRequest = 0

  const tell = (set: Set<() => void>) => {
    for (const listener of [...set]) listener()
  }
  const locked = () => busy !== null || operation.isRunning()
  const scopeLocked = () => busy !== null || jobStarted

  const build = (): BulkSessionView => ({
    reviewing,
    busy,
    locked: locked(),
    operationShown: operation.isShown(),
    scope,
    scopeLocked: scopeLocked(),
    results: covered ? (scope === 'filtered' ? covered.filtered : covered.all) : NO_RESULTS,
    counts: covered?.counts ?? NO_COUNTS,
    description: covered?.description || 'Current library results',
  })
  const current = (shown: BulkSessionView) => shown.locked === locked() && shown.operationShown === operation.isShown()
  const getSnapshot = () => {
    if (!view || !current(view)) view = build()
    return view
  }
  const changed = () => {
    view = null
    tell(readers)
  }

  const submit = () => {
    const starting = busy === 'start'
    if (submission.job === job && submission.busy === starting) return
    submission = { job, busy: starting }
    tell(submissionReaders)
  }
  const follow = (next: DownloadJobStatus) => {
    job = next
    submit()
  }

  const onOperation = () => {
    const request = operation.reviewRequest()
    if (request !== seenRequest) {
      seenRequest = request
      reviewing = 'start'
      return changed()
    }
    if (view && !current(view)) changed()
  }

  const run = async (action: BulkAction, total: number, work: () => Promise<void>) => {
    if (locked()) return
    busy = action
    submit()
    changed()
    try {
      await work()
    } catch (error) {
      notify(`Bulk ${action === 'start' ? 'download' : 'cancel'} failed: ${errorMessage(error)}`, 'error')
      operation.failed(action, total, errorMessage(error))
    } finally {
      busy = null
      submit()
      changed()
    }
  }

  return {
    subscribe(listener) {
      readers.add(listener)
      if (!stopOperation) {
        seenRequest = operation.reviewRequest()
        stopOperation = operation.subscribe(onOperation)
      }
      return () => {
        readers.delete(listener)
        if (readers.size) return
        stopOperation?.()
        stopOperation = undefined
      }
    },
    getSnapshot,
    submission: {
      get: () => submission,
      subscribe(listener) {
        submissionReaders.add(listener)
        return () => void submissionReaders.delete(listener)
      },
    },
    open(action, next) {
      operation.resetReview()
      scope = 'filtered'
      covered = next
      job = null
      jobStarted = false
      reviewing = action
      submit()
      changed()
    },
    close() {
      if (reviewing === null) return
      reviewing = null
      changed()
    },
    setScope(next) {
      if (next === scope || scopeLocked()) return
      scope = next
      changed()
    },
    start: (planId, acknowledge) =>
      run('start', 0, async () => {
        operation.downloadStarting()
        const { job_id } = await api.startDownloadJob(planId, acknowledge)
        jobStarted = true
        changed()
        const finished = await jobs.followDownloadJob(job_id, follow)
        const { message, tone } = batchMessage(finished)
        notify(message, tone)
        downloads.invalidateDownloadProgress()
      }),
    cancel: (recordIds, deleteFiles) =>
      run('cancel', recordIds.length, async () => {
        const total = recordIds.length
        operation.cancelStarting(total)
        const result = await api.cancelDownloads(recordIds, deleteFiles)
        const { message, tone } = cancelMessage(result, deleteFiles)
        notify(message, tone)
        operation.cancelFinished(result, total, deleteFiles)
        downloads.invalidateDownloadProgress()
        if (!result.failures.length) reviewing = null
      }),
  }
}
