import { api } from './http.js'
import { rememberedSonarrApiRoot } from './sonarr-api-roots.js'

// Sonarr and Radarr are configured by base URL; users often paste one that already ends in /api/v3.

export function arrBaseUrl(value: unknown): string {
  return String(value || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api\/v\d+$/i, '')
    .replace(/\/+$/, '')
}

export function arrApiUrl(value: unknown): string {
  const base = arrBaseUrl(value)
  return base ? `${base}/api/v3` : ''
}

/** The API root of a Sonarr, in the version it advertises; asked of Sonarr at most once every ten minutes. */
export function sonarrApiUrl(value: unknown, key: string): Promise<string> {
  const base = arrBaseUrl(value)
  return rememberedSonarrApiRoot(base, async () => {
    const info = (await api(`${base}/api`, key, {}, true)) as { current?: unknown } | null
    const current = info?.current
    if (current !== 'v3' && current !== 'v5') throw new Error(`Unsupported Sonarr API version: ${String(current)}`)
    return `${base}/api/${current}`
  })
}
