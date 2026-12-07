import { getDownloadJobStatus, type DownloadJobStatus } from './api.js'
import { whenShownAfter } from './visible-poll.js'

const subscribers = new Set<(job: DownloadJobStatus) => void>()
let latest: DownloadJobStatus | null = null
/** `latest` as JSON, kept so an answer is compared without serializing the job it replaces again. */
let latestText = 'null'
/** Cancels the wait for the next request; a hidden page leaves nothing waiting and asks again once shown. */
let cancelWait: (() => void) | undefined
let generation = 0
/** Whether a poll chain runs: a request on its way or the wait for the next one. */
let polling = false
let selectedId: string | undefined

const POLL_MS = 700
/** After a failed request about a job already finished, the server is asked again at this slower pace. */
const RETRY_FINISHED_MS = 10_000

function publish(job: DownloadJobStatus): void {
  const text = JSON.stringify(job)
  if (text === latestText) return
  latest = job
  latestText = text
  for (const callback of [...subscribers]) callback(job)
}

async function poll(current = generation): Promise<void> {
  let answered = false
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
      cancelWait = undefined
      // A finished job changes no more. The status names the next job, from this tab or another one, to follow.
      const done = answered && latest?.finished
      if (subscribers.size && !done)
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

/** Starts a fresh poll chain, dropping whatever the one before was waiting for. */
function restart(): void {
  stopWaiting()
  generation += 1
  polling = true
  void poll()
}

/**
 * Follows the bulk job a status poll reports running, whichever tab or browser started it. The store asks
 * nothing while it already follows a job, or when the job named is one it saw finish.
 */
export function observeActiveDownloadJob(id: string | null | undefined): void {
  if (!id || !subscribers.size || polling) return
  if (latest?.id === id && latest.finished) return
  selectedId = id
  restart()
}

/**
 * Submission progress and reload recovery share one observer and one poll chain, which a hidden page pauses: it waits
 * for nothing while the page is hidden and asks at once when the page is shown again.
 */
export function watchDownloadJob(callback: (job: DownloadJobStatus) => void): () => void {
  subscribers.add(callback)
  if (latest) callback(latest)
  if (!polling) {
    polling = true
    void poll()
  }
  return () => {
    subscribers.delete(callback)
    if (!subscribers.size) {
      stopWaiting()
      generation += 1
      polling = false
    }
  }
}

export function waitForDownloadJob(
  job: DownloadJobStatus,
  onProgress?: (job: DownloadJobStatus) => void,
): Promise<DownloadJobStatus> {
  selectedId = job.id || undefined
  stopWaiting()
  generation += 1
  publish(job)
  return new Promise(resolve => {
    const callback = (status: DownloadJobStatus) => {
      if (status.id !== job.id) return
      onProgress?.(status)
      if (status.finished) {
        subscribers.delete(callback)
        resolve(status)
      }
    }
    subscribers.add(callback)
    callback(job)
    polling = true
    void poll()
  })
}

/** Point the shared poller at a freshly started job and resolve when it finishes. */
export function followDownloadJob(
  id: string,
  onProgress?: (job: DownloadJobStatus) => void,
): Promise<DownloadJobStatus> {
  selectedId = id
  stopWaiting()
  generation += 1
  latest = null
  latestText = 'null'
  return new Promise(resolve => {
    const callback = (status: DownloadJobStatus) => {
      if (status.id !== id) return
      onProgress?.(status)
      if (status.finished) {
        subscribers.delete(callback)
        resolve(status)
      }
    }
    subscribers.add(callback)
    polling = true
    void poll()
  })
}
