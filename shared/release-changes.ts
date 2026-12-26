import type { ReleaseChange, ResultItem } from './contracts.js'

export const RELEASE_CHANGE_LABELS: Record<ReleaseChange['kind'], string> = {
  best: 'New best release',
  alternative: 'New alternative',
  updated: 'Release updated',
  removed: 'Release removed',
  regression: 'No longer the best release',
}

export const NEWLY_ADDED = 'Newly added to your library'

export const releaseResultIdentity = (result: Pick<ResultItem, 'library_key' | 'season'>): string =>
  JSON.stringify([result.library_key, result.season || 0])
