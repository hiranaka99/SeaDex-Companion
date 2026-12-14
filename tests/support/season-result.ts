// Season results for tests, built from the parts as the season-parts reader (shared/season-parts.ts) sees them.
// Types only: the browser smoke test can import this module under Node's type stripping.
import type { IgnoreKind, PartOutcome, PartRecord, ResultItem } from '../../shared/contracts.js'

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
  /** The kind of ignore covering the part; read only with `ignored`. */
  ignoreKind?: IgnoreKind
  /** Left out, the size is unknown; the unnamed part is sized as the season. */
  localSize?: number
  notes?: string
  /** Groups holding every episode of the part. */
  holders?: string[]
  /** Groups holding some of its episodes; the holders when left out. */
  partialHolders?: string[]
  /** Episodes no release covers. */
  uncoveredEpisodes?: number[]
  /** The part's AniList entry. */
  anilistId?: number
}

/** A season result's own fields, and its parts as fixtures. */
export type SeasonFields = Omit<Partial<ResultItem>, 'parts'> & { parts?: PartFixture[] }

/** The record a season result carries of this part. The unnamed part is sized as the season, when its size is given. */
export function partRecord(part: PartFixture = {}, seasonSize?: number): PartRecord {
  const size = part.localSize ?? (part.key ? undefined : seasonSize)
  return {
    label: part.key ?? '',
    anilist_id: part.anilistId ?? null,
    ...(part.url ? { url: part.url } : {}),
    outcome: part.outcome ?? 'listed',
    settled: part.settled ?? false,
    holders: part.holders ?? [],
    partial_holders: part.partialHolders ?? part.holders ?? [],
    ...(part.uncoveredEpisodes ? { uncovered_episodes: part.uncoveredEpisodes } : {}),
    ...(size === undefined ? {} : { local_size: size }),
    ...(part.notes ? { notes: part.notes } : {}),
    ignored: part.ignored ?? false,
    ...(part.ignored && part.ignoreKind ? { ignore_kind: part.ignoreKind } : {}),
  }
}

/**
 * A season result with these parts, in layout order. Left out, the season has a part for each part its releases are
 * tagged with, or the unnamed part when none is. The other fields are the season's own; the releases stay one flat
 * list, each tagged with its part.
 */
export function seasonResult({ parts, ...fields }: SeasonFields): ResultItem {
  const result = resultItem({ anilist_id: 1, status: 'upgrade', ...fields })
  const tagged = [...new Set(result.releases.map(release => release.part || ''))].sort((left, right) =>
    left.localeCompare(right, undefined, { numeric: true }),
  )
  const fixtures: PartFixture[] = parts ?? (tagged.length ? tagged.map(key => ({ key })) : [{}])
  const records = fixtures.map(part => partRecord(part, result.local_size))
  return {
    ...result,
    have: fields.have ?? [...new Set(records.flatMap(part => part.partial_holders))],
    parts: records,
  }
}
