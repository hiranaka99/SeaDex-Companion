import { useEffect, useMemo, useState } from 'react'
import * as api from './api'
import type { ProwlarrSearchStatus } from '../../shared/contracts'
import type { Config, ResultItem } from './types'
import { prowlarrConfigured } from './send-routes'
import { searchStatusReader } from './prowlarr-search-status'

export function useProwlarrSearchStatus(
  config: Config | null,
  active: boolean,
  refresh = '',
): ProwlarrSearchStatus | null {
  const [read] = useState(searchStatusReader)
  const enabled = prowlarrConfigured(config)
  const scope = JSON.stringify([enabled, config?.prowlarr_url, config?.prowlarr_key_configured, config?.download_mode])
  const [status, setStatus] = useState<{ scope: string; value: ProwlarrSearchStatus | null } | null>(null)

  useEffect(() => {
    if (!active || !enabled) return
    let current = true
    void read(config, refresh).then(value => {
      if (current) setStatus({ scope, value })
    })
    return () => {
      current = false
    }
  }, [active, enabled, config, refresh, read, scope])

  return enabled && status?.scope === scope ? status.value : null
}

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
  const scope = JSON.stringify([enabled, config?.prowlarr_url, config?.prowlarr_key_configured, trackers])
  const [coverage, setCoverage] = useState<{ scope: string; value: Config['prowlarr_coverage'] } | null>(null)

  useEffect(() => {
    if (!enabled) return
    let current = true
    api
      .getProwlarrCoverage(trackers)
      .then(value => {
        if (current) setCoverage({ scope, value })
      })
      .catch(() => {
        if (current) setCoverage({ scope, value: { trackers: [], usenet: false } })
      })
    return () => {
      current = false
    }
  }, [scope])

  return useMemo(
    () => (config && enabled && coverage?.scope === scope ? { ...config, prowlarr_coverage: coverage.value } : config),
    [config, enabled, coverage, scope],
  )
}
