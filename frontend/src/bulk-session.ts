// Bulk download session: one bulk download or bulk cancel, from opening its review to the batch finishing. It owns
// what the review covers and its scope, which review is open, starting and cancelling (one at a time), the job a
// started batch follows, and the messages each outcome gives. The library page opens a review with what it covers
// and reads whether bulk actions are available; the dialogs render its snapshot and send it commands, and the bulk
// review store reads the batch it started (`submission`) itself.
//
// It reaches the outside world only through `BulkSessionPorts`: the API, the tab's bulk-job store, the operation
// banner (`bulk-operation.ts`, which keeps its own module, read app-wide), the download store and the toasts. The
// browser's adapter is in `useBulkSession.ts`; the tests build one over fakes.

import { jobResult, type DownloadCancelResult, type DownloadUnitFailure } from '../../shared/download-contracts.js'
import { errorMessage } from '../../shared/errors.js'
import type { DownloadAcknowledge, DownloadJobStatus } from './api.js'
import type { BulkJobStore } from './bulk-job-store.js'
import type { BulkOperation } from './bulk-operation.js'
import type { Submission, SubmissionPort } from './bulk-review.js'
import type { Notify } from './release-actions.js'
import type { ResultItem } from './types.js'

/** A bulk download (`start`) or a bulk cancel. */
export type BulkAction = 'start' | 'cancel'

/** The results a review covers: those the library page shows, or the whole library. */
export type BulkScope = 'filtered' | 'all'

/** The results a review covers, captured when it opens so later scans do not shift it. */
export interface BulkReviewSnapshot {
  filtered: ResultItem[]
  all: ResultItem[]
  /** The titles each scope covers, as the library page already counted them. */
  counts: { filtered: number; all: number }
  description: string
}

export interface BulkSessionView {
  /** The review open: the bulk download review or the bulk cancel review. */
  reviewing: BulkAction | null
  /** The batch being started, or the cancellation being sent. */
  busy: BulkAction | null
  /**
   * No bulk action can start: one is being sent from here, or a bulk operation runs somewhere in the app. The library
   * page also holds its scan back meanwhile.
   */
  locked: boolean
  /** The operation banner shows a bulk operation. */
  operationShown: boolean
  scope: BulkScope
  /** A batch is being started or was started from this review, so what it covers can no longer change. */
  scopeLocked: boolean
  /** The results the review covers in its scope. */
  results: ResultItem[]
  counts: { filtered: number; all: number }
  description: string
}

export interface BulkSessionPorts {
  api: {
    startDownloadJob(planId: string, acknowledge?: DownloadAcknowledge): Promise<{ job_id: string }>
    cancelDownloads(recordIds: string[], deleteFiles: boolean): Promise<DownloadCancelResult>
  }
  /** Follows a started batch until it finishes. */
  jobs: Pick<BulkJobStore, 'followDownloadJob'>
  /** The operation banner, told of each batch and cancellation, and asked whether one runs. */
  operation: BulkOperation
  /** Told that a batch or cancellation changed the downloads the clients report. */
  downloads: { invalidateDownloadProgress(): void }
  notify: Notify
}

export interface BulkSession {
  subscribe(this: void, listener: () => void): () => void
  getSnapshot(this: void): BulkSessionView
  /** The batch started from the review, while it is started and once it runs, for the bulk review store. */
  submission: SubmissionPort
  /** Opens a review of what `covered` holds, in the page's scope, with nothing started yet. */
  open(this: void, action: BulkAction, covered: BulkReviewSnapshot): void
  /** Closes the review; a batch being sent goes on in the background. */
  close(this: void): void
  setScope(this: void, scope: BulkScope): void
  /** Starts the reviewed plan and follows its job until it finishes, then says how it went. */
  start(this: void, planId: string, acknowledge: DownloadAcknowledge): Promise<void>
  /** Cancels the downloads; the review closes unless some could not be removed. */
  cancel(this: void, recordIds: string[], deleteFiles: boolean): Promise<void>
}

const NO_RESULTS: ResultItem[] = []
const NO_COUNTS = { filtered: 0, all: 0 }

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

function describeFailures(failures: DownloadUnitFailure[]): string {
  const shown = failures.slice(0, 3).map(failure => `${failure.label} — ${failure.error}`)
  return shown.join('; ') + (failures.length > 3 ? `; and ${failures.length - 3} more` : '')
}

/** What a finished batch says: how many were sent, and which failed. */
function batchMessage(job: DownloadJobStatus): { message: string; tone: Parameters<Notify>[1] } {
  const { count, failures } = jobResult(job)
  if (count > 0 && !failures.length) return { message: `Sent ${plural(count, 'download')}`, tone: 'success' }
  if (count > 0)
    return {
      message: `Sent ${plural(count, 'download')}; ${failures.length} failed: ${describeFailures(failures)}`,
      tone: 'info',
    }
  if (!failures.length) return { message: 'Selected releases are already queued or no longer upgradable', tone: 'info' }
  return {
    message: `${plural(failures.length, 'download')} could not be added: ${describeFailures(failures)}`,
    tone: 'error',
  }
}

/** What a finished cancellation says. */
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
  /** A batch was started from this review. */
  let jobStarted = false
  let job: DownloadJobStatus | null = null
  let submission: Submission = { job: null, busy: false }

  const readers = new Set<() => void>()
  const submissionReaders = new Set<() => void>()
  let view: BulkSessionView | null = null
  /** Stops following the banner, which the session follows while anyone reads it. */
  let stopOperation: (() => void) | undefined
  /** The banner's review requests seen; only those made after the first reader joined reopen the review. */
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
  /** The view still reads what the banner shows; its progress ticks change neither reading. */
  const current = (shown: BulkSessionView) => shown.locked === locked() && shown.operationShown === operation.isShown()
  const getSnapshot = () => {
    if (!view || !current(view)) view = build()
    return view
  }
  const changed = () => {
    view = null
    tell(readers)
  }

  /** Tells the review the batch as it is now; a change it does not see tells nothing. */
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
      // The banner asks to review the batch started here.
      seenRequest = request
      reviewing = 'start'
      return changed()
    }
    if (view && !current(view)) changed()
  }

  /** Runs one batch or cancellation at a time, telling the banner when it fails before any outcome is known. */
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
        // The banner follows the job through the bulk-job store; the review shows the same job's rows.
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
        // A cancellation that left downloads behind keeps its review open on them.
        if (!result.failures.length) reviewing = null
      }),
  }
}
