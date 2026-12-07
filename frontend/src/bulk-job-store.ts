import { getDownloadJobStatus, type DownloadJobStatus } from './api.js'
import { liveEvents, type LiveEvents } from './live-events.js'
import { whenShownAfter } from './visible-poll.js'

const POLL_MS = 700
/** After a failed request about a job already finished, the server is asked again at this slower pace. */
const RETRY_FINISHED_MS = 10_000

/** The download jobs the tab follows; see `createBulkJobStore`. */
export interface BulkJobStore {
  /**
   * Follows the bulk job a status reports running, whichever tab or browser started it. The store asks nothing while
   * it already follows a job, while the event stream brings every job as it changes, or when the job named is one it
   * saw finish.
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
 * and sends each change to it, whichever tab or browser started it. Otherwise one poll chain follows the job: every
 * 700 ms until it finishes, then nothing until a status names the next job. A hidden page waits for nothing and asks
 * at once when it is shown again. The latest job is read when the first reader starts watching, and the job followed
 * is read at once when the stream drops, then polled on as before.
 *
 * Readers are notified only when the job reads differently, so a repeated answer or event re-renders nothing. A poll
 * answer asked before an event is dropped, as older than the event.
 */
export function createBulkJobStore(events: LiveEvents = liveEvents): BulkJobStore {
  const subscribers = new Set<(job: DownloadJobStatus) => void>()
  let latest: DownloadJobStatus | null = null
  /** `latest` as JSON, kept so an answer is compared without serializing the job it replaces again. */
  let latestText = 'null'
  /** Cancels the wait for the next request; a hidden page leaves nothing waiting and asks again once shown. */
  let cancelWait: (() => void) | undefined
  let generation = 0
  /** Whether a poll chain runs: a request on its way or the wait for the next one. */
  let polling = false
  /** Whether a request of the current poll chain is on its way; one whose answer will be dropped does not count. */
  let reading = false
  let selectedId: string | undefined
  /** Stops listening to the event stream; set while anyone subscribes. */
  let stopEvents: (() => void) | undefined

  function publish(job: DownloadJobStatus): void {
    const text = JSON.stringify(job)
    if (text === latestText) return
    latest = job
    latestText = text
    for (const callback of [...subscribers]) callback(job)
  }

  async function poll(current = generation): Promise<void> {
    let answered = false
    reading = true
    try {
      const job = await getDownloadJobStatus(selectedId)
      if (current !== generation) return
      answered = true
      publish(job)
      if (job.finished) selectedId = undefined
    } catch {
      /* Connectivity failures leave the job running; retry from the same ID. */
    } finally {
      if (current === generation) {
        reading = false
        cancelWait = undefined
        // A finished job changes no more. The status names the next job, from this tab or another one, to follow.
        const done = answered && latest?.finished
        if (subscribers.size && !done && !events.connected())
          cancelWait = whenShownAfter(
            latest?.finished && !selectedId ? RETRY_FINISHED_MS : POLL_MS,
            () => void poll(current),
          )
        else polling = false
      }
    }
  }

  function stopWaiting(): void {
    cancelWait?.()
    cancelWait = undefined
  }

  /** Ends the poll chain; an answer still on its way is dropped. */
  function stopPolling(): void {
    stopWaiting()
    generation += 1
    polling = reading = false
  }

  /** Starts a fresh poll chain, dropping whatever the one before was waiting for. */
  function restart(): void {
    stopWaiting()
    generation += 1
    polling = true
    void poll()
  }

  /** Takes a `download_job` event as the newest answer there is. */
  function take(job: DownloadJobStatus): void {
    stopPolling()
    selectedId = job.finished || !job.id ? undefined : job.id
    publish(job)
  }

  /**
   * A connected stream pauses polling; one that drops reads the job followed at once and polls on. A read already on
   * its way when the stream connects is still taken, unless an event comes first: a tab that shares another tab's
   * stream is not sent the job that stream opened with.
   */
  function connectionChanged(): void {
    if (!subscribers.size) return
    if (!events.connected()) return restart()
    stopWaiting()
    polling = reading
  }

  function subscribe(callback: (job: DownloadJobStatus) => void): void {
    subscribers.add(callback)
    if (stopEvents) return
    const stopJobs = events.subscribe('download_job', take)
    const stopConnection = events.subscribeConnection(connectionChanged)
    stopEvents = () => {
      stopJobs()
      stopConnection()
    }
  }

  function unsubscribe(callback: (job: DownloadJobStatus) => void): void {
    subscribers.delete(callback)
    if (subscribers.size) return
    stopEvents?.()
    stopEvents = undefined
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
      // The stream sends each change; with it connected, a read would only repeat them.
      if (subscribers.has(callback) && !events.connected()) {
        polling = true
        void poll()
      }
    })
  }

  return {
    observeActiveDownloadJob(id) {
      if (!id || !subscribers.size || polling || events.connected()) return
      if (latest?.id === id && latest.finished) return
      selectedId = id
      restart()
    },
    watchDownloadJob(callback) {
      subscribe(callback)
      if (latest) callback(latest)
      // Read even with the stream connected: the job it opened with was sent before this reader listened.
      if (!polling) {
        polling = true
        void poll()
      }
      return () => {
        unsubscribe(callback)
        if (!subscribers.size) stopPolling()
      }
    },
    waitForDownloadJob(job, onProgress) {
      selectedId = job.id || undefined
      stopPolling()
      // An event may already have shown the job further on than the answer that named it.
      if (latest?.id !== job.id) publish(job)
      return untilFinished(job.id, onProgress)
    },
    followDownloadJob(id, onProgress) {
      selectedId = id
      stopPolling()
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
