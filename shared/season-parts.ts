/**
 * The season-parts reader: the one reading of what a season result says about each of its parts (see "Part" and
 * "Part outcome" in `GLOSSARY.md`). Server and browser ask it for a part's name, outcome, link, notes, size, whether
 * it is settled or ignored, which groups hold it, and its releases, instead of reading the season's part records
 * themselves. It also owns the one comparison of release group names.
 */
import type { IgnoreKind, PartOutcome, PartRecord, ResultItem } from './contracts.js'
import { seasonTag } from './ids.js'
import { ignoreKindOf } from './ignore-kinds.js'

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
  /** The library holds releases that together settle the part. */
  settled: boolean
  /** The user ignored the part for bulk download, notifications and upgrade tags. */
  ignored: boolean
  /** Which kind of ignore the part's own rule is; absent when it has none (`seasonIgnoreKind` gives its season's). */
  ignoreKind?: IgnoreKind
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
  /** The part's episodes none of its listed releases covers. */
  uncoveredEpisodes: number[]
  /** Whether the library's files of the part are named after this group, as `holders` says. */
  holds(group: string): boolean
  /** The part's releases, each with its position in the season's list. */
  releases: { index: number; release: R }[]
}

/** The unnamed part's name: the season tag, or `Movie` for a title without seasons. */
export const unnamedPartName = (season: Pick<SeasonPartsSource, 'season'>): string =>
  season.season ? seasonTag(season.season) : 'Movie'

type IndexedRelease<R> = { index: number; release: R }

function partView<R extends PartRelease>(
  season: SeasonPartsSource<R>,
  record: PartRecord,
  releases: IndexedRelease<R>[],
): SeasonPart<R> {
  const key = record.label
  // Only a named part of a season whose files name groups per episode knows its own groups.
  const perPart = Boolean(key && season.precise_part_ownership)
  const holders = (perPart ? record.holders : season.have) || []
  const size = record.local_size
  return {
    key,
    name: key || unnamedPartName(season),
    outcome: record.outcome,
    url: record.url,
    settled: record.settled,
    ignored: record.ignored,
    ...(record.ignored ? { ignoreKind: ignoreKindOf(record.ignore_kind) } : {}),
    localSize: typeof size === 'number' && Number.isFinite(size) ? size : undefined,
    notes: record.notes,
    holders,
    partialHolders: (perPart ? record.partial_holders : season.have) || [],
    uncoveredEpisodes: record.uncovered_episodes || [],
    holds: group => holders.some(held => sameGroup(held, group)),
    releases,
  }
}

/** The season's releases by the key of their part, each with its position in the season's list, read in one pass. */
function releasesByPart<R extends PartRelease>(releases: readonly R[]): Map<string, IndexedRelease<R>[]> {
  const byPart = new Map<string, IndexedRelease<R>[]>()
  releases.forEach((release, index) => {
    const key = release.part || ''
    const bucket = byPart.get(key)
    if (bucket) bucket.push({ index, release })
    else byPart.set(key, [{ index, release }])
  })
  return byPart
}

/** Reads the season's parts. Every season field it reads, here or in `partView`, is listed in `partsSource`. */
function readParts<R extends PartRelease>(season: SeasonPartsSource<R>): SeasonPart<R>[] {
  if (isUnmatched(season)) return []
  const byPart = releasesByPart(season.releases)
  return (season.parts || []).map(record => partView(season, record, byPart.get(record.label) || []))
}

/**
 * What a season's parts were read from. A season result is never changed once made, so its parts are read once;
 * should a field the parts are read from be replaced, they are read again.
 */
interface ReadParts {
  parts: readonly SeasonPart[]
  from: readonly unknown[]
}

/** The fields `readParts` reads; a field missing here would leave a replaced value's parts unread. */
const partsSource = (season: SeasonPartsSource): readonly unknown[] => [
  season.parts,
  season.releases,
  season.have,
  season.precise_part_ownership,
  season.match_status,
  season.anilist_id,
  season.status,
  season.season,
]

const readCache = new WeakMap<object, ReadParts>()

/**
 * The season's parts in layout order; none when the season's match needs review. Every caller shares the same
 * list, so it is frozen.
 */
export function seasonParts<R extends PartRelease>(season: SeasonPartsSource<R>): readonly SeasonPart<R>[] {
  const from = partsSource(season)
  const cached = readCache.get(season)
  if (cached?.from.every((value, index) => value === from[index])) return cached.parts as readonly SeasonPart<R>[]
  const parts = Object.freeze(readParts(season))
  readCache.set(season, { parts, from })
  return parts
}

/**
 * Which kind of ignore the user's rule on the whole season is; undefined when the season is not ignored. Whether a
 * season or part is ignored is asked of `seasonIgnored` and `partIgnored` in `shared/download-plan.ts`.
 */
export const seasonIgnoreKind = (
  season: Partial<Pick<ResultItem, 'excluded' | 'ignore_kind'>>,
): IgnoreKind | undefined => (season.excluded === true ? ignoreKindOf(season.ignore_kind) : undefined)

/** One part of the season by its key (`''` for the unnamed part), or undefined when the season has no such part. */
export function seasonPart<R extends PartRelease>(
  season: SeasonPartsSource<R>,
  key: string | undefined,
): SeasonPart<R> | undefined {
  return seasonParts(season).find(part => part.key === (key || ''))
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

/** What a season's parts say of why SeaDex offers the season nothing, read in one pass over its parts. */
export interface SeasonUnavailable {
  /** The release preferences rule out every release SeaDex lists for some part the library does not settle. */
  preferencesBlockAPart: boolean
  /**
   * SeaDex lists the season's unavailable parts only on private trackers, which public-tracker mode leaves out: some
   * part is unavailable, and every unavailable one is private only.
   */
  privateOnly: boolean
  /** The unnamed part's outcome; undefined when the season has no unnamed part, or its match needs review. */
  unnamedOutcome?: PartOutcome
}

/** What the season's parts say of why SeaDex offers the season nothing. */
export const seasonUnavailable = (season: SeasonPartsSource): SeasonUnavailable => partsUnavailable(seasonParts(season))

/** What these parts of a season say of why SeaDex offers them nothing, read as a season's parts are. */
export function partsUnavailable(parts: readonly SeasonPart[]): SeasonUnavailable {
  let preferencesBlock = false
  let unavailable = 0
  let privateParts = 0
  let unnamedOutcome: PartOutcome | undefined
  for (const part of parts) {
    if (!part.key && unnamedOutcome === undefined) unnamedOutcome = part.outcome
    if (part.outcome === 'listed') continue
    unavailable++
    if (part.outcome === 'private_only') privateParts++
    if (part.outcome === 'outside_preferences') preferencesBlock = true
  }
  return {
    preferencesBlockAPart: preferencesBlock,
    privateOnly: unavailable > 0 && privateParts === unavailable,
    unnamedOutcome,
  }
}

/** Whether the release preferences rule out every release SeaDex lists for some part the library does not settle. */
export const preferencesBlockAPart = (season: SeasonPartsSource): boolean =>
  seasonUnavailable(season).preferencesBlockAPart

/**
 * Whether SeaDex lists the season's unavailable parts only on private trackers, which public-tracker mode leaves out:
 * some part is unavailable, and every unavailable one is private only.
 */
export const privateOnly = (season: SeasonPartsSource): boolean => seasonUnavailable(season).privateOnly
