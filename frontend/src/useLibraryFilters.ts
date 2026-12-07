import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_LIBRARY_FILTERS,
  libraryFiltersHash,
  parseLibraryFilters,
  type LibraryFilters,
} from './library-filters'

export type { LibraryFilters, LibrarySort, LibraryStatusFilter } from './library-filters'

/** How long typing must pause before the search reaches the address. */
const SEARCH_ADDRESS_DELAY_MS = 250

function writeAddress(filters: LibraryFilters) {
  const next = libraryFiltersHash(filters)
  // replaceState keeps typing out of the back-button history and fires no hashchange.
  if (window.location.hash !== next) window.history.replaceState(window.history.state, '', next)
}

/**
 * Library search, filters and sort, kept in the URL hash while the Library page is open so a reload, a bookmark or
 * the back button returns to the same view. A filter or sort choice reaches the address at once; typed search
 * reaches it once typing pauses.
 */
export function useLibraryFilters(active: boolean) {
  const [filters, setFilters] = useState<LibraryFilters>(() => parseLibraryFilters(window.location.hash))
  const written = useRef<LibraryFilters | null>(null)

  useEffect(() => {
    if (!active) {
      written.current = null
      return
    }
    const previous = written.current
    const onlySearchChanged =
      previous !== null &&
      (Object.keys(filters) as (keyof LibraryFilters)[]).every(
        key => key === 'search' || previous[key] === filters[key],
      )
    if (!onlySearchChanged) {
      written.current = filters
      writeAddress(filters)
      return
    }
    const write = () => {
      written.current = filters
      writeAddress(filters)
    }
    const timer = window.setTimeout(write, SEARCH_ADDRESS_DELAY_MS)
    // Leaving the page mid-pause still keeps what was typed for the reload or the restored tab.
    window.addEventListener('pagehide', write)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pagehide', write)
    }
  }, [active, filters])

  const update = useCallback(
    <Key extends keyof LibraryFilters>(key: Key, value: LibraryFilters[Key]) =>
      setFilters(current => (current[key] === value ? current : { ...current, [key]: value })),
    [],
  )
  const reset = useCallback(() => setFilters(DEFAULT_LIBRARY_FILTERS), [])

  return { filters, update, reset }
}
