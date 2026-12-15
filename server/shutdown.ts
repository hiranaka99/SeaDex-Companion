import { RESTART_EXIT_CODE } from './launcher.js'
import { log } from './logging.js'
import { settleJsonWrites } from './persistence.js'

const SHUTDOWN_DEADLINE_MS = 10_000

export interface ShutdownSteps {
  close: (done: (error?: Error) => void) => void
  flush: () => boolean
  exit: (code: number) => void
  settle?: () => Promise<void>
  deadline?: number
}

/** The flushes always run: past the deadline they overtake any background write still pending. */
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
    void settle().finally(() => end(Boolean(error)))
  })
}
