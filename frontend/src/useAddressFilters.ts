import { useEffect, useRef } from 'react'
import type { TabId } from './types'

const SEARCH_ADDRESS_DELAY_MS = 250

interface AddressFilters<F> {
  page: TabId
  search: keyof F
  toHash: (filters: F) => string
  parse: (hash: string) => F
}

export function useAddressFilters<F extends object>(
  active: boolean,
  filters: F,
  setFilters: (filters: F) => void,
  { page, search, toHash, parse }: AddressFilters<F>,
): void {
  const written = useRef<F | null>(null)
  useEffect(() => {
    const follow = (event: HashChangeEvent) => {
      // Read from the event: the page this address opens may already have written its earlier filters over it.
      const { hash } = new URL(event.newURL)
      if (hash.startsWith(`#${page}?`)) setFilters(parse(hash))
    }
    window.addEventListener('hashchange', follow)
    return () => window.removeEventListener('hashchange', follow)
  }, [page, parse, setFilters])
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
