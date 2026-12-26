import { useEffect, useRef } from 'react'

const SEARCH_ADDRESS_DELAY_MS = 250

export function useAddressFilters<F extends object>(
  active: boolean,
  filters: F,
  search: keyof F,
  toHash: (filters: F) => string,
): void {
  const written = useRef<F | null>(null)
  useEffect(() => {
    if (!active) {
      written.current = null
      return
    }
    const previous = written.current
    const commit = () => {
      written.current = filters
      const next = toHash(filters)
      // replaceState keeps filtering out of the back-button history and fires no hashchange.
      if (window.location.hash !== next) window.history.replaceState(window.history.state, '', next)
    }
    const onlySearchChanged =
      previous !== null &&
      (Object.keys(filters) as (keyof F)[]).every(key => key === search || previous[key] === filters[key])
    if (!onlySearchChanged) {
      commit()
      return
    }
    const timer = window.setTimeout(commit, SEARCH_ADDRESS_DELAY_MS)
    window.addEventListener('pagehide', commit)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pagehide', commit)
    }
  }, [active, filters, search, toHash])
}
