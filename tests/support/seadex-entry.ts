import type { ReleaseCandidate, SeaDexEntry } from '../../server/types.js'

/**
 * A SeaDex entry built by hand, as the catalog reading would give it: the one place in the tests that knows an entry's
 * shape. `releases` is the entry's release list.
 */
export function seadexEntry(releases: ReleaseCandidate[], fields: { url?: string; notes?: string } = {}): SeaDexEntry {
  return {
    url: fields.url ?? 'https://seadex.moe/x/',
    notes: fields.notes ?? '-',
    releases: [...releases],
  }
}
