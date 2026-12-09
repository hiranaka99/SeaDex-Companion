// The page the app runs in (its clock and whether it is shown), and waiting that a background browser tab stops
// outright: while the page is hidden no timer waits, and showing it again runs at once. Where `document` is not
// declared at all, as in the Node tests, the page counts as shown. `followLiveTopic` (live-topic.ts) builds its
// polling on these.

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
