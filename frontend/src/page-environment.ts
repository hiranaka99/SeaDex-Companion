export interface PageEnvironment {
  setTimeout(run: () => void, delay: number): unknown
  clearTimeout(timer: unknown): void
  hidden(): boolean
  onVisibilityChange(listener: () => void): () => void
  onPageHide(listener: () => void): () => void
  onPageShow(listener: () => void): () => void
}

function listenOn(target: EventTarget, type: string, listener: () => void): () => void {
  target.addEventListener(type, listener)
  return () => target.removeEventListener(type, listener)
}

export const browserPage: PageEnvironment = {
  setTimeout: (run, delay) => window.setTimeout(run, delay),
  clearTimeout: timer => window.clearTimeout(timer as number),
  hidden: () => document.hidden,
  onVisibilityChange: listener => listenOn(document, 'visibilitychange', listener),
  onPageHide: listener => listenOn(window, 'pagehide', listener),
  onPageShow: listener => listenOn(window, 'pageshow', listener),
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
