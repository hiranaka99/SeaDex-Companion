// The API root each Sonarr address advertises, remembered so scans, status-tag syncs, import checks and connection
// tests do not ask Sonarr for it every time. Kept apart from `arr-urls.ts` so the HTTP client can forget a root
// without importing what imports it.

const REMEMBERED_FOR_MS = 10 * 60_000

const roots = new Map<string, { root: Promise<string>; expires: number }>()

/**
 * The API root of the Sonarr at `base`, from `probe` at most once every ten minutes. Callers that ask while the
 * probe runs share it, and a failed probe, such as one that finds an unsupported version, is not remembered.
 */
export function rememberedSonarrApiRoot(base: string, probe: () => Promise<string>): Promise<string> {
  const now = Date.now()
  const remembered = roots.get(base)
  if (remembered && remembered.expires > now) return remembered.root
  const entry = { root: probe(), expires: now + REMEMBERED_FOR_MS }
  roots.set(base, entry)
  entry.root.catch(() => {
    if (roots.get(base) === entry) roots.delete(base)
  })
  return entry.root
}

/** Forgets every remembered root, as a configuration save does: an address or its API key may have changed. */
export function forgetSonarrApiRoots(): void {
  roots.clear()
}

/**
 * Forgets the root of the Sonarr a request to `url` went to, once that request answered HTTP 404: the version it
 * advertised may have been retired by an upgrade.
 */
export function forgetSonarrApiRootOf(url: string): void {
  for (const base of roots.keys()) if (url.startsWith(`${base}/`)) roots.delete(base)
}
