/**
 * The season-parts reader: the one reading of what a season result says about each of its parts (see "Part" and
 * "Part outcome" in `GLOSSARY.md`). Server and browser ask it for a part's name, outcome, link, notes, size, whether
 * it is settled or ignored, which groups hold it, and its releases, instead of reading the season's part records
 * themselves. It also owns the one comparison of release group names.
 */
import type { PartOutcome, PartRecord, ResultItem } from './contracts.js'
import { seasonTag } from './ids.js'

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
  Pick<ResultItem, 'season' | 'match_status' | 'anilist_id' | 'have' | 'precise_part_ownership' | 'parts'>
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

/** The unnamed part's name: the season tag, or `Movie` for a title without seasons. */
export const unnamedPartName = (season: Pick<SeasonPartsSource, 'season'>): string =>
  season.season ? seasonTag(season.season) : 'Movie'

function partView<R extends PartRelease>(season: SeasonPartsSource<R>, record: PartRecord): SeasonPart<R> {
  const key = record.label
  // Only a named part of a season whose files name groups per episode knows its own groups.
  const perPart = Boolean(key && season.precise_part_ownership)
  const holders = (perPart ? record.holders : season.have) || []
  const releases: { index: number; release: R }[] = []
  season.releases.forEach((release, index) => {
    if ((release.part || '') === key) releases.push({ index, release })
  })
  const size = record.local_size
  return {
    key,
    name: key || unnamedPartName(season),
    outcome: record.outcome,
    url: record.url,
    settled: record.settled,
    ignored: record.ignored,
    localSize: typeof size === 'number' && Number.isFinite(size) ? size : undefined,
    notes: record.notes,
    holders,
    partialHolders: (perPart ? record.partial_holders : season.have) || [],
    holds: group => holders.some(held => sameGroup(held, group)),
    releases,
  }
}

/** The season's parts in layout order; none when the season's match needs review. */
export function seasonParts<R extends PartRelease>(season: SeasonPartsSource<R>): SeasonPart<R>[] {
  if (isUnmatched(season)) return []
  return (season.parts || []).map(record => partView(season, record))
}

/** One part of the season by its key (`''` for the unnamed part), or undefined when the season has no such part. */
export function seasonPart<R extends PartRelease>(
  season: SeasonPartsSource<R>,
  key: string | undefined,
): SeasonPart<R> | undefined {
  if (isUnmatched(season)) return undefined
  const record = season.parts?.find(part => part.label === (key || ''))
  return record && partView(season, record)
}

// The season's AniList entries (#163).

/**
 * The AniList entries behind a season: its parts' entries in layout order, or, for an unmatched season, the entries
 * of its manual season match, which the user may still correct. Empty when the result records none.
 */
export function seasonAnilistIds(
  season: Pick<SeasonPartsSource, 'parts' | 'match_status' | 'anilist_id' | 'status'> &
    Partial<Pick<ResultItem, 'season_mapping_ids'>>,
): number[] {
  if (isUnmatched(season)) return season.season_mapping_ids || []
  return (season.parts || []).flatMap(part => (part.anilist_id === null ? [] : [part.anilist_id]))
}

/** A part SeaDex offers nothing for. */
export type UnavailablePart<R extends PartRelease = PartRelease> = SeasonPart<R> & {
  outcome: Exclude<PartOutcome, 'listed'>
}

/** The season's parts that SeaDex offers nothing for, in layout order. */
const offeringNothing = <R extends PartRelease>(season: SeasonPartsSource<R>): UnavailablePart<R>[] =>
  seasonParts(season).filter((part): part is UnavailablePart<R> => part.outcome !== 'listed')

/**
 * The season's parts that SeaDex offers nothing for, in the order results have always listed them: in layout order,
 * with the parts outside the release preferences after the others.
 */
export function unavailableParts<R extends PartRelease>(season: SeasonPartsSource<R>): UnavailablePart<R>[] {
  const unavailable = offeringNothing(season)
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
  const unavailable = offeringNothing(season)
  return unavailable.length > 0 && unavailable.every(part => part.outcome === 'private_only')
}
