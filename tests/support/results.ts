import { clearResults, commitResults } from '../../server/current-results.js'

export { partRecord, resultItem, seasonResult, type PartFixture, type SeasonFields } from './season-result.js'

/**
 * Makes these the committed results, as a finished scan would: normalized, written to the test's `DATA_DIR`, and
 * read back through `currentResults` and `committedResults`. No results clears them instead.
 */
export function seedResults(results: readonly unknown[], lastRun = '2026-01-01T00:00:00.000Z'): void {
  if (!results.length) {
    clearResults()
    return
  }
  commitResults(results, lastRun)
}
