// The page the app runs in (its clock, whether it is shown, and when the tab closes or comes back), and waiting that a
// background browser tab stops outright: while the page is hidden no timer waits, and showing it again runs at once.
// Where `document` is not declared at all, as in the Node tests, the page counts as shown. The event client
// (live-events.ts), `followLiveTopic` (live-topic.ts) and the stores built on it take everything they need of the page
// from one of these, the browser's by default, so a test gives each tab a page of its own.

/** The page a tab's live updates run in: the browser's (`browserPage`), or a test's own. */
export interface PageEnvironment {
  /** The time now, in milliseconds, as `Date.now` gives it. */
  now(): number
  setTimeout(run: () => void, delay: number): unknown
  clearTimeout(timer: unknown): void
  /** Calls `run` every `every` ms until `clearInterval` is given what this returns. */
  setInterval(run: () => void, every: number): unknown
  clearInterval(timer: unknown): void
  /** Whether the page is hidden now, as a background tab is. */
  hidden(): boolean
  /** Calls `listener` whenever the page is hidden or shown; returns the function that stops it. */
  onVisibilityChange(listener: () => void): () => void
  /** Calls `listener` when the tab closes or navigates away (`pagehide`); returns the function that stops it. */
  onPageHide(listener: () => void): () => void
  /** Calls `listener` when the tab comes back from the browser's back-forward cache (`pageshow`). */
  onPageShow(listener: () => void): () => void
}

/** The browser's timers, or Node's where there is no `window`. */
const timers = (): Pick<Window, 'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval'> =>
  typeof window === 'undefined' ? globalThis : window
/** The browser's `document`; undefined where there is none, and the page then counts as shown. */
const documentNow = (): Document | undefined => (typeof document === 'undefined' ? undefined : document)
/** Where the browser tells the tab it closes or comes back; nowhere outside a browser. */
const lifecycle = (): EventTarget | undefined => (typeof addEventListener === 'function' ? globalThis : undefined)

/** Listens for `type` on `target` as each call is made; returns the function that stops it. */
function listenOn(target: EventTarget | undefined, type: string, listener: () => void): () => void {
  target?.addEventListener(type, listener)
  return () => target?.removeEventListener(type, listener)
}

/**
 * The browser's page. It finds `window` and `document` as each call is made, so the tab's module-level stores, made
 * as their modules load, use the page as it is when they start following.
 */
export const browserPage: PageEnvironment = {
  now: () => Date.now(),
  setTimeout: (run, delay) => timers().setTimeout(run, delay),
  clearTimeout: timer => timers().clearTimeout(timer as number),
  setInterval: (run, every) => timers().setInterval(run, every),
  clearInterval: timer => timers().clearInterval(timer as number),
  hidden: () => documentNow()?.hidden ?? false,
  onVisibilityChange: listener => listenOn(documentNow(), 'visibilitychange', listener),
  onPageHide: listener => listenOn(lifecycle(), 'pagehide', listener),
  onPageShow: listener => listenOn(lifecycle(), 'pageshow', listener),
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
