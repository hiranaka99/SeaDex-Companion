/**
 * The season-parts reader: the one reading of what a season result says about each of its parts (see "Part" and
 * "Part outcome" in `GLOSSARY.md`). Server and browser ask it for a part's name, outcome, link, notes, size, whether
 * it is settled or ignored, which groups hold it, and its releases, instead of reading the per-part fields
 * themselves. It also owns the one comparison of release group names.
 *
 * It reads the per-part fields as results are saved and sent today, keyed by the part's label: the unnamed part of
 * a season is `''`, except among the SeaDex links (`seadex.moe`) and the unavailable parts (its season tag, such as
 * `S02`, or `Movie`), which it maps back to `''`.
 */
import type { PartOutcome, ResultItem } from './contracts.js'
import { seasonTag } from './ids.js'
import { PREFERENCE_BLOCKED_REASON, PRIVATE_ONLY_REASON } from './settings.js'

/** A release group name as groups are compared: ignoring case and surrounding space. */
export const groupKey = (group: string): string => group.trim().toLowerCase()

/** Whether two release group names name the same group. */
export const sameGroup = (left: string, right: string): boolean => groupKey(left) === groupKey(right)

/**
 * Whether the AniList match behind this season needs review, so nothing is said about its parts: the scan marked it
 * unmatched, or a result saved before match status has no AniList entry and nothing listed.
 */
export const isUnmatched = (season: Pick<SeasonPartsSource, 'match_status' | 'anilist_id' | 'status'>): boolean =>
  season.match_status === 'unmatched' || (!season.anilist_id && season.status === 'missing')

/** A release as the reader needs it: tagged with its part, absent for the unnamed part. */
export interface PartRelease {
  part?: string
}

/**
 * A season result as the reader needs it. Every field but the releases is optional, so the download-plan policy's
 * structural seasons can be read too.
 */
export interface SeasonPartsSource<R extends PartRelease = PartRelease> extends Partial<
  Pick<
    ResultItem,
    | 'season'
    | 'match_status'
    | 'anilist_id'
    | 'have'
    | 'have_by_part'
    | 'owned_by_part'
    | 'precise_part_ownership'
    | 'settled_parts'
    | 'excluded_parts'
    | 'local_size'
    | 'local_size_by_part'
    | 'urls'
    | 'unavailable_parts'
    | 'notes_by_part'
  >
> {
  status?: string
  releases: readonly R[]
}

/** One part of a season, as every reader sees it. */
export interface SeasonPart<R extends PartRelease = PartRelease> {
  /** The part's key: its label, `''` for the unnamed part. Never shown. */
  key: string
  /** How the part is shown: its label, or the season tag (`S02`) or `Movie` for the unnamed part. */
  name: string
  outcome: PartOutcome
  /** The part's SeaDex page; absent when SeaDex has no entry for it. */
  url?: string
  /** The library holds a release that settles the part. */
  settled: boolean
  /** The user ignored the part for bulk download, notifications and upgrade tags. */
  ignored: boolean
  /** The size of the part's files in the library; undefined when it is not known. */
  localSize?: number
  /** SeaDex's notes for the part; absent when SeaDex gives none. */
  notes?: string
  /**
   * The groups that hold the part: those holding every episode of it where the library names groups per episode,
   * otherwise the season's groups.
   */
  holders: string[]
  /**
   * The groups found in any of the part's files, though they need not hold all of it: per part where the library
   * names groups per episode, otherwise the season's groups.
   */
  partialHolders: string[]
  /** Whether the library's files of the part are named after this group, as `holders` says. */
  holds(group: string): boolean
  /** The part's releases, each with its position in the season's list. */
  releases: { index: number; release: R }[]
}

const OUTCOMES: Record<string, PartOutcome> = {
  'Not listed on SeaDex': 'not_listed',
  'No releases available on SeaDex': 'no_releases',
  'No release candidates available': 'none_in_scope',
  [PRIVATE_ONLY_REASON]: 'private_only',
  [PREFERENCE_BLOCKED_REASON]: 'outside_preferences',
}

/** The unnamed part's name: the season tag, or `Movie` for a title without seasons. */
const unnamedName = (season: SeasonPartsSource) => (season.season ? seasonTag(season.season) : 'Movie')

/** The key of a part label as today's fields spell it. */
const keyOf = (season: SeasonPartsSource, label: string) =>
  label === 'seadex.moe' || label === 'Movie' || label === unnamedName(season) ? '' : label

/** The part keys today's fields name, in layout order. A matched season always has at least the unnamed part. */
function partKeys(season: SeasonPartsSource): string[] {
  const keys = new Set<string>([
    ...Object.keys(season.local_size_by_part || {}),
    ...Object.keys(season.have_by_part || {}),
    ...Object.keys(season.owned_by_part || {}),
    ...Object.keys(season.notes_by_part || {}),
    ...(season.settled_parts || []),
    ...(season.excluded_parts || []),
    ...season.releases.map(release => release.part || ''),
    ...(season.urls || []).map(link => keyOf(season, link.label)),
    ...(season.unavailable_parts || []).map(unavailable => keyOf(season, unavailable.label)),
  ])
  if (!keys.size) keys.add('')
  return [...keys].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
}

function partView<R extends PartRelease>(season: SeasonPartsSource<R>, key: string): SeasonPart<R> {
  const reason = season.unavailable_parts?.find(unavailable => keyOf(season, unavailable.label) === key)?.reason
  const notes = season.notes_by_part?.[key]
  const holders = (key && season.precise_part_ownership ? season.owned_by_part?.[key] : season.have) || []
  const releases: { index: number; release: R }[] = []
  season.releases.forEach((release, index) => {
    if ((release.part || '') === key) releases.push({ index, release })
  })
  return {
    key,
    name: key || unnamedName(season),
    outcome: reason === undefined ? 'listed' : (OUTCOMES[reason] ?? 'no_releases'),
    url: season.urls?.find(link => keyOf(season, link.label) === key)?.url,
    settled: Boolean(season.settled_parts?.includes(key)),
    ignored: Boolean(season.excluded_parts?.includes(key)),
    localSize: partLocalSize(season, key),
    notes: notes && notes !== '-' ? notes : undefined,
    holders,
    partialHolders: (key && season.precise_part_ownership ? season.have_by_part?.[key] : season.have) || [],
    holds: group => holders.some(held => sameGroup(held, group)),
    releases,
  }
}

/** The unnamed part is the whole season, so it is sized as the season; a part without a recorded size is unknown. */
function partLocalSize(season: SeasonPartsSource, key: string): number | undefined {
  const size = key ? season.local_size_by_part?.[key] : (season.local_size ?? season.local_size_by_part?.[key])
  return typeof size === 'number' && Number.isFinite(size) ? size : undefined
}

/** The season's parts in layout order; none when the season's match needs review. */
export function seasonParts<R extends PartRelease>(season: SeasonPartsSource<R>): SeasonPart<R>[] {
  if (isUnmatched(season)) return []
  return partKeys(season).map(key => partView(season, key))
}

/** One part of the season by its key (`''` for the unnamed part), or undefined when the season has no such part. */
export function seasonPart<R extends PartRelease>(
  season: SeasonPartsSource<R>,
  key: string | undefined,
): SeasonPart<R> | undefined {
  if (isUnmatched(season) || !partKeys(season).includes(key || '')) return undefined
  return partView(season, key || '')
}

// The season's AniList entries (#163).

/**
 * The AniList entries behind a season: its parts' entries in layout order, or, for an unmatched season, the entries
 * of its manual season match, which the user may still correct. Empty when the result records none.
 */
export function seasonAnilistIds(season: Pick<ResultItem, 'anilist_ids'>): number[] {
  return season.anilist_ids || []
}

/**
 * The season's parts that SeaDex offers nothing for, in the order results have always listed them: in layout order,
 * with the parts outside the release preferences after the others.
 */
export function unavailableParts<R extends PartRelease>(season: SeasonPartsSource<R>): SeasonPart<R>[] {
  const unavailable = seasonParts(season).filter(part => part.outcome !== 'listed')
  return [
    ...unavailable.filter(part => part.outcome !== 'outside_preferences'),
    ...unavailable.filter(part => part.outcome === 'outside_preferences'),
  ]
}

// Season summaries: what follows for the whole season from its parts' outcomes.

/** Whether the release preferences rule out every release SeaDex lists for some part the library does not settle. */
export const preferencesBlockAPart = (season: SeasonPartsSource): boolean =>
  seasonParts(season).some(part => part.outcome === 'outside_preferences')

/**
 * Whether SeaDex lists the season's unavailable parts only on private trackers, which public-tracker mode leaves out:
 * some part is unavailable, and every unavailable one is private only.
 */
export function privateOnly(season: SeasonPartsSource): boolean {
  const unavailable = seasonParts(season).filter(part => part.outcome !== 'listed')
  return unavailable.length > 0 && unavailable.every(part => part.outcome === 'private_only')
}
