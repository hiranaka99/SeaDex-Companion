interface Watch {
  element: HTMLElement
  onChange: (overflows: boolean) => void
  overflows: boolean | null
}

// Every watched box and its children share one observer, so a page of cards resizing together is read in one pass.
const watches = new Map<Element, Watch>()
let observer: ResizeObserver | null = null

function sharedObserver(): ResizeObserver {
  observer ??= new ResizeObserver(entries => {
    const changed = new Set<Watch>()
    for (const entry of entries) {
      const watch = watches.get(entry.target)
      if (watch) changed.add(watch)
    }
    // Read every changed box before reporting any, so a report that changes the page cannot force a layout per box.
    const readings = [...changed].map(watch => ({
      watch,
      overflows: watch.element.scrollHeight > watch.element.clientHeight + 1,
    }))
    for (const { watch, overflows } of readings) {
      if (overflows === watch.overflows) continue
      watch.overflows = overflows
      watch.onChange(overflows)
    }
  })
  return observer
}

/**
 * Reports whether the element's content is taller than the element, now and whenever the element or one of its
 * children changes size. Returns the function that stops watching.
 */
export function watchOverflow(element: HTMLElement, onChange: (overflows: boolean) => void): () => void {
  const watch: Watch = { element, onChange, overflows: null }
  const targets = [element, ...element.children]
  const resize = sharedObserver()
  for (const target of targets) {
    watches.set(target, watch)
    resize.observe(target)
  }
  return () => {
    for (const target of targets) {
      if (watches.get(target) !== watch) continue
      watches.delete(target)
      resize.unobserve(target)
    }
  }
}
