import { api, ApiStatusError, scanRequests, untilCancelled } from './http.js'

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

const REMEMBERED_FOR_MS = 10 * 60_000

const roots = new Map<string, { root: Promise<string>; expires: number }>()

export function sonarrApiUrl(value: unknown, key: string): Promise<string> {
  const base = arrBaseUrl(value)
  const now = Date.now()
  let remembered = roots.get(base)
  if (!remembered || remembered.expires <= now) {
    const entry = { root: scanRequests.exit(() => advertisedRoot(base, key)), expires: now + REMEMBERED_FOR_MS }
    roots.set(base, entry)
    entry.root.catch(() => {
      if (roots.get(base) === entry) roots.delete(base)
    })
    remembered = entry
  }
  return untilCancelled(remembered.root)
}

async function advertisedRoot(base: string, key: string): Promise<string> {
  const info = (await api(`${base}/api`, key, {}, true)) as { current?: unknown } | null
  const current = info?.current
  if (current !== 'v3' && current !== 'v5') throw new Error(`Unsupported Sonarr API version: ${String(current)}`)
  return `${base}/api/${current}`
}

export async function withSonarrApi<T>(value: unknown, key: string, read: (root: string) => Promise<T>): Promise<T> {
  const root = await sonarrApiUrl(value, key)
  try {
    return await read(root)
  } catch (error) {
    if (error instanceof ApiStatusError && error.notFound) roots.delete(arrBaseUrl(value))
    throw error
  }
}

export function forgetSonarrApiRoots(): void {
  roots.clear()
}
