import type { ReleaseChange, ResultItem } from './contracts.js'

export const RELEASE_CHANGE_LABELS: Record<ReleaseChange['kind'], string> = {
  best: 'New best release',
  alternative: 'New alternative',
  updated: 'Release updated',
  removed: 'Release removed',
  regression: 'No longer the best release',
}

export const NEWLY_ADDED = 'Newly added to your library'

export function releaseResultIdentity(
  result: Pick<ResultItem, 'library_key' | 'arr' | 'group_id' | 'anilist_id' | 'title' | 'season'>,
): string {
  return JSON.stringify([
    result.library_key || `${result.arr}:${result.group_id ?? result.anilist_id ?? result.title}`,
    result.season || 0,
  ])
}
