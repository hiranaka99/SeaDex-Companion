import { useEffect, useMemo, useState } from 'react'
import * as api from './api'
import type { ProwlarrSearchStatus } from '../../shared/contracts'
import type { Config, ResultItem } from './types'
import { prowlarrConfigured } from './send-routes'
import { searchStatusReader } from './prowlarr-search-status'

/**
 * What a background search of the current library would cost and what the latest one found, for the Prowlarr
 * settings. Read when the settings show it, and again only when `refresh` or the configuration changes: showing
 * the settings again reuses the last read. Nothing is reported while Prowlarr is off or does not answer.
 */
export function useProwlarrSearchStatus(
  config: Config | null,
  active: boolean,
  refresh = '',
): ProwlarrSearchStatus | null {
  const [read] = useState(searchStatusReader)
  const enabled = prowlarrConfigured(config)
  // A status read for another Prowlarr connection is not shown; one read before a save keeps showing until the next.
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

/**
 * The configuration with what Prowlarr's indexers cover, for the trackers the results list private releases on.
 * Until Prowlarr answers (or when it cannot be reached) nothing is covered, so no download is offered that
 * would only fail. Nothing is asked while `resultsLoaded` is false, so the first read already names the trackers.
 */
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
