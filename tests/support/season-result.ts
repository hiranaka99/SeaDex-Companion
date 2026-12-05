// Season results for tests, built from the parts as the season-parts reader (shared/season-parts.ts) sees them.
// Types only: the browser smoke test can import this module under Node's type stripping.
import type { PartOutcome, ResultItem } from '../../shared/contracts.js'

/** A complete scan result for tests that only care about a few fields. */
export function resultItem(fields: Partial<ResultItem>): ResultItem {
  return {
    key: '',
    group_id: null,
    arr: '',
    title: '',
    season: null,
    status: 'missing',
    have: [],
    local_size: 0,
    best_group: null,
    best_size: 0,
    releases: [],
    url: null,
    notes: null,
    image: null,
    banner: null,
    anilist_id: null,
    arr_url: null,
    ...fields,
  }
}

/** One part of a season as the reader gives it; everything left out reads as the reader's default. */
export interface PartFixture {
  /** The part's label, `''` (the default) for the unnamed part. */
  key?: string
  /** `listed` when left out. */
  outcome?: PartOutcome
  url?: string
  settled?: boolean
  ignored?: boolean
  /** Left out, the size is unknown; the unnamed part is sized as the season. */
  localSize?: number
  notes?: string
  /** Groups holding every episode of the part. */
  holders?: string[]
  /** Groups holding some of its episodes; the holders when left out. */
  partialHolders?: string[]
  /** The part's AniList entry. */
  anilistId?: number
}

/** A season result's own fields, and its parts as fixtures. */
export type SeasonFields = Omit<Partial<ResultItem>, 'parts'> & { parts?: PartFixture[] }

/** How results today give a part's outcome. These go when the season result carries one record per part. */
const REASONS: Record<Exclude<PartOutcome, 'listed'>, string> = {
  not_listed: 'Not listed on SeaDex',
  no_releases: 'No releases available on SeaDex',
  none_in_scope: 'No release candidates available',
  private_only: 'No release on a public tracker',
  outside_preferences: 'No listed release fits your release preferences',
}

/**
 * A season result with these parts, in layout order, written as results carry parts today. The other fields are the
 * season's own; the releases stay one flat list, each tagged with its part.
 */
export function seasonResult({ parts, ...fields }: SeasonFields): ResultItem {
  const result = resultItem({ anilist_id: 1, status: 'upgrade', ...fields })
  if (!parts) return result
  const unnamed = result.season ? `S${String(result.season).padStart(2, '0')}` : 'Movie'
  const keyed = parts.map(part => ({ ...part, key: part.key ?? '' }))
  const byKey = <T>(pick: (part: (typeof keyed)[number]) => T | undefined): Record<string, T> =>
    Object.fromEntries(keyed.flatMap(part => (pick(part) === undefined ? [] : [[part.key, pick(part)!]])))
  const unavailable = keyed.filter(part => part.outcome && part.outcome !== 'listed')
  // Results list the parts outside the preferences after the other unavailable parts.
  const ordered = [
    ...unavailable.filter(part => part.outcome !== 'outside_preferences'),
    ...unavailable.filter(part => part.outcome === 'outside_preferences'),
  ]
  const sized = byKey(part => part.localSize)
  const notes = byKey(part => part.notes)
  const ignored = keyed.filter(part => part.ignored).map(part => part.key)
  return {
    ...result,
    have: fields.have ?? [...new Set(keyed.flatMap(part => part.partialHolders ?? part.holders ?? []))],
    owned_by_part: byKey(part => part.holders),
    have_by_part: byKey(part => part.partialHolders ?? part.holders),
    settled_parts: keyed.filter(part => part.settled).map(part => part.key),
    ...(Object.keys(sized).length ? { local_size_by_part: sized } : {}),
    ...(Object.keys(notes).length ? { notes_by_part: notes } : {}),
    ...(ignored.length ? { excluded_parts: ignored } : {}),
    ...(keyed.some(part => part.url)
      ? {
          urls: keyed.flatMap(part => (part.url ? [{ label: part.key || 'seadex.moe', url: part.url }] : [])),
        }
      : {}),
    ...(keyed.some(part => part.anilistId) ? { anilist_ids: keyed.flatMap(part => part.anilistId ?? []) } : {}),
    ...(ordered.length
      ? {
          unavailable_parts: ordered.map(part => ({
            label: part.key || unnamed,
            reason: REASONS[part.outcome as Exclude<PartOutcome, 'listed'>],
          })),
        }
      : {}),
    ...(unavailable.some(part => part.outcome === 'outside_preferences') ? { preference_blocked: true } : {}),
    ...(ordered.length && ordered.every(part => part.outcome === 'private_only') ? { private_only: true } : {}),
    ...fields,
  }
}
