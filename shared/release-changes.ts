import type { ResultItem } from './contracts.js'

export const NEWLY_ADDED = 'Newly added to your library'

export const releaseResultIdentity = (result: Pick<ResultItem, 'library_key' | 'season'>): string =>
  JSON.stringify([result.library_key, result.season || 0])
