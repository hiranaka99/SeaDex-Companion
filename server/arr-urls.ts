import { api } from './http.js'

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

async function advertisedRoot(base: string, key: string): Promise<string> {
  const info = (await api(`${base}/api`, key, {}, true)) as { current?: unknown } | null
  const current = info?.current
  if (current !== 'v3' && current !== 'v5') throw new Error(`Unsupported Sonarr API version: ${String(current)}`)
  return `${base}/api/${current}`
}

export async function withSonarrApi<T>(value: unknown, key: string, read: (root: string) => Promise<T>): Promise<T> {
  return read(await advertisedRoot(arrBaseUrl(value), key))
}
