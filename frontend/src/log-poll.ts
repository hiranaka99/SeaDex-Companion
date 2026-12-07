import { getLogs } from './api.js'
import { visiblePoll, type VisiblePoll } from './visible-poll.js'

/** How often the Log page reads the server log while it is shown. */
export const LOG_POLL_MS = 3000

/** What the Log page does with each read of the server log. */
export interface LogPollHandlers {
  /** The latest `limit` lines of the log, as the server answered. */
  lines(lines: string[]): void
  /** The read failed; the next one follows at the usual pace. */
  failed(error: unknown): void
}

/**
 * Reads the server log's latest `limit` lines every few seconds. After the first read a background tab reads nothing
 * and leaves no timer waiting, and showing it reads at once (see `visiblePoll`). Once stopped, a read still on its
 * way is not handed on.
 */
export function logPoll(limit: number, handlers: LogPollHandlers): VisiblePoll {
  let stopped = false
  const poll = visiblePoll(async () => {
    try {
      const data = await getLogs(limit)
      if (!stopped) handlers.lines(data.lines || [])
    } catch (error) {
      if (!stopped) handlers.failed(error)
    }
    return stopped ? null : LOG_POLL_MS
  })
  return {
    restart: () => poll.restart(),
    stop() {
      stopped = true
      poll.stop()
    },
  }
}
