import type { ReleaseCandidate, SeaDexEntry } from '../../server/types.js'

export function seadexEntry(releases: ReleaseCandidate[], fields: { url?: string; notes?: string } = {}): SeaDexEntry {
  return {
    url: fields.url ?? 'https://seadex.moe/x/',
    notes: fields.notes ?? '-',
    releases: [...releases],
  }
}
