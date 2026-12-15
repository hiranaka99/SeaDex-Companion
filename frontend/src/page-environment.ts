export interface PageEnvironment {
  now(): number
  setTimeout(run: () => void, delay: number): unknown
  clearTimeout(timer: unknown): void
  setInterval(run: () => void, every: number): unknown
  clearInterval(timer: unknown): void
  hidden(): boolean
  onVisibilityChange(listener: () => void): () => void
  onPageHide(listener: () => void): () => void
  onPageShow(listener: () => void): () => void
}

const timers = (): Pick<Window, 'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval'> =>
  typeof window === 'undefined' ? globalThis : window
const documentNow = (): Document | undefined => (typeof document === 'undefined' ? undefined : document)
const lifecycle = (): EventTarget | undefined => (typeof addEventListener === 'function' ? globalThis : undefined)

function listenOn(target: EventTarget | undefined, type: string, listener: () => void): () => void {
  target?.addEventListener(type, listener)
  return () => target?.removeEventListener(type, listener)
}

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
      waiting = false
      fire()
    }, delay)
  }
  return cancel
}
