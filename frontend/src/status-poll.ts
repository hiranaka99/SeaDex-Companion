import { getStatus } from './api.js'
import { listeners } from './listeners.js'
import { liveEvents, type LiveEvents } from './live-events.js'
import type { Status } from './types.js'
import { visiblePoll, type VisiblePoll } from './visible-poll.js'

const POLL_SCANNING_MS = 1500
const POLL_PREFETCHING_MS = 4000
const POLL_IDLE_MS = 10_000
const POLL_RETRY_MS = 3000

/** How long to wait before the next status read: shorter while a scan or a background search runs. */
const statusPollDelay = (polled: Status): number =>
  polled.running ? POLL_SCANNING_MS : polled.usenet_prefetch?.running ? POLL_PREFETCHING_MS : POLL_IDLE_MS

/** What the app does with each status read. `T` is what a read notes as it begins, handed back with its outcome. */
export interface StatusPollHandlers<T> {
  /** A read begins: notes what its answer is to be compared with. */
  asking(): T
  /**
   * Takes the status a read or a `status` event answered; resolves false once that read is no longer the current one,
   * which stops polling.
   */
  answered(polled: Status, asked: T): Promise<boolean>
  /** Takes a failed read; false once that read is no longer the current one, which stops polling. */
  failed(error: unknown, asked: T): boolean
}

/**
 * Follows the scan status. While the server's event stream (`events`) is connected, each `status` event is taken
 * as it arrives and nothing is polled. Otherwise the status is polled: every ten seconds while the server is idle,
 * faster while a scan or a background search runs, and again soon after a failed read. After the first read a
 * background tab reads nothing and leaves no timer waiting, and showing it reads at once (see `visiblePoll`). The
 * status is read at once when following starts, whether or not the stream is connected yet, and again whenever the
 * stream drops.
 *
 * Events are taken one at a time, like poll answers: one that arrives while another is being taken waits for it, and
 * only the latest of those waiting is taken. Each is noted with `asking` as it is taken, so a poll answer asked
 * before it is no longer the current one.
 */
export function statusPoll<T>(handlers: StatusPollHandlers<T>, events: LiveEvents = liveEvents): VisiblePoll {
  const read = async () => {
    const asked = handlers.asking()
    try {
      const polled = await getStatus()
      return (await handlers.answered(polled, asked)) ? statusPollDelay(polled) : null
    } catch (error) {
      return handlers.failed(error, asked) ? POLL_RETRY_MS : null
    }
  }
  let polling: VisiblePoll | null = null
  let stopped = false
  let waiting: Status | null = null
  let taking = false
  const take = async () => {
    if (taking) return
    taking = true
    while (waiting && !stopped) {
      const next: Status = waiting
      waiting = null
      try {
        await handlers.answered(next, handlers.asking())
      } catch {
        /* the next event or poll is taken as usual */
      }
    }
    taking = false
  }
  const follow = () => {
    if (stopped) return
    if (events.connected()) {
      polling?.stop()
      polling = null
    } else polling ??= visiblePoll(read)
  }
  const stopEvents = events.subscribe('status', status => {
    waiting = status
    void take()
  })
  const stopConnection = events.subscribeConnection(follow)
  follow()
  // Polling reads at once; a stream already connected sent its status before this listened, so it is read once here.
  if (events.connected()) void read()
  return {
    // While the stream is connected, the next event is the fresh answer a restart would ask for.
    restart: () => polling?.restart(),
    stop() {
      stopped = true
      polling?.stop()
      polling = null
      stopConnection()
      stopEvents()
    },
  }
}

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

/**
 * When the server last reported the status, in answer to a poll or as a status event. It lives apart from the status
 * so that only the mobile "Updated …" line re-renders on every answer, never the app shell around it. Null before the
 * first answer.
 */
let statusUpdatedAt: Date | null = null
const statusUpdatedAtReaders = listeners()

/** Records when the status was last reported; null forgets it, as when following stops at sign-out. */
export function publishStatusUpdatedAt(answered: Date | null): void {
  statusUpdatedAt = answered
  statusUpdatedAtReaders.notify()
}

export const getStatusUpdatedAt = (): Date | null => statusUpdatedAt

export const subscribeStatusUpdatedAt = statusUpdatedAtReaders.subscribe
