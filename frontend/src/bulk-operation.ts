import { bulkJobStore, type BulkJobStore } from './bulk-job-store.js'
import type { DownloadCancelResult, DownloadJobStatus } from './api.js'

/** The bulk download or cancellation the operation banner shows. */
export interface BulkOperationState {
  action: 'start' | 'cancel'
  phase: 'running' | 'success' | 'warning' | 'error'
  settled: number
  total: number
  added: number
  failed: number
  message: string
  failures?: { label: string; error: string }[]
  jobId?: string
}

export interface BulkOperationSnapshot {
  operation: BulkOperationState | null
  /** The batch started in this session, whose review can be reopened. */
  reviewAvailable: boolean
  /** Counter the library watches to reopen the review of the current batch. */
  reviewRequest: number
}

/** The operation banner: what it shows, and what a bulk download or cancellation tells it. */
export interface BulkOperation {
  /** Observes the latest download job while anything listens, so reloads and live batches share one projection. */
  subscribe(this: void, listener: () => void): () => void
  getSnapshot(this: void): BulkOperationSnapshot
  // Primitive readings for views that only care whether a batch runs, shows or asks for a review: a progress tick
  // replaces the snapshot but leaves these values equal, so subscribers reading them do not re-render.
  isRunning(this: void): boolean
  isShown(this: void): boolean
  reviewRequest(this: void): number
  /** A bulk download was confirmed; its job reports progress through the shared observer once accepted. */
  downloadStarting(this: void): void
  cancelStarting(this: void, total: number): void
  cancelFinished(this: void, result: DownloadCancelResult, total: number, deleteFiles: boolean): void
  /** The request behind a bulk download or cancellation failed before any outcome was known. */
  failed(this: void, action: BulkOperationState['action'], total: number, message: string): void
  /** A dismissed job stays dismissed across reloads; newer jobs still appear. */
  dismiss(this: void): void
  requestReview(this: void): void
  resetReview(this: void): void
}

/** Where a dismissal is remembered across reloads. */
export type DismissalStorage = Pick<Storage, 'getItem' | 'setItem'>

/**
 * The download jobs the banner follows (`jobs`) and where it remembers a dismissal (`storage`): the tab's bulk-job
 * store and `localStorage`, by default.
 */
export interface BulkOperationOptions {
  jobs?: Pick<BulkJobStore, 'watchDownloadJob'>
  storage?: DismissalStorage
}

const DISMISSED_JOB_KEY = 'seadex-dismissed-download-job'

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

/**
 * How far a download job got: its units that reached an outcome (sent, already queued, or failed) out of all
 * its units. The banner and the review show the same count.
 */
export function jobProgress(job: DownloadJobStatus): { settled: number; total: number } {
  const settled = job.added.length + job.existing.length + job.failures.length
  return { settled, total: settled + job.pending.length }
}

/** The banner for a download job; the same whether the job is followed live or restored after a reload. */
export function jobOperation(job: DownloadJobStatus): BulkOperationState {
  const { settled, total } = jobProgress(job)
  const parts = [`${job.added.length} sent`]
  if (job.existing.length) parts.push(`${job.existing.length} already queued`)
  if (job.pending.length) parts.push(`${job.pending.length} pending`)
  if (job.failures.length) parts.push(`${job.failures.length} failed`)
  return {
    action: 'start',
    phase: job.finished ? (job.failures.length ? 'warning' : 'success') : 'running',
    settled,
    total,
    added: job.added.length,
    failed: job.failures.length,
    failures: job.failures.map(({ label, error }) => ({ label, error })),
    jobId: job.id ?? undefined,
    message: parts.join(' · '),
  }
}

/** The browser's `localStorage`, read only when used, so a page without it still loads. */
const browserStorage: DismissalStorage = {
  getItem: key => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
}

/** The operation banner of one tab; see `BulkOperation`. */
export function createBulkOperation({
  jobs = bulkJobStore,
  storage = browserStorage,
}: BulkOperationOptions = {}): BulkOperation {
  let snapshot: BulkOperationSnapshot = { operation: null, reviewAvailable: false, reviewRequest: 0 }
  const listeners = new Set<() => void>()
  let stopWatching: (() => void) | undefined
  /** Kept in memory as well, so a dismissal holds for the session when storage is unavailable. */
  let dismissedJob: string | null = null

  function update(changes: Partial<BulkOperationSnapshot>): void {
    snapshot = { ...snapshot, ...changes }
    for (const listener of [...listeners]) listener()
  }

  function isDismissed(id: string): boolean {
    if (id === dismissedJob) return true
    try {
      return storage.getItem(DISMISSED_JOB_KEY) === id
    } catch {
      return false
    }
  }

  function observe(job: DownloadJobStatus): void {
    if (!job.id || isDismissed(job.id)) return
    update({ operation: jobOperation(job) })
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      stopWatching ??= jobs.watchDownloadJob(observe)
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        stopWatching?.()
        stopWatching = undefined
      }
    },
    getSnapshot: () => snapshot,
    isRunning: () => snapshot.operation?.phase === 'running',
    isShown: () => snapshot.operation !== null,
    reviewRequest: () => snapshot.reviewRequest,
    downloadStarting() {
      update({
        operation: {
          action: 'start',
          phase: 'running',
          settled: 0,
          total: 0,
          added: 0,
          failed: 0,
          message: 'Starting downloads…',
        },
        reviewAvailable: true,
      })
    },
    cancelStarting(total) {
      update({
        operation: {
          action: 'cancel',
          phase: 'running',
          settled: 0,
          total,
          added: 0,
          failed: 0,
          message: 'Removing selected incomplete downloads…',
        },
        reviewAvailable: false,
      })
    },
    cancelFinished(result, total, deleteFiles) {
      const removed = result.removed.length
      const failed = result.failures.length
      update({
        operation: {
          action: 'cancel',
          phase: failed ? 'warning' : 'success',
          settled: removed + failed,
          total,
          added: 0,
          failed,
          failures: result.failures.map(({ label, error }) => ({ label, error })),
          message: removed
            ? `Removed ${plural(removed, 'download')}; ${deleteFiles ? 'files deleted' : 'files preserved'}`
            : 'No downloads were found',
        },
      })
    },
    failed(action, total, message) {
      update({
        operation: { action, phase: 'error', settled: 0, total, added: 0, failed: total, message },
        reviewAvailable: action === 'start',
      })
    },
    dismiss() {
      const id = snapshot.operation?.jobId
      if (id) {
        dismissedJob = id
        try {
          storage.setItem(DISMISSED_JOB_KEY, id)
        } catch {
          /* storage unavailable; dismissal still holds for this session */
        }
      }
      update({ operation: null })
    },
    requestReview() {
      update({ reviewRequest: snapshot.reviewRequest + 1 })
    },
    resetReview() {
      update({ reviewAvailable: false })
    },
  }
}

/** The operation banner the whole app reads: the sidebar, the mobile banner and the library. */
export const bulkOperation = createBulkOperation()
