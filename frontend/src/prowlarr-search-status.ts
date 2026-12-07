import { getProwlarrSearchStatus } from './api.js'
import type { ProwlarrSearchStatus } from '../../shared/contracts.js'
import type { Config } from './types.js'
import { prowlarrConfigured } from './send-routes.js'

/**
 * Reads Prowlarr's search status for the settings, at most once per configuration and refresh key: the same pair
 * answers with the read already made, so switching settings tabs asks nothing. A new `refresh` (a scan or a
 * background search finished) or a new configuration object (the one a save answers with) reads again. Nothing is
 * asked while Prowlarr is off, and a failed or malformed read reports no status.
 */
export function searchStatusReader(): (config: Config | null, refresh: string) => Promise<ProwlarrSearchStatus | null> {
  let last: { config: Config; refresh: string; answer: Promise<ProwlarrSearchStatus | null> } | null = null
  return (config, refresh) => {
    if (!config || !prowlarrConfigured(config)) return Promise.resolve(null)
    if (last?.config === config && last.refresh === refresh) return last.answer
    const answer = getProwlarrSearchStatus().then(
      value => (typeof value?.pending_sources === 'number' ? value : null),
      () => null,
    )
    last = { config, refresh, answer }
    return answer
  }
}
