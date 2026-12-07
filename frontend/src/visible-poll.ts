// Polling that a background browser tab stops outright: while the page is hidden no timer waits and nothing is read,
// and showing the page again reads at once. Where `document` is not declared at all, as in the Node tests, the page
// counts as shown.

import type { LiveEvents } from './live-events.js'

const page = (): Document | undefined => (typeof document === 'undefined' ? undefined : document)

/**
 * Runs `run` once `delay` has passed with the page shown. Hiding the page clears the timer; showing it again runs
 * `run` at once, as does any visibility change that finds the page shown. Returns a cancel, which leaves nothing
 * waiting.
 */
export function whenShownAfter(delay: number, run: () => void): () => void {
  const target = page()
  let timer: number | undefined
  const cancel = () => {
    target?.removeEventListener('visibilitychange', change)
    if (timer !== undefined) window.clearTimeout(timer)
    timer = undefined
  }
  const fire = () => {
    cancel()
    run()
  }
  function change() {
    if (!target?.hidden) return fire()
    if (timer !== undefined) window.clearTimeout(timer)
    timer = undefined
  }
  target?.addEventListener('visibilitychange', change)
  if (!target?.hidden)
    timer = window.setTimeout(() => {
      // A timer that fired has nothing left to clear.
      timer = undefined
      fire()
    }, delay)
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
  const target = page()
  let run = 0
  let stopped = false
  let reading = false
  let catchUp = false
  let cancelWait: (() => void) | undefined
  const shownWhileReading = () => {
    if (reading && !target?.hidden) catchUp = true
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
  target?.addEventListener('visibilitychange', shownWhileReading)
  restart()
  return {
    restart,
    stop() {
      stopped = true
      run += 1
      cancelWait?.()
      cancelWait = undefined
      target?.removeEventListener('visibilitychange', shownWhileReading)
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
