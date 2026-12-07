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

// The API root each Sonarr address advertises, remembered so scans, status-tag syncs, import checks and connection
// tests do not ask Sonarr for it every time.

const REMEMBERED_FOR_MS = 10 * 60_000

const roots = new Map<string, { root: Promise<string>; expires: number }>()

/**
 * The API root of a Sonarr, in the version it advertises; asked of Sonarr at most once every ten minutes. Callers
 * that ask while it is asked share the answer, and a failed lookup, such as one that finds an unsupported version,
 * is not remembered. The shared lookup runs apart from any one scan, under the request timeout alone: a caller
 * whose scan is cancelled stops waiting for it, and the others still get its answer.
 */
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

/**
 * Runs `read` against the API root of a Sonarr. A read that fails with HTTP 404 may mean an upgrade retired the
 * version Sonarr advertised, so the next caller asks for it again. A read of one item that finds it missing
 * (`apiResource`) answers null instead and leaves the root remembered.
 */
export async function withSonarrApi<T>(value: unknown, key: string, read: (root: string) => Promise<T>): Promise<T> {
  const root = await sonarrApiUrl(value, key)
  try {
    return await read(root)
  } catch (error) {
    if (error instanceof ApiStatusError && error.notFound) roots.delete(arrBaseUrl(value))
    throw error
  }
}

/** Forgets every remembered root, as a configuration save does: an address or its API key may have changed. */
export function forgetSonarrApiRoots(): void {
  roots.clear()
}
