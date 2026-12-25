import type { DownloadCancelResult, DownloadUnitFailure } from '../../shared/download-contracts.js'
import { errorMessage } from '../../shared/errors.js'
import type { DownloadAcknowledge, DownloadJobStatus } from './api.js'
import type { BulkJobStore } from './bulk-job-store.js'
import type { BulkOperation } from './bulk-operation.js'
import type { Submission, SubmissionPort } from './bulk-review.js'
import { protocolClientNames } from './download-entry.js'
import type { Notify } from './release-actions.js'
import type { ResultItem } from './types.js'
import {
  changedPicks,
  currentPicks,
  samePickedFiles,
  type PlanChanges,
  type PlanPicks,
  type PlanStorage,
} from './upgrade-plan.js'

export type BulkAction = 'start' | 'cancel'

export type BulkScope = 'filtered' | 'all' | 'saved'

export interface BulkReviewSnapshot {
  filtered: ResultItem[]
  all: ResultItem[]
  counts: { filtered: number; all: number }
  description: string
}

export interface BulkSessionView {
  saved: PlanPicks
  picks: PlanPicks
  listed: PlanPicks | undefined
  reviewing: BulkAction | null
  busy: BulkAction | null
  locked: boolean
  operationShown: boolean
  scope: BulkScope
  scopeLocked: boolean
  results: ResultItem[]
  library: ResultItem[]
  counts: { filtered: number; all: number }
  description: string
}

/** Checks the same selection again and answers its new plan, or null when what it would download changed. */
export type RenewPlan = () => Promise<string | null>

export interface BulkSessionPorts {
  plans: PlanStorage
  api: {
    startDownloadJob(planId: string, acknowledge?: DownloadAcknowledge): Promise<{ job_id: string }>
    reviewExpired(error: unknown): boolean
    cancelDownloads(recordIds: string[], deleteFiles: boolean): Promise<DownloadCancelResult>
  }
  jobs: Pick<BulkJobStore, 'followDownloadJob'>
  operation: BulkOperation
  downloads: { invalidateDownloadProgress(): void }
  notify: Notify
}

export interface BulkSession {
  save(this: void, changes: PlanChanges): void
  clear(this: void): void
  subscribe(this: void, listener: () => void): () => void
  getSnapshot(this: void): BulkSessionView
  submission: SubmissionPort
  /** `planned` counts the picks the library still offers; without any, the plan opens on the current results. */
  open(this: void, action: BulkAction, covered: BulkReviewSnapshot, planned?: number): void
  /** Takes every new version of the library, also while no plan is open: saved picks follow their releases in it. */
  refresh(this: void, covered: BulkReviewSnapshot): void
  close(this: void): void
  setScope(this: void, scope: BulkScope): void
  start(this: void, planId: string, acknowledge: DownloadAcknowledge, rows: string[], renew?: RenewPlan): Promise<void>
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
      : { message: 'Selected releases are already in the download client or no longer upgradable', tone: 'info' }
  const parts = [added.length ? `Sent ${plural(added.length, 'download')}` : 'Nothing new was sent']
  if (existing.length)
    parts.push(`${existing.length} already in ${protocolClientNames(existing.map(entry => entry.protocol))}`)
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

function extended(listed: PlanPicks, picks: PlanPicks): PlanPicks {
  const added = [...picks].filter(([id, pick]) => !samePickedFiles(listed.get(id), pick))
  return added.length ? changedPicks(listed, new Map(added)) : listed
}

export function createBulkSession({ api, jobs, operation, downloads, notify, plans }: BulkSessionPorts): BulkSession {
  let reviewing: BulkAction | null = null
  let busy: BulkAction | null = null
  let scope: BulkScope = 'filtered'
  let saved = plans.read()
  let picks = saved
  // My picks keeps a row that was just unchecked, so it can be checked again.
  let listed = saved
  let unsaved = false
  let covered: BulkReviewSnapshot | null = null
  let latest: BulkReviewSnapshot | null = null
  let jobStarted = false
  let job: DownloadJobStatus | null = null
  let submission: Submission = { job: null, busy: false }

  const readers = new Set<() => void>()
  const submissionReaders = new Set<() => void>()
  let view: BulkSessionView | null = null
  let stopOperation: (() => void) | undefined
  let stopPlans: (() => void) | undefined
  let seenRequest = 0

  const tell = (set: Set<() => void>) => {
    for (const listener of [...set]) listener()
  }
  const locked = () => busy !== null || operation.isRunning()
  const scopeLocked = () => busy !== null || jobStarted

  const build = (): BulkSessionView => ({
    saved,
    picks,
    listed: scope === 'saved' ? listed : undefined,
    reviewing,
    busy,
    locked: locked(),
    operationShown: operation.isShown(),
    scope,
    scopeLocked: scopeLocked(),
    results: covered ? (scope === 'filtered' ? covered.filtered : covered.all) : NO_RESULTS,
    library: covered?.all ?? NO_RESULTS,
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

  const library = () => latest?.all ?? NO_RESULTS
  const adopt = (next: PlanPicks) => {
    saved = currentPicks(next, library())
    if (!scopeLocked()) {
      picks = saved
      listed = extended(currentPicks(listed, library()), saved)
    }
  }
  const take = (next: BulkReviewSnapshot) => {
    latest = next
    adopt(saved)
  }
  const showLatest = () => {
    if (!latest || reviewing !== 'start' || covered === latest || scopeLocked()) return false
    covered = latest
    return true
  }
  /** `results` are those whose rows the change names. */
  const remember = (change: (current: PlanPicks) => PlanPicks, results = library()) => {
    // Another tab may have changed the plan since this one last read it.
    const next = change(currentPicks(unsaved ? saved : plans.read(), results))
    adopt(next)
    try {
      plans.write(next)
      unsaved = false
    } catch {
      if (!unsaved) notify('Could not save your plan in this browser. Changes may be lost on refresh.', 'error')
      unsaved = true
    }
  }
  const onPlans = () => {
    if (unsaved) return
    adopt(plans.read())
    changed()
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

  const startOver = (next: BulkReviewSnapshot | null, opening: BulkScope) => {
    picks = saved
    listed = saved
    scope = opening
    covered = next
  }

  const onOperation = () => {
    const request = operation.reviewRequest()
    if (request !== seenRequest) {
      seenRequest = request
      reviewing = 'start'
      if (latest && covered !== latest && !scopeLocked()) startOver(latest, saved.size ? 'saved' : 'filtered')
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
      notify(`${action === 'start' ? 'Download' : 'Cancelling downloads'} failed: ${errorMessage(error)}`, 'error')
      operation.failed(action, total, errorMessage(error))
    } finally {
      busy = null
      adopt(saved)
      showLatest()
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
        stopPlans = plans.subscribe(onPlans)
      }
      return () => {
        readers.delete(listener)
        if (readers.size) return
        stopOperation?.()
        stopOperation = undefined
        stopPlans?.()
        stopPlans = undefined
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
    save(changes) {
      if (!changes.size) return
      remember(current => changedPicks(current, changes))
      if (reviewing !== 'start' && !jobStarted) covered = null
      changed()
    },
    clear() {
      remember(() => new Map())
      if (!scopeLocked()) {
        listed = saved
        scope = 'filtered'
      }
      changed()
    },
    open(action, next, planned = saved.size) {
      take(next)
      const resumeDraft = reviewing === null && covered === next && !jobStarted && (scope !== 'saved' || planned > 0)
      if (action === 'start' && (busy === 'start' || resumeDraft)) {
        reviewing = 'start'
        changed()
        return
      }
      if (!locked()) operation.resetReview()
      startOver(action === 'start' ? next : null, action === 'start' && planned ? 'saved' : 'filtered')
      job = null
      jobStarted = false
      reviewing = action
      submit()
      changed()
    },
    refresh(next) {
      const before = saved
      take(next)
      if (showLatest() || saved !== before) changed()
    },
    close() {
      if (reviewing === null) return
      reviewing = null
      changed()
    },
    setScope(next) {
      if (next === scope || scopeLocked()) return
      listed = saved
      scope = next
      changed()
    },
    start: (planId, acknowledge, rows, renew) =>
      run('start', 0, async () => {
        operation.downloadStarting()
        const { job_id } = await api.startDownloadJob(planId, acknowledge).catch(async (error: unknown) => {
          const renewed = api.reviewExpired(error) && renew ? await renew() : undefined
          if (renewed === undefined) throw error
          if (renewed === null)
            throw new Error(
              'what this plan would download changed since it was checked. Review the summary and try again.',
            )
          return api.startDownloadJob(renewed, acknowledge)
        })
        jobStarted = true
        remember(current => changedPicks(current, new Map(rows.map(id => [id, null]))), covered?.all)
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
        if (!result.failures.length && reviewing === 'cancel') reviewing = null
      }),
  }
}
