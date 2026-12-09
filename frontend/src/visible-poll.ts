// Polling that a background browser tab stops outright: while the page is hidden no timer waits and nothing is read,
// and showing the page again reads at once. Where `document` is not declared at all, as in the Node tests, the page
// counts as shown.

import type { LiveEvents } from './live-events.js'

/** The clock and visibility of the page a poll runs in: the browser's (`browserPage`), or a test's own. */
export interface PageEnvironment {
  setTimeout(run: () => void, delay: number): unknown
  clearTimeout(timer: unknown): void
  /** Whether the page is hidden now, as a background tab is. */
  hidden(): boolean
  /** Calls `listener` whenever the page is hidden or shown; returns the function that stops it. */
  onVisibilityChange(listener: () => void): () => void
}

/** The browser's timers, or Node's where there is no `window`. */
const timers = (): Pick<Window, 'setTimeout' | 'clearTimeout'> => (typeof window === 'undefined' ? globalThis : window)
/** The browser's `document`; undefined where there is none, and the page then counts as shown. */
const documentNow = (): Document | undefined => (typeof document === 'undefined' ? undefined : document)

/**
 * The browser's page. It finds `window` and `document` as each call is made, so a test that installs its own before
 * a poll starts is the page that poll runs in.
 */
export const browserPage: PageEnvironment = {
  setTimeout: (run, delay) => timers().setTimeout(run, delay),
  clearTimeout: timer => timers().clearTimeout(timer as number),
  hidden: () => documentNow()?.hidden ?? false,
  onVisibilityChange(listener) {
    const target = documentNow()
    target?.addEventListener('visibilitychange', listener)
    return () => target?.removeEventListener('visibilitychange', listener)
  },
}

/**
 * Runs `run` once `delay` has passed with the page shown. Hiding the page clears the timer; showing it again runs
 * `run` at once, as does any visibility change that finds the page shown. Returns a cancel, which leaves nothing
 * waiting.
 */
export function whenShownAfter(delay: number, run: () => void, page: PageEnvironment = browserPage): () => void {
  let timer: unknown
  let waiting = false
  const clear = () => {
    if (waiting) page.clearTimeout(timer)
    waiting = false
  }
  let stopListening = () => {}
  const cancel = () => {
    stopListening()
    clear()
  }
  const fire = () => {
    cancel()
    run()
  }
  stopListening = page.onVisibilityChange(() => {
    if (!page.hidden()) return fire()
    clear()
  })
  if (!page.hidden()) {
    waiting = true
    timer = page.setTimeout(() => {
      // A timer that fired has nothing left to clear.
      waiting = false
      fire()
    }, delay)
  }
  return cancel
}

/** A polling loop that a hidden page stops; see `visiblePoll`. */
export interface VisiblePoll {
  /** Reads at once; a read already on its way is superseded, and its answer schedules nothing. */
  restart(): void
  /** Stops the loop: no timer waits and nothing more is read. */
  stop(): void
}

/**
 * Reads at once, even in a hidden page, so a tab opened in the background is ready when it is shown; then reads
 * again after the delay each read answers with (null stops the loop), waiting while the page is shown only. Showing
 * the page while a read is on its way reads again as soon as it is answered, since it may have been asked before.
 * A read is expected to handle its own failures; one that rejects stops the loop.
 */
export function visiblePoll(read: () => Promise<number | null>): VisiblePoll {
  let run = 0
  let stopped = false
  let reading = false
  let catchUp = false
  let cancelWait: (() => void) | undefined
  const shownWhileReading = () => {
    if (reading && !browserPage.hidden()) catchUp = true
  }
  const restart = () => {
    if (stopped) return
    cancelWait?.()
    cancelWait = undefined
    const current = ++run
    reading = true
    catchUp = false
    void read()
      .catch(() => null)
      .then(delay => {
        if (current !== run || stopped) return
        reading = false
        if (delay !== null) cancelWait = whenShownAfter(catchUp ? 0 : delay, restart)
      })
  }
  const stopListening = browserPage.onVisibilityChange(shownWhileReading)
  restart()
  return {
    restart,
    stop() {
      stopped = true
      run += 1
      cancelWait?.()
      cancelWait = undefined
      stopListening()
    },
  }
}

/**
 * A `visiblePoll` of `read` that runs only while the server's event stream (`events`) is down: a stream that connects
 * stops it, and one that drops starts it again, which reads at once. `connection` is told whether the stream is
 * connected as polling starts and at each change, before the loop follows it. While the stream is connected,
 * `restart` does nothing: the stream's next event is the fresh answer it would ask for.
 */
export function pollWhileStreamDown(
  events: Pick<LiveEvents, 'connected' | 'subscribeConnection'>,
  read: () => Promise<number | null>,
  connection?: (connected: boolean) => void,
): VisiblePoll {
  let polling: VisiblePoll | null = null
  let stopped = false
  const follow = () => {
    if (stopped) return
    const connected = events.connected()
    connection?.(connected)
    if (!connected) polling ??= visiblePoll(read)
    else {
      polling?.stop()
      polling = null
    }
  }
  const stopConnection = events.subscribeConnection(follow)
  follow()
  return {
    restart: () => polling?.restart(),
    stop() {
      stopped = true
      polling?.stop()
      polling = null
      stopConnection()
    },
  }
}
