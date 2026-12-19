import { getDownloadJobStatus, type DownloadJobStatus } from './api.js'
import { liveEvents } from './live-events.js'
import { followLiveTopic, type LiveTab, type LiveTopicFollower } from './live-topic.js'
import { browserPage } from './page-environment.js'
import { statusStore, type StatusFeed } from './status-store.js'

const POLL_MS = 700
const RETRY_FINISHED_MS = 10_000

export interface BulkJobStore {
  watchDownloadJob(this: void, callback: (job: DownloadJobStatus) => void): () => void
  waitForDownloadJob(
    this: void,
    job: DownloadJobStatus,
    onProgress?: (job: DownloadJobStatus) => void,
  ): Promise<DownloadJobStatus>
  followDownloadJob(this: void, id: string, onProgress?: (job: DownloadJobStatus) => void): Promise<DownloadJobStatus>
}

export interface BulkJobStoreOptions extends LiveTab {
  statuses?: StatusFeed
  read?: (id?: string) => Promise<DownloadJobStatus>
}

export function createBulkJobStore({
  events = liveEvents,
  statuses = statusStore,
  page = browserPage,
  read = getDownloadJobStatus,
}: BulkJobStoreOptions = {}): BulkJobStore {
  const subscribers = new Set<(job: DownloadJobStatus) => void>()
  let latest: DownloadJobStatus | null = null
  let latestText: string | undefined
  let selectedId: string | undefined
  let follower: LiveTopicFollower | undefined
  let stopStatus: (() => void) | undefined

  function publish(job: DownloadJobStatus): void {
    let text: string | undefined
    if (
      latest &&
      job.id === latest.id &&
      job.finished === latest.finished &&
      job.pending.length === latest.pending.length &&
      job.added.length === latest.added.length &&
      job.failures.length === latest.failures.length &&
      job.existing.length === latest.existing.length
    ) {
      latestText ??= JSON.stringify(latest)
      text = JSON.stringify(job)
      if (text === latestText) return
    }
    latest = job
    latestText = text
    for (const callback of [...subscribers]) callback(job)
  }

  function follow(job: DownloadJobStatus): void {
    selectedId = job.finished || !job.id ? undefined : job.id
  }

  function observeActiveDownloadJob(id: string | null | undefined): void {
    if (!id || !follower || events.connected() || id === selectedId) return
    if (latest?.id === id && latest.finished) return
    selectedId = id
    follower.restart()
  }

  function subscribe(callback: (job: DownloadJobStatus) => void): void {
    subscribers.add(callback)
    if (follower) return
    follower = followLiveTopic<DownloadJobStatus, 'download_job'>(
      {
        events: ['download_job'],
        read: () => read(selectedId),
        takeRead: job => {
          follow(job)
          publish(job)
          return job.finished ? null : POLL_MS
        },
        takeEvent: ({ data: job }) => {
          follow(job)
          publish(job)
        },
        failed: () => (latest?.finished && !selectedId ? RETRY_FINISHED_MS : POLL_MS),
      },
      events,
      page,
    )
    stopStatus = statuses.subscribeStatus({ take: status => observeActiveDownloadJob(status.active_download_job_id) })
  }

  function unsubscribe(callback: (job: DownloadJobStatus) => void): void {
    subscribers.delete(callback)
    if (subscribers.size) return
    follower?.stop()
    follower = undefined
    stopStatus?.()
    stopStatus = undefined
  }

  function untilFinished(id: string | null, onProgress?: (job: DownloadJobStatus) => void): Promise<DownloadJobStatus> {
    return new Promise(resolve => {
      const callback = (status: DownloadJobStatus) => {
        if (status.id !== id) return
        onProgress?.(status)
        if (status.finished) {
          unsubscribe(callback)
          resolve(status)
        }
      }
      subscribe(callback)
      if (latest?.id === id) callback(latest)
    })
  }

  return {
    watchDownloadJob(callback) {
      const joining = follower !== undefined
      subscribe(callback)
      if (latest) callback(latest)
      else if (joining) follower?.readNow()
      return () => unsubscribe(callback)
    },
    waitForDownloadJob(job, onProgress) {
      selectedId = job.id || undefined
      follower?.restart()
      if (latest?.id !== job.id) publish(job)
      return untilFinished(job.id, onProgress)
    },
    followDownloadJob(id, onProgress) {
      selectedId = id
      follower?.restart()
      if (latest?.id !== id) {
        latest = null
        latestText = 'null'
      }
      return untilFinished(id, onProgress)
    },
  }
}

export const bulkJobStore = createBulkJobStore()
