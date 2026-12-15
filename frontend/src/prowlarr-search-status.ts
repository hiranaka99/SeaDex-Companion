import { getProwlarrSearchStatus } from './api.js'
import type { ProwlarrSearchStatus } from '../../shared/contracts.js'
import type { Config } from './types.js'
import { prowlarrConfigured } from './send-routes.js'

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
