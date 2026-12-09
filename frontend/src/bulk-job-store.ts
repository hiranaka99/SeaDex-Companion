import { getDownloadJobStatus, type DownloadJobStatus } from './api.js'
import { liveEvents, type LiveEvents } from './live-events.js'
import { followLiveTopic, type LiveTopicFollower } from './live-topic.js'

const POLL_MS = 700
/** After a failed request about a job already finished, the server is asked again at this slower pace. */
const RETRY_FINISHED_MS = 10_000

/** The download jobs the tab follows; see `createBulkJobStore`. */
export interface BulkJobStore {
  /**
   * Follows the bulk job a status reports running, whichever tab or browser started it. The store asks nothing when
   * the job named is the one it already follows or one it saw finish, or while the event stream brings every job as it
   * changes. A job named while the store follows another is followed instead, as the status names the job running
   * now.
   */
  observeActiveDownloadJob(id: string | null | undefined): void
  /**
   * Submission progress and reload recovery share one observer: `callback` is handed the latest job now, if one is
   * known, and every change to it after.
   */
  watchDownloadJob(callback: (job: DownloadJobStatus) => void): () => void
  /** Shows `job`, as a submission answered it, and resolves when it finishes. */
  waitForDownloadJob(job: DownloadJobStatus, onProgress?: (job: DownloadJobStatus) => void): Promise<DownloadJobStatus>
  /** Points the store at a freshly started job and resolves when it finishes. */
  followDownloadJob(id: string, onProgress?: (job: DownloadJobStatus) => void): Promise<DownloadJobStatus>
}

/**
 * The latest download job, for every reader in the tab. While the server's event stream (`events`) is connected, each
 * `download_job` event is taken as a poll answer would be, and nothing is polled: the stream opens with the latest job
 * and sends each change to it, whichever tab or browser started it. Otherwise the job is polled every 700 ms until it
 * finishes, then not until a status names the next job. The latest job is read when the first reader starts watching,
 * and the job followed is read at once when the stream drops; a hidden page reads nothing until it is shown (see
 * `followLiveTopic`).
 *
 * Readers are notified only when the job reads differently, so a repeated answer or event re-renders nothing. A poll
 * answer asked before an event is dropped, as older than the event.
 */
export function createBulkJobStore(events: LiveEvents = liveEvents): BulkJobStore {
  const subscribers = new Set<(job: DownloadJobStatus) => void>()
  let latest: DownloadJobStatus | null = null
  /** `latest` as JSON, kept so an answer is compared without serializing the job it replaces again. */
  let latestText = 'null'
  /** The job followed; undefined follows the latest job. */
  let selectedId: string | undefined
  /** Follows the job over the event stream, polling while it is down, while anyone subscribes. */
  let follower: LiveTopicFollower | undefined

  function publish(job: DownloadJobStatus): void {
    const text = JSON.stringify(job)
    if (text === latestText) return
    latest = job
    latestText = text
    for (const callback of [...subscribers]) callback(job)
  }

  /**
   * Follows the job `job` names from now on: that job while it runs, so a status naming it asks nothing more, or the
   * latest job once it finished, since a finished job changes no more and the status names the next one to follow.
   */
  function follow(job: DownloadJobStatus): void {
    selectedId = job.finished || !job.id ? undefined : job.id
  }

  /** Subscribes `callback`; the first reader starts the follower, which reads the job at once. */
  function subscribe(callback: (job: DownloadJobStatus) => void): void {
    subscribers.add(callback)
    if (follower) return
    follower = followLiveTopic<DownloadJobStatus, 'download_job'>(
      {
        events: ['download_job'],
        read: () => getDownloadJobStatus(selectedId),
        takeRead: job => {
          follow(job)
          publish(job)
          return job.finished ? null : POLL_MS
        },
        takeEvent: ({ data: job }) => {
          follow(job)
          publish(job)
        },
        // Connectivity failures leave the job running; it is asked for again from the same ID.
        failed: () => (latest?.finished && !selectedId ? RETRY_FINISHED_MS : POLL_MS),
      },
      events,
    )
  }

  function unsubscribe(callback: (job: DownloadJobStatus) => void): void {
    subscribers.delete(callback)
    if (subscribers.size) return
    follower?.stop()
    follower = undefined
  }

  /** Resolves with the job `id` once it finishes, handing `onProgress` each change to it until then. */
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
    observeActiveDownloadJob(id) {
      // The stream sends each change to the job, whichever tab started it.
      if (!id || !follower || events.connected() || id === selectedId) return
      if (latest?.id === id && latest.finished) return
      selectedId = id
      follower.restart()
    },
    watchDownloadJob(callback) {
      const joining = follower !== undefined
      subscribe(callback)
      if (latest) callback(latest)
      // A reader joining others is handed the job they follow; one is read for it only when none is known yet. The
      // first reader needs none: starting the follower read the job.
      else if (joining) follower?.readNow()
      return () => unsubscribe(callback)
    },
    waitForDownloadJob(job, onProgress) {
      selectedId = job.id || undefined
      follower?.restart()
      // An event may already have shown the job further on than the answer that named it.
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

/** The download jobs this tab follows. */
const store = createBulkJobStore()

// Declared as functions, so `api.ts`, which this module imports and which re-exports them, can name them before this
// module has run.
export function observeActiveDownloadJob(id: string | null | undefined): void {
  store.observeActiveDownloadJob(id)
}
export function watchDownloadJob(callback: (job: DownloadJobStatus) => void): () => void {
  return store.watchDownloadJob(callback)
}
export function waitForDownloadJob(
  job: DownloadJobStatus,
  onProgress?: (job: DownloadJobStatus) => void,
): Promise<DownloadJobStatus> {
  return store.waitForDownloadJob(job, onProgress)
}
export function followDownloadJob(
  id: string,
  onProgress?: (job: DownloadJobStatus) => void,
): Promise<DownloadJobStatus> {
  return store.followDownloadJob(id, onProgress)
}
