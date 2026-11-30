import type { ReleaseCandidate, SeaDexEntry } from '../../server/types.js'

/**
 * A SeaDex entry built by hand, as the catalog reading would give it: the one place in the tests that knows an entry's
 * shape. `releases` is the entry's releases, filed under season 0, or the releases filed under each season the catalog
 * files them under (while it still does). The entry's release list is every release it is given.
 */
export function seadexEntry(
  releases: ReleaseCandidate[] | Record<number, ReleaseCandidate[]>,
  fields: { url?: string; notes?: string } = {},
): SeaDexEntry {
  const filed = Array.isArray(releases) ? { 0: releases } : releases
  return {
    url: fields.url ?? 'https://seadex.moe/x/',
    notes: fields.notes ?? '-',
    releases: Object.values(filed).flat(),
    seasons: Object.fromEntries(Object.entries(filed).map(([season, candidates]) => [season, { candidates }])),
  }
}
