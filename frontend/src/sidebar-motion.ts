// The page's width moves with the sidebar while the sidebar is dragged and while the shell animates a collapse, an
// expand or a keyboard resize. Work that measures the page as it follows that width waits until the sidebar settles.

const settledListeners = new Set<() => void>()
let dragging = false
let transitioning = false
/** A transition the browser drops without an end event (a hidden tab, a breakpoint change) must not hold work back. */
const TRANSITION_LIMIT_MS = 600
let transitionTimer: number | undefined

function notifyIfSettled() {
  if (sidebarMoving()) return
  for (const listener of [...settledListeners]) listener()
}

/** Whether the sidebar is being dragged or its width is animating. */
export function sidebarMoving(): boolean {
  return dragging || transitioning
}

/** Calls the listener each time the sidebar comes to rest. Returns the function that stops listening. */
export function onSidebarSettled(listener: () => void): () => void {
  settledListeners.add(listener)
  return () => {
    settledListeners.delete(listener)
  }
}

export function setSidebarDragging(active: boolean): void {
  dragging = active
  notifyIfSettled()
}

function setTransitioning(active: boolean) {
  window.clearTimeout(transitionTimer)
  transitioning = active
  if (active) transitionTimer = window.setTimeout(() => setTransitioning(false), TRANSITION_LIMIT_MS)
  else notifyIfSettled()
}

/** Follows the shell's column transition, the one that moves the page with the sidebar. Returns the cleanup. */
export function trackSidebarShell(shell: HTMLElement): () => void {
  const columns = (event: TransitionEvent) => event.target === shell && event.propertyName === 'grid-template-columns'
  const start = (event: TransitionEvent) => {
    if (columns(event)) setTransitioning(true)
  }
  const end = (event: TransitionEvent) => {
    if (!columns(event)) return
    // A transition cancelled by a newer one reports its end after the newer one has started.
    const running = shell
      .getAnimations()
      .some(
        animation =>
          animation instanceof CSSTransition &&
          animation.transitionProperty === 'grid-template-columns' &&
          animation.playState === 'running',
      )
    if (!running) setTransitioning(false)
  }
  shell.addEventListener('transitionrun', start)
  shell.addEventListener('transitionend', end)
  shell.addEventListener('transitioncancel', end)
  return () => {
    shell.removeEventListener('transitionrun', start)
    shell.removeEventListener('transitionend', end)
    shell.removeEventListener('transitioncancel', end)
    if (transitioning) setTransitioning(false)
  }
}
