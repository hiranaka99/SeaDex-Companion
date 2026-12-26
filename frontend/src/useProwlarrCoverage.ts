import { useEffect, useMemo, useState } from 'react'
import type { Config, ResultItem } from './types'
import { prowlarrConfigured } from './send-routes'
import { askProwlarrCoverage } from './prowlarr-coverage'

/** Until Prowlarr answers nothing is covered, so no download is offered that would only fail. */
export function useProwlarrCoverage(
  config: Config | null,
  results: ResultItem[],
  resultsLoaded: boolean,
): Config | null {
  const trackers = useMemo(
    () =>
      [
        ...new Set(
          results.flatMap(result =>
            result.releases
              .filter(release => !release.torrent_available && release.private_sources?.length)
              .map(release => release.tracker.trim())
              .filter(Boolean),
          ),
        ),
      ].sort(),
    [results],
  )
  const enabled = resultsLoaded && prowlarrConfigured(config)
  const listed = JSON.stringify(trackers)
  const [coverage, setCoverage] = useState<{
    config: Config | null
    listed: string
    value: Config['prowlarr_coverage']
  } | null>(null)

  useEffect(() => {
    if (!enabled) return
    return askProwlarrCoverage(trackers, value => setCoverage({ config, listed, value }))
  }, [enabled, config, listed])

  const answer = enabled && coverage?.config === config && coverage.listed === listed ? coverage.value : null
  return useMemo(() => (config && answer ? { ...config, prowlarr_coverage: answer } : config), [config, answer])
}
