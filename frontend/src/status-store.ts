import { getStatus, startScan as postScan } from './api.js'
import { listeners } from './listeners.js'
import { liveEvents } from './live-events.js'
import { followLiveTopic, type LiveTab, type LiveTopicFollower } from './live-topic.js'
import { browserPage } from './page-environment.js'
import type { Status } from './types.js'

const POLL_SCANNING_MS = 1500
const POLL_PREFETCHING_MS = 4000
const POLL_IDLE_MS = 10_000
const POLL_RETRY_MS = 3000

const statusPollDelay = (polled: Status): number =>
  polled.running ? POLL_SCANNING_MS : polled.usenet_prefetch?.running ? POLL_PREFETCHING_MS : POLL_IDLE_MS

export interface StatusSubscriber {
  take(status: Status): unknown
  failed?(error: unknown): void
  starting?(): void
}

export interface StatusStore {
  subscribeStatus(this: void, subscriber: StatusSubscriber): () => void
  observeStatus(this: void, observer: (status: Status) => void): () => void
  restartStatus(this: void): void
  startScan(this: void, libraryKey?: string): Promise<void>
  getStatusUpdatedAt(this: void): Date | null
  subscribeStatusUpdatedAt(this: void, listener: () => void): () => void
}

export interface StatusStoreOptions extends LiveTab {
  read?: () => Promise<Status>
  startScan?: typeof postScan
}

export type StatusFeed = Pick<StatusStore, 'subscribeStatus'>

interface Taker {
  subscriber: StatusSubscriber
  waiting: Status | null
  taking: boolean
}

/**
 * A poll answer asked before an event is never taken. A subscriber still taking a status gets only the latest of those
 * that arrive meanwhile.
 */
export function createStatusStore({
  events = liveEvents,
  page = browserPage,
  read = getStatus,
  startScan: requestScan = postScan,
}: StatusStoreOptions = {}): StatusStore {
  const takers = new Set<Taker>()
  const observers = new Set<(status: Status) => void>()
  let follower: LiveTopicFollower | undefined
  let updatedAt: Date | null = null
  let scanRevision: string | undefined
  const updatedAtReaders = listeners()

  const setUpdatedAt = (answered: Date | null) => {
    updatedAt = answered
    updatedAtReaders.notify()
  }

  function takeWaiting(taker: Taker): void {
    if (taker.taking) return
    taker.taking = true
    const step = (): void => {
      while (taker.waiting && takers.has(taker)) {
        const status = taker.waiting
        taker.waiting = null
        let taking: unknown
        try {
          taking = taker.subscriber.take(status)
        } catch {
          continue
        }
        if (taking instanceof Promise) {
          taking.then(step, step)
          return
        }
      }
      taker.taking = false
    }
    step()
  }

  function deliver(status: Status): void {
    setUpdatedAt(new Date())
    scanRevision = status.scan_revision
    for (const observer of [...observers]) {
      try {
        observer(status)
      } catch {
        /* the other observers are still told */
      }
    }
    for (const taker of [...takers]) {
      taker.waiting = status
      takeWaiting(taker)
    }
  }

  function follow(): LiveTopicFollower {
    return followLiveTopic<Status, 'status'>(
      {
        events: ['status'],
        read,
        takeRead: status => {
          deliver(status)
          return statusPollDelay(status)
        },
        takeEvent: ({ data }) => deliver(data),
        failed: error => {
          for (const { subscriber, taking } of takers) if (!taking) subscriber.failed?.(error)
          return POLL_RETRY_MS
        },
      },
      events,
      page,
    )
  }

  return {
    subscribeStatus(subscriber) {
      const taker: Taker = { subscriber, waiting: null, taking: false }
      takers.add(taker)
      follower ??= follow()
      return () => {
        if (!takers.delete(taker)) return
        taker.waiting = null
        if (takers.size) return
        follower?.stop()
        follower = undefined
        setUpdatedAt(null)
      }
    },
    observeStatus(observer) {
      observers.add(observer)
      return () => void observers.delete(observer)
    },
    restartStatus: () => follower?.restart(),
    async startScan(libraryKey) {
      const before = scanRevision
      const started = await requestScan(libraryKey)
      if (!started.ok) throw new Error(started.error || 'Could not start scan')
      // A quick scan's only status event can overtake the answer to its start.
      if (scanRevision !== before) return
      for (const { subscriber } of takers) subscriber.starting?.()
      follower?.restart()
    },
    getStatusUpdatedAt: () => updatedAt,
    subscribeStatusUpdatedAt: updatedAtReaders.subscribe,
  }
}

export const statusStore = createStatusStore()

export const {
  subscribeStatus,
  observeStatus,
  restartStatus,
  startScan,
  getStatusUpdatedAt,
  subscribeStatusUpdatedAt,
} = statusStore

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const leftEntries = Object.entries(left).filter(([, value]) => value !== undefined)
  const rightEntries = Object.entries(right).filter(([, value]) => value !== undefined)
  if (leftEntries.length !== rightEntries.length) return false
  const rightValues = new Map(rightEntries)
  return leftEntries.every(([key, value]) => rightValues.has(key) && sameValue(value, rightValues.get(key)))
}

export const keepUnchangedStatus = (shown: Status, polled: Status): Status =>
  sameValue(shown, polled) ? shown : polled
