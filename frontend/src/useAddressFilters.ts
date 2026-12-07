import { useEffect, useRef } from 'react'

/** How long typing must pause before the search reaches the address. */
const SEARCH_ADDRESS_DELAY_MS = 250

/**
 * Keeps a page's search and filters in the address while the page is open, so a reload, a bookmark or the back button
 * returns to the same view. A change to any filter but `search` reaches the address at once; typed search reaches it
 * once typing pauses, or as the page is left mid-pause. `filters` and `write` must keep their identity while nothing
 * changes.
 */
export function useAddressFilters<F extends object>(
  active: boolean,
  filters: F,
  search: keyof F,
  write: (filters: F) => void,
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
      write(filters)
    }
    const onlySearchChanged =
      previous !== null &&
      (Object.keys(filters) as (keyof F)[]).every(key => key === search || previous[key] === filters[key])
    if (!onlySearchChanged) {
      commit()
      return
    }
    const timer = window.setTimeout(commit, SEARCH_ADDRESS_DELAY_MS)
    // Leaving the page mid-pause still keeps what was typed for the reload or the restored tab.
    window.addEventListener('pagehide', commit)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pagehide', commit)
    }
  }, [active, filters, search, write])
}
