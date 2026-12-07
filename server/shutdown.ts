import { RESTART_EXIT_CODE } from './launcher.js'
import { log } from './logging.js'
import { settleJsonWrites } from './persistence.js'

/** How long a graceful shutdown may take before it gives up waiting. */
const SHUTDOWN_DEADLINE_MS = 10_000

/** What a graceful shutdown runs. */
export interface ShutdownSteps {
  /** Stops accepting requests, and calls back once those under way have finished. */
  close: (done: (error?: Error) => void) => void
  /** The synchronous saves that must be on disk before the process ends; false when one of them failed. */
  flush: () => boolean
  /** Ends the process with `code`. */
  exit: (code: number) => void
  /** Waits for the background writes asked for so far: `settleJsonWrites` unless given. */
  settle?: () => Promise<void>
  /** Milliseconds the shutdown may take before it stops waiting: 10 seconds unless given. */
  deadline?: number
}

/**
 * Ends the process gracefully: closes the server, lets the background writes asked for so far land, then runs the
 * synchronous flushes and exits, with the launcher's restart code when `restart`, otherwise with 1 when closing or a
 * flush failed. The flushes always run: when closing or the writes outlast the deadline, they run then, overtaking
 * any background write still pending, and a shutdown that is not a restart exits as failed.
 */
export function shutDown(
  { close, flush, exit, settle = settleJsonWrites, deadline = SHUTDOWN_DEADLINE_MS }: ShutdownSteps,
  restart: boolean,
): void {
  let ended = false
  const end = (failed: boolean) => {
    if (ended) return
    ended = true
    clearTimeout(timer)
    const saved = flush()
    exit(restart ? RESTART_EXIT_CODE : failed || !saved ? 1 : 0)
  }
  const timer = setTimeout(() => {
    log('ERROR', 'Graceful shutdown timed out')
    end(true)
  }, deadline)
  timer.unref()
  close(error => {
    if (error) log('ERROR', `Shutdown failed: ${error.message}`)
    else log('INFO', 'Server stopped')
    // Results, rules, release changes and history written in the background land before the flushes.
    void settle().finally(() => end(Boolean(error)))
  })
}
