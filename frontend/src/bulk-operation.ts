import { bulkJobStore, type BulkJobStore } from './bulk-job-store.js'
import { protocolClientNames } from './download-entry.js'
import type { DownloadCancelResult, DownloadJobStatus } from './api.js'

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
  reviewAvailable: boolean
  reviewRequest: number
}

export interface BulkOperation {
  subscribe(this: void, listener: () => void): () => void
  getSnapshot(this: void): BulkOperationSnapshot
  isRunning(this: void): boolean
  isShown(this: void): boolean
  reviewRequest(this: void): number
  downloadStarting(this: void): void
  cancelStarting(this: void, total: number): void
  cancelFinished(this: void, result: DownloadCancelResult, total: number, deleteFiles: boolean): void
  failed(this: void, action: BulkOperationState['action'], total: number, message: string): void
  dismiss(this: void): void
  requestReview(this: void): void
  resetReview(this: void): void
}

export type DismissalStorage = Pick<Storage, 'getItem' | 'setItem'>

export interface BulkOperationOptions {
  jobs?: Pick<BulkJobStore, 'watchDownloadJob'>
  storage?: DismissalStorage
}

const DISMISSED_JOB_KEY = 'seadex-dismissed-download-job'

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

export function jobProgress(job: DownloadJobStatus): { settled: number; total: number } {
  const settled = job.added.length + job.existing.length + job.failures.length
  return { settled, total: settled + job.pending.length }
}

export function jobOperation(job: DownloadJobStatus): BulkOperationState {
  const { settled, total } = jobProgress(job)
  const parts = [`${job.added.length} sent`]
  if (job.existing.length)
    parts.push(`${job.existing.length} already in ${protocolClientNames(job.existing.map(entry => entry.protocol))}`)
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

const browserStorage: DismissalStorage = {
  getItem: key => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
}

export function createBulkOperation({
  jobs = bulkJobStore,
  storage = browserStorage,
}: BulkOperationOptions = {}): BulkOperation {
  let snapshot: BulkOperationSnapshot = { operation: null, reviewAvailable: false, reviewRequest: 0 }
  const listeners = new Set<() => void>()
  let stopWatching: (() => void) | undefined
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

export const bulkOperation = createBulkOperation()
