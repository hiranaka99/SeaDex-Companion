import { useEffect, useRef } from 'react'

const SEARCH_ADDRESS_DELAY_MS = 250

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
    window.addEventListener('pagehide', commit)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pagehide', commit)
    }
  }, [active, filters, search, write])
}
