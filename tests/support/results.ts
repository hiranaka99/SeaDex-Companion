import { clearResults, commitResults } from '../../server/current-results.js'
import { normalizeResults } from '../../server/result-model.js'
import type { ResultItem } from '../../shared/contracts.js'

/**
 * Makes these the committed results, as a finished scan would: normalized, written to the test's `DATA_DIR`, and
 * read back through `currentResults` and `committedResults`. No results clears them instead.
 */
export function seedResults(results: readonly unknown[], lastRun = '2026-01-01T00:00:00.000Z'): void {
  if (!results.length) {
    clearResults()
    return
  }
  commitResults(normalizeResults(results), lastRun)
}

/** A complete scan result for tests that only care about a few fields. */
export function resultItem(fields: Partial<ResultItem>): ResultItem {
  return {
    key: '',
    group_id: null,
    arr: '',
    title: '',
    season: null,
    status: 'missing',
    have: [],
    local_size: 0,
    best_group: null,
    best_size: 0,
    releases: [],
    url: null,
    notes: null,
    image: null,
    banner: null,
    anilist_id: null,
    arr_url: null,
    ...fields,
  }
}
