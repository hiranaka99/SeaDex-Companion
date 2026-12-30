import type { StatusKind } from '../../shared/season-status.js'

export type LibraryStatusFilter = '' | StatusKind
export type LibrarySort = 'recommended' | 'title' | 'size' | 'changed'

export interface LibraryFilters {
  search: string
  source: string
  statusFilter: LibraryStatusFilter
  sort: LibrarySort
  reversed: boolean
  episodes: boolean
  unseen: boolean
}

export const DEFAULT_LIBRARY_FILTERS: LibraryFilters = {
  search: '',
  source: '',
  statusFilter: '',
  sort: 'recommended',
  reversed: false,
  episodes: false,
  unseen: false,
}

export const STATUS_ORDER: StatusKind[] = ['review', 'upgrade', 'partial', 'missing', 'best', 'ignored']
const STATUSES: LibraryStatusFilter[] = ['', ...STATUS_ORDER]
const SORTS: LibrarySort[] = ['recommended', 'title', 'size', 'changed']
const TAB = 'anime'

export interface LibraryOrder {
  sort: LibrarySort
  ascending: boolean
}

export function libraryOrder({
  sort,
  reversed,
  unseen,
}: Pick<LibraryFilters, 'sort' | 'reversed' | 'unseen'>): LibraryOrder {
  if (unseen) return { sort: 'changed', ascending: false }
  return { sort, ascending: sort === 'title' ? !reversed : reversed }
}

export function parseLibraryFilters(hash: string): LibraryFilters {
  const [tab, query = ''] = hash.replace(/^#/, '').split('?')
  if (tab !== TAB || !query) return DEFAULT_LIBRARY_FILTERS
  const params = new URLSearchParams(query)
  const status = params.get('status') || ''
  const sort = SORTS.find(value => value === params.get('sort')) ?? 'recommended'
  return {
    search: params.get('q') || '',
    source: params.get('source') || '',
    statusFilter: STATUSES.includes(status as LibraryStatusFilter) ? (status as LibraryStatusFilter) : '',
    sort,
    reversed: sort !== 'recommended' && params.get('reverse') === '1',
    episodes: params.get('episodes') === '1',
    unseen: params.get('unseen') === '1',
  }
}

export function libraryFiltersHash(filters: LibraryFilters): string {
  const params = new URLSearchParams()
  if (filters.search.trim()) params.set('q', filters.search.trim())
  if (filters.statusFilter) params.set('status', filters.statusFilter)
  if (filters.source) params.set('source', filters.source)
  if (filters.sort !== 'recommended') {
    params.set('sort', filters.sort)
    if (filters.reversed) params.set('reverse', '1')
  }
  if (filters.episodes) params.set('episodes', '1')
  if (filters.unseen) params.set('unseen', '1')
  const query = params.toString()
  return `#${TAB}${query ? `?${query}` : ''}`
}
