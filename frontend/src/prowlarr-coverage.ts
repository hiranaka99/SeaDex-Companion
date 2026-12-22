import { getProwlarrCoverage } from './api.js'
import { browserPage, whenShownAfter, type PageEnvironment } from './page-environment.js'
import type { ProwlarrCoverage } from '../../shared/contracts.js'

const FIRST_RETRY_MS = 5_000
const SLOWEST_RETRY_MS = 5 * 60_000
const NOTHING_COVERED: ProwlarrCoverage = { trackers: [], usenet: false }

export interface ProwlarrCoverageOptions {
  page?: PageEnvironment
  read?: typeof getProwlarrCoverage
}

export function askProwlarrCoverage(
  trackers: string[],
  take: (coverage: ProwlarrCoverage) => void,
  { page = browserPage, read = getProwlarrCoverage }: ProwlarrCoverageOptions = {},
): () => void {
  let stopped = false
  let retryMs = FIRST_RETRY_MS
  let cancelWait = () => {}
  const ask = () => {
    read(trackers).then(
      coverage => {
        if (!stopped) take(coverage)
      },
      () => {
        if (stopped) return
        cancelWait = whenShownAfter(retryMs, ask, page)
        retryMs = Math.min(retryMs * 2, SLOWEST_RETRY_MS)
        take(NOTHING_COVERED)
      },
    )
  }
  if (page.hidden()) cancelWait = whenShownAfter(0, ask, page)
  else ask()
  return () => {
    stopped = true
    cancelWait()
  }
}
