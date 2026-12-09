import { getStatus } from './api.js'
import { listeners } from './listeners.js'
import { liveEvents } from './live-events.js'
import { followLiveTopic, type LiveTab, type LiveTopicFollower } from './live-topic.js'
import { browserPage } from './page-environment.js'
import type { Status } from './types.js'

const POLL_SCANNING_MS = 1500
const POLL_PREFETCHING_MS = 4000
const POLL_IDLE_MS = 10_000
const POLL_RETRY_MS = 3000

/** How long to wait before the next status read: shorter while a scan or a background search runs. */
const statusPollDelay = (polled: Status): number =>
  polled.running ? POLL_SCANNING_MS : polled.usenet_prefetch?.running ? POLL_PREFETCHING_MS : POLL_IDLE_MS

/** What one subscriber does with each status. `T` is what it notes as a status is asked for, handed back with it. */
export interface StatusSubscriber<T = undefined> {
  /**
   * Notes what a status is to be compared with: as a read is asked, for each subscriber subscribed and not still taking
   * a status then, and otherwise as the status is handed over, as for an event. Since a subscriber is never asked to
   * note while it takes a status, noting may drop what it does with the last one, as the library drops its results read.
   */
  asking?(): T
  /**
   * Takes a status, as a read answered it or a `status` event carried it. While a promise it returns is unsettled,
   * the statuses that arrive wait, and only the latest of them is handed over once it settles.
   */
  take(status: Status, asked: T): unknown
  /**
   * Takes a failed read, with what this subscriber noted as it was asked, or as the failure is handed over when it was
   * still taking a status then. One still taking a status as the read fails is not told: the read is tried again.
   */
  failed?(error: unknown, asked: T): void
}

/** The scan status one tab follows; see `createStatusStore`. */
export interface StatusStore {
  /**
   * Follows the status for `subscriber` until the returned function is called. The first subscriber starts following,
   * which reads the status at once; one joining later is handed the statuses that arrive from then on, so a status
   * taken before it joined, which may be out of date by now, is never handed to it.
   */
  subscribeStatus<T>(this: void, subscriber: StatusSubscriber<T>): () => void
  /** Hands `observer` each status at once while anyone follows it, without following it for the observer. */
  observeStatus(this: void, observer: (status: Status) => void): () => void
  /**
   * The question changed, as after a scan starts or on Retry connection: drops the read on its way and, while the
   * stream is down or a read is still owed, reads at once (see `LiveTopicFollower.restart`).
   */
  restartStatus(this: void): void
  /**
   * When the server last reported the status, in answer to a read or as a status event; null until the first answer
   * and once following stops, as at sign-out. It lives apart from the status so that only the mobile "Updated …"
   * line re-renders on every answer, never the app shell around it.
   */
  getStatusUpdatedAt(this: void): Date | null
  subscribeStatusUpdatedAt(this: void, listener: () => void): () => void
}

/** Where the status store runs and how it reads the status: the tab's, and the API's `getStatus`, by default. */
export interface StatusStoreOptions extends LiveTab {
  read?: () => Promise<Status>
}

/** What the stores built on the status take from it. */
export type StatusFeed = Pick<StatusStore, 'subscribeStatus'>

/** One subscriber, with the status waiting while it takes another. */
interface Taker {
  subscriber: StatusSubscriber<unknown>
  /** The latest status that arrived while another was being taken, with what its read noted, if it noted. */
  waiting: { polled: Status; asked?: { value: unknown } } | null
  taking: boolean
}

/**
 * What each subscriber that notes noted as a read was asked; null for one still taking a status then, which notes as
 * the read's answer or failure is handed over.
 */
type ReadAsked = Map<Taker, { value: unknown } | null>

/** A status read's answer, with what each subscriber noted as it was asked. */
interface StatusRead {
  polled: Status
  asked: ReadAsked
}

/** A status read that failed, with what each subscriber noted as it was asked. */
class StatusReadFailure {
  constructor(
    readonly error: unknown,
    readonly asked: ReadAsked,
  ) {}
}

/**
 * The scan status of one tab, followed while anyone subscribes: the library data hook, and the download and bulk-job
 * stores while they have readers. While the server's event stream (`events`) is connected, each `status` event is
 * taken as it arrives and nothing is polled. Otherwise the status is polled: every ten seconds while the server is
 * idle, faster while a scan or a background search runs, and again soon after a failed read, also while the stream is
 * connected. The status is read at once when following starts, whether or not the stream is connected yet, and again
 * whenever the stream drops; a hidden tab reads nothing until it is shown (see `followLiveTopic`). The status is read
 * with `read`, and every wait runs on `page`, the tab's page.
 *
 * Each status is handed to every observer and subscriber as it arrives, so a subscriber that takes it at once never
 * waits for one that does not. A subscriber still taking a status (the library reading its results) is handed the
 * statuses that arrive meanwhile one at a time: they wait for it, and only the latest of those waiting is taken, so a
 * scan's stream of events never discards a results read under way. A poll answer asked before an event is never
 * taken.
 */
export function createStatusStore({
  events = liveEvents,
  page = browserPage,
  read = getStatus,
}: StatusStoreOptions = {}): StatusStore {
  const takers = new Set<Taker>()
  const observers = new Set<(status: Status) => void>()
  /** Follows the status over the event stream, polling while it is down, while anyone subscribes. */
  let follower: LiveTopicFollower | undefined
  let updatedAt: Date | null = null
  const updatedAtReaders = listeners()

  const setUpdatedAt = (answered: Date | null) => {
    updatedAt = answered
    updatedAtReaders.notify()
  }

  /** Hands `taker` the status waiting for it, one at a time: one taken asynchronously holds the next back. */
  function takeWaiting(taker: Taker): void {
    if (taker.taking) return
    taker.taking = true
    const step = (): void => {
      while (taker.waiting && takers.has(taker)) {
        const { polled, asked } = taker.waiting
        taker.waiting = null
        let taking: unknown
        try {
          taking = taker.subscriber.take(polled, asked ? asked.value : taker.subscriber.asking?.())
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

  /** Takes a status a read answered (with what each subscriber noted as it was asked) or an event carried. */
  function deliver(status: Status, asked?: ReadAsked): void {
    setUpdatedAt(new Date())
    for (const observer of [...observers]) {
      try {
        observer(status)
      } catch {
        /* the other observers are still told */
      }
    }
    for (const taker of [...takers]) {
      taker.waiting = { polled: status, asked: asked?.get(taker) ?? undefined }
      takeWaiting(taker)
    }
  }

  function follow(): LiveTopicFollower {
    return followLiveTopic<StatusRead, 'status'>(
      {
        events: ['status'],
        // Each read carries what its subscribers noted as it began to its own answer or failure. One still taking a
        // status notes later: polls go on while the library reads its results, and noting would drop that read.
        read: async () => {
          const asked: ReadAsked = new Map()
          for (const taker of takers)
            if (taker.subscriber.asking) asked.set(taker, taker.taking ? null : { value: taker.subscriber.asking() })
          try {
            return { polled: await read(), asked }
          } catch (error) {
            throw new StatusReadFailure(error, asked)
          }
        },
        takeRead: ({ polled, asked }) => {
          deliver(polled, asked)
          return statusPollDelay(polled)
        },
        takeEvent: ({ data }) => deliver(data),
        // A read that could not note what it asks has nothing to compare a later answer with, so it is not tried again.
        failed: failure => {
          if (!(failure instanceof StatusReadFailure)) return null
          for (const [taker, asked] of failure.asked) {
            if (!takers.has(taker) || (!asked && taker.taking)) continue
            try {
              taker.subscriber.failed?.(failure.error, asked ? asked.value : taker.subscriber.asking?.())
            } catch {
              /* the read is still tried again */
            }
          }
          return POLL_RETRY_MS
        },
      },
      events,
      page,
    )
  }

  return {
    subscribeStatus<T>(subscriber: StatusSubscriber<T>) {
      const taker: Taker = { subscriber, waiting: null, taking: false }
      takers.add(taker)
      follower ??= follow()
      return () => {
        if (!takers.delete(taker)) return
        taker.waiting = null
        if (takers.size) return
        follower?.stop()
        follower = undefined
        // The next session, after signing in again, has not been answered yet.
        setUpdatedAt(null)
      }
    },
    observeStatus(observer) {
      observers.add(observer)
      return () => void observers.delete(observer)
    },
    restartStatus: () => follower?.restart(),
    getStatusUpdatedAt: () => updatedAt,
    subscribeStatusUpdatedAt: updatedAtReaders.subscribe,
  }
}

/** The status this tab follows. */
export const statusStore = createStatusStore()

export const { subscribeStatus, observeStatus, restartStatus, getStatusUpdatedAt, subscribeStatusUpdatedAt } =
  statusStore

/** Compares two JSON values, as a status poll delivers them, by content. */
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

/**
 * The status to show after a poll: the one already shown when the poll reports nothing new, so an idle or
 * scanning poll that changed nothing re-renders nothing that reads it.
 */
export const keepUnchangedStatus = (shown: Status, polled: Status): Status =>
  sameValue(shown, polled) ? shown : polled
