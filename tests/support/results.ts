import type { LibraryResult, ResultItem } from '../../shared/contracts.js'
import { clearResults, commitResults } from '../../server/current-results.js'
import { libraryResult } from '../../server/results-view.js'
import { resultItem, seasonResult, type SeasonFields } from './season-result.js'

export { partRecord, resultItem, seasonResult, type PartFixture, type SeasonFields } from './season-result.js'

/** A complete scan result as the browser reads it (`GET /api/results`), for tests that only care about a few fields. */
export const libraryItem = (fields: Partial<ResultItem>): LibraryResult => libraryResult(resultItem(fields))

/** A season result with these parts (`seasonResult`), as the browser reads it. */
export const librarySeason = (fields: SeasonFields): LibraryResult => libraryResult(seasonResult(fields))

/**
 * Makes these the committed results, as a finished scan would: normalized, written to the test's `DATA_DIR`, and
 * read back through `currentResults` and `committedResults`. No results clears them instead.
 */
export async function seedResults(results: readonly unknown[], lastRun = '2026-01-01T00:00:00.000Z'): Promise<void> {
  if (!results.length) {
    clearResults()
    return
  }
  await commitResults(results, lastRun)
}
