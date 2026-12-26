import type { LibraryResult, ResultItem } from '../../shared/contracts.js'
import { beginScanResults, clearResults, type ResultSettings } from '../../server/current-results.js'
import { normalizeResults } from '../../server/result-model.js'
import { libraryResult } from '../../server/results-view.js'
import { resultItem, seasonResult, type SeasonFields } from './season-result.js'

export {
  partRecord,
  resultItem,
  seasonResult,
  withoutComparedFields,
  type PartFixture,
  type SeasonFields,
} from './season-result.js'

export const libraryItem = (fields: Partial<ResultItem>): LibraryResult => libraryResult(resultItem(fields))

export const librarySeason = (fields: SeasonFields): LibraryResult => libraryResult(seasonResult(fields))

export async function seedResults(
  results: readonly unknown[],
  lastRun = '2026-01-01T00:00:00.000Z',
  settings?: ResultSettings,
): Promise<void> {
  if (!results.length) {
    clearResults()
    return
  }
  const scan = beginScanResults(() => false)
  scan.add(normalizeResults(results))
  await scan.commit(lastRun, settings)
}
