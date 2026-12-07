/** The readers of a small store: `subscribe` adds one and returns the function that removes it; `notify` calls each. */
export interface Listeners {
  subscribe: (listener: () => void) => () => void
  notify: () => void
}

export function listeners(): Listeners {
  const registered = new Set<() => void>()
  return {
    subscribe(listener) {
      registered.add(listener)
      return () => void registered.delete(listener)
    },
    // A listener that unsubscribes while being called does not stop the others.
    notify: () => {
      for (const listener of [...registered]) listener()
    },
  }
}
