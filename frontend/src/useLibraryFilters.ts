import { useCallback, useState } from 'react'
import {
  DEFAULT_LIBRARY_FILTERS,
  libraryFiltersHash,
  parseLibraryFilters,
  type LibraryFilters,
} from './library-filters'
import { useAddressFilters } from './useAddressFilters'

const LIBRARY_ADDRESS = {
  page: 'anime',
  search: 'search',
  toHash: libraryFiltersHash,
  parse: parseLibraryFilters,
} as const

export function useLibraryFilters(active: boolean) {
  const [filters, setFilters] = useState<LibraryFilters>(() => parseLibraryFilters(window.location.hash))
  useAddressFilters(active, filters, setFilters, LIBRARY_ADDRESS)

  const update = useCallback(
    <Key extends keyof LibraryFilters>(key: Key, value: LibraryFilters[Key]) =>
      setFilters(current => {
        if (current[key] === value) return current
        const next = { ...current, [key]: value }
        if (key === 'sort') next.reversed = false
        return next
      }),
    [],
  )
  const reset = useCallback(() => setFilters(DEFAULT_LIBRARY_FILTERS), [])

  return { filters, update, reset }
}
