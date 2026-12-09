import { getStatus } from './api.js'
import { listeners } from './listeners.js'
import { liveEvents, type LiveEvents } from './live-events.js'
import { followLiveTopic, type LiveTopicFollower } from './live-topic.js'
import type { Status } from './types.js'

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

/** A status read's answer, with what the read noted as it began. */
interface StatusRead<T> {
  polled: Status
  asked: T
}

/** A status read that failed, with what it noted as it began. */
class StatusReadFailure<T> {
  constructor(
    readonly error: unknown,
    readonly asked: T,
  ) {}
}

/**
 * The status being followed: `restart` drops the read on its way and, while the stream is down or a read is still owed
 * (one on its way, or a failed one due again), reads at once.
 */
export type StatusPoll = Pick<LiveTopicFollower, 'restart' | 'stop'>

/**
 * Follows the scan status. While the server's event stream (`events`) is connected, each `status` event is taken
 * as it arrives and nothing is polled. Otherwise the status is polled: every ten seconds while the server is idle,
 * faster while a scan or a background search runs, and again soon after a failed read, also while the stream is
 * connected. The status is read at once when following starts, whether or not the stream is connected yet, and again
 * whenever the stream drops; a hidden tab reads nothing until it is shown (see `followLiveTopic`).
 *
 * Events are taken one at a time: one that arrives while another is being taken waits for it, and only the latest of
 * those waiting is taken. Each is noted with `asking` as it is taken, and a poll answer asked before an event is never
 * taken.
 */
export function statusPoll<T>(handlers: StatusPollHandlers<T>, events: LiveEvents = liveEvents): StatusPoll {
  return followLiveTopic<StatusRead<T>, 'status'>(
    {
      events: ['status'],
      // Each read carries what it noted as it began to its own answer or failure.
      read: async () => {
        const asked = handlers.asking()
        try {
          return { polled: await getStatus(), asked }
        } catch (error) {
          throw new StatusReadFailure(error, asked)
        }
      },
      takeRead: async ({ polled, asked }) =>
        (await handlers.answered(polled, asked)) ? statusPollDelay(polled) : null,
      takeEvent: async ({ data }) => {
        await handlers.answered(data, handlers.asking())
      },
      // A read that could not note what it asks has nothing to compare a later answer with, so it is not tried again.
      failed: failure =>
        failure instanceof StatusReadFailure && handlers.failed(failure.error, (failure as StatusReadFailure<T>).asked)
          ? POLL_RETRY_MS
          : null,
    },
    events,
  )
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
