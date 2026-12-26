import type { Status } from './types.js'

const SCAN_RESULTS_REFRESH_MS = 10_000

/** Whether `status` calls for a read of the results: only a new revision does, and during a scan at most one every 10 seconds. */
export function resultsReadDue(
  status: Pick<Status, 'running' | 'results_revision'>,
  shown: { revision: string | undefined; loadedAt: number },
  now: number,
): boolean {
  if (status.results_revision && status.results_revision === shown.revision) return false
  return !status.running || now - shown.loadedAt >= SCAN_RESULTS_REFRESH_MS
}
