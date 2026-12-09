import { getLogs } from './api.js'
import { parseLogLineId } from '../../shared/contracts.js'
import { liveEvents } from './live-events.js'
import { followLiveTopic, type LiveTab, type LiveTopicFollower } from './live-topic.js'
import { browserPage } from './page-environment.js'

/** How often the Log page reads the server log while it is shown and the event stream is down. */
export const LOG_POLL_MS = 3000

/** What the Log page does with the server log as it changes. */
export interface LogPollHandlers {
  /** The latest `limit` lines of the log, after a read or a streamed line. */
  lines(lines: string[]): void
  /** A read failed; the next one follows at the usual pace. */
  failed(error: unknown): void
  /** Whether new lines now arrive over the event stream (true) or by polling (false); told at once and on change. */
  streaming?(live: boolean): void
}

/** Where the log is followed and how it is read (its latest `limit` lines): the tab's, and the API's, by default. */
export interface LogPollOptions extends LiveTab {
  read?: typeof getLogs
}

/** The server log being followed; see `logPoll`. */
export type LogPoll = Pick<LiveTopicFollower, 'restart' | 'stop'>

/**
 * Follows the server log's latest `limit` lines. While the server's event stream (`events`) is connected, it asks the
 * stream for log lines and appends each one as it arrives, reading nothing. The server sends the lines since the last
 * one this tab took; when it cannot (`log_reset`), or a line shows lines were missed (a gap in the sequence numbers,
 * or another epoch, as after a restart), the log is read once, and a read that fails is tried again every few seconds
 * while the page is shown. Lines streamed while a read is on its way or due again are added after it, skipping those
 * the read already had. A line already held is skipped.
 *
 * While the stream is down, the log is read every few seconds, at once when following starts and when the stream
 * drops; a hidden tab reads nothing until it is shown (see `followLiveTopic`). Once stopped, a read still on its way
 * is not handed on.
 */
export function logPoll(
  limit: number,
  handlers: LogPollHandlers,
  { events = liveEvents, page = browserPage, read = getLogs }: LogPollOptions = {},
): LogPoll {
  let shown: string[] = []
  /** The id of the newest line shown, or null when none is known. */
  let last: ReturnType<typeof parseLogLineId> = null
  const show = (lines: string[]) => {
    shown = lines
    handlers.lines(shown)
  }
  const follower: LiveTopicFollower = followLiveTopic(
    {
      events: ['log', 'log_reset'],
      read: () => read(limit),
      takeRead: data => {
        last = parseLogLineId(data.last_id)
        show((data.lines || []).slice(-limit))
        return LOG_POLL_MS
      },
      takeEvent: streamed => {
        const id = parseLogLineId(streamed.data.id)
        // How far the line is past the newest one shown, in the same epoch; null when that cannot be told.
        const ahead = last !== null && id !== null && id.epoch === last.epoch ? id.number - last.number : null
        if (streamed.name === 'log_reset') {
          if (ahead === null || ahead > 0) follower.readNow()
          return
        }
        if (ahead !== null && ahead <= 0) return
        if (ahead === 1) {
          last = id
          return show([...shown, streamed.data.line].slice(-limit))
        }
        follower.readNow()
      },
      failed: error => {
        handlers.failed(error)
        return LOG_POLL_MS
      },
      connection: live => handlers.streaming?.(live),
    },
    events,
    page,
  )
  return follower
}
