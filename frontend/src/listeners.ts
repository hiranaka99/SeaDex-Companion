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
    notify: () => {
      for (const listener of [...registered]) listener()
    },
  }
}
