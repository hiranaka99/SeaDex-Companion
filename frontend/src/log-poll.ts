import { getLogs } from './api.js'
import { liveEvents, type LiveEventData, type LiveEvents } from './live-events.js'
import { visiblePoll, whenShownAfter, type VisiblePoll } from './visible-poll.js'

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

/** A log line id, `<epoch>.<number>`, split into the epoch and the log sequence number. */
interface LineId {
  epoch: string
  number: number
}

const parseId = (id: string | undefined): LineId | null => {
  const cut = id?.lastIndexOf('.') ?? -1
  const number = Number(id?.slice(cut + 1))
  return id && cut > 0 && Number.isInteger(number) ? { epoch: id.slice(0, cut), number } : null
}

type Streamed = { kind: 'log'; data: LiveEventData['log'] } | { kind: 'reset'; data: LiveEventData['log_reset'] }

/**
 * Follows the server log's latest `limit` lines. While the server's event stream (`events`) is connected, it asks the
 * stream for log lines and appends each one as it arrives, reading nothing. The server sends the lines since the last
 * one this tab took; when it cannot (`log_reset`), or a line shows lines were missed (a gap in the sequence numbers,
 * or another epoch, as after a restart), the log is read once and the lines streamed meanwhile are added after it,
 * skipping those the read already had. A line already held is skipped.
 *
 * While the stream is down, the log is read every few seconds, at once when following starts and when the stream
 * drops. After the first read a background tab reads nothing and leaves no timer waiting, and showing it reads at once
 * (see `visiblePoll`). Once stopped, a read still on its way is not handed on.
 */
export function logPoll(limit: number, handlers: LogPollHandlers, events: LiveEvents = liveEvents): VisiblePoll {
  let stopped = false
  let shown: string[] = []
  /** The id of the newest line shown, or null when none is known. */
  let last: LineId | null = null
  /** Reads under way; streamed lines wait for the last to answer. */
  let reading = 0
  let asked = 0
  let waiting: Streamed[] = []
  let cancelRetry: (() => void) | null = null
  let polling: VisiblePoll | null = null

  const show = (lines: string[]) => {
    shown = lines
    handlers.lines(shown)
  }
  /** Reads the log; true once it answered. A read asked after it answers for both. */
  const read = async (): Promise<boolean> => {
    reading++
    const ask = ++asked
    try {
      const data = await getLogs(limit)
      if (!stopped && ask === asked) {
        last = parseId(data.last_id)
        show((data.lines || []).slice(-limit))
      }
      return true
    } catch (error) {
      if (!stopped) handlers.failed(error)
      return false
    } finally {
      if (--reading === 0) {
        const taken = waiting
        waiting = []
        for (const streamed of taken) take(streamed)
      }
    }
  }
  /** Reads the log to catch up while the stream is connected; a failed read is tried again after the poll's delay. */
  const catchUp = () => {
    void read().then(answered => {
      if (answered || stopped || !events.connected() || cancelRetry) return
      cancelRetry = whenShownAfter(LOG_POLL_MS, () => {
        cancelRetry = null
        catchUp()
      })
    })
  }
  const take = (streamed: Streamed) => {
    if (stopped) return
    if (reading) return void waiting.push(streamed)
    // A read is due; it answers with this line too.
    if (cancelRetry) return
    const id = parseId(streamed.data.id)
    // How far the line is past the newest one shown, in the same epoch; null when that cannot be told.
    const ahead = last !== null && id !== null && id.epoch === last.epoch ? id.number - last.number : null
    if (streamed.kind === 'reset') {
      if (ahead === null || ahead > 0) catchUp()
      return
    }
    if (ahead !== null && ahead <= 0) return
    if (ahead === 1) {
      last = id
      return show([...shown, streamed.data.line].slice(-limit))
    }
    catchUp()
  }
  const follow = () => {
    if (stopped) return
    const live = events.connected()
    handlers.streaming?.(live)
    if (live) {
      polling?.stop()
      polling = null
      return
    }
    cancelRetry?.()
    cancelRetry = null
    polling ??= visiblePoll(async () => {
      await read()
      return stopped ? null : LOG_POLL_MS
    })
  }
  const stopLines = events.subscribe('log', data => take({ kind: 'log', data }))
  const stopResets = events.subscribe('log_reset', data => take({ kind: 'reset', data }))
  const stopConnection = events.subscribeConnection(follow)
  follow()
  return {
    // While the stream is connected, the next line is the fresh answer a restart would ask for.
    restart: () => polling?.restart(),
    stop() {
      stopped = true
      polling?.stop()
      polling = null
      cancelRetry?.()
      cancelRetry = null
      stopConnection()
      stopResets()
      stopLines()
    },
  }
}
