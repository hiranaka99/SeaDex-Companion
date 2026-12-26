/** The one reading of what a season result says about each of its parts; ask it instead of reading the part records. */
import type { IgnoreKind, PartOutcome, PartRecord, ResultItem, SeaDexPartListing } from './contracts.js'
import { seasonTag } from './ids.js'
import { ignoreKindOf } from './ignore-kinds.js'

export const groupKey = (group: string): string => group.trim().toLowerCase()

export const partLabel = (index: number): string => `Cour ${index + 1}`

/**
 * A season's only part has no label, and is "Cour 1" once AniList announces another. What is saved under either label
 * means the same part, as no season has both.
 */
export const lastingPart = (label: string): string => label || partLabel(0)

export const samePart = (left: string, right: string): boolean => lastingPart(left) === lastingPart(right)

export const sameGroup = (left: string, right: string): boolean => groupKey(left) === groupKey(right)

export const isUnmatched = (season: Pick<SeasonPartsSource, 'match_status'>): boolean =>
  season.match_status === 'unmatched'

export interface PartRelease {
  part?: string
}

export interface SeasonPartsSource<R extends PartRelease = PartRelease> extends Partial<
  Pick<ResultItem, 'season' | 'match_status' | 'have' | 'precise_part_ownership' | 'parts'>
> {
  releases: readonly R[]
}

export interface SeasonPart<R extends PartRelease = PartRelease> {
  key: string
  name: string
  anilistId: number | null
  outcome: PartOutcome
  url?: string
  settled: boolean
  ignored: boolean
  ignoreKind?: IgnoreKind
  localSize?: number
  notes?: string
  seadexListing?: SeaDexPartListing
  holders: string[]
  partialHolders: string[]
  uncoveredEpisodes: number[]
  sonarrEpisodes: number[]
  holds(group: string): boolean
  releases: { index: number; release: R }[]
}

export const unnamedPartName = (season: Pick<SeasonPartsSource, 'season'>): string =>
  season.season ? seasonTag(season.season) : 'Movie'

type IndexedRelease<R> = { index: number; release: R }

function partView<R extends PartRelease>(
  season: SeasonPartsSource<R>,
  record: PartRecord,
  releases: IndexedRelease<R>[],
): SeasonPart<R> {
  const key = record.label
  const perPart = Boolean(key && season.precise_part_ownership)
  const holders = (perPart ? record.holders : season.have) || []
  const size = record.local_size
  return {
    key,
    name: key || unnamedPartName(season),
    anilistId: record.anilist_id,
    outcome: record.outcome,
    url: record.url,
    settled: record.settled,
    ignored: record.ignored,
    ...(record.ignored ? { ignoreKind: ignoreKindOf(record.ignore_kind) } : {}),
    localSize: typeof size === 'number' && Number.isFinite(size) ? size : undefined,
    notes: record.notes,
    ...(record.seadex_listing ? { seadexListing: record.seadex_listing } : {}),
    holders,
    partialHolders: (perPart ? record.partial_holders : season.have) || [],
    uncoveredEpisodes: record.uncovered_episodes || [],
    sonarrEpisodes: record.sonarr_episodes || [],
    holds: group => holders.some(held => sameGroup(held, group)),
    releases,
  }
}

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

function readParts<R extends PartRelease>(season: SeasonPartsSource<R>): SeasonPart<R>[] {
  if (isUnmatched(season)) return []
  const byPart = releasesByPart(season.releases)
  return (season.parts || []).map(record => partView(season, record, byPart.get(record.label) || []))
}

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
  season.season,
]

const readCache = new WeakMap<object, ReadParts>()

export function seasonParts<R extends PartRelease>(season: SeasonPartsSource<R>): readonly SeasonPart<R>[] {
  const from = partsSource(season)
  const cached = readCache.get(season)
  if (cached?.from.every((value, index) => value === from[index])) return cached.parts as readonly SeasonPart<R>[]
  const parts = Object.freeze(readParts(season))
  readCache.set(season, { parts, from })
  return parts
}

export const seasonIgnoreKind = (
  season: Partial<Pick<ResultItem, 'excluded' | 'ignore_kind'>>,
): IgnoreKind | undefined => (season.excluded === true ? ignoreKindOf(season.ignore_kind) : undefined)

export const withoutIgnores = <S extends Pick<ResultItem, 'excluded' | 'parts'>>(season: S): S => ({
  ...season,
  excluded: false,
  parts: season.parts?.map(part => ({ ...part, ignored: false })),
})

export function seasonPart<R extends PartRelease>(
  season: SeasonPartsSource<R>,
  key: string | undefined,
): SeasonPart<R> | undefined {
  return seasonParts(season).find(part => part.key === (key || ''))
}

/** The bytes a release would replace: the files of the episodes it names, or those of its part. */
export const localBytes = (
  season: SeasonPartsSource,
  release: PartRelease & { episode_selection?: { local_size?: number } },
): number | undefined =>
  release.episode_selection ? release.episode_selection.local_size : seasonPart(season, release.part)?.localSize

/** The part something was saved for, which a scan may have renamed since. */
export function savedPart<R extends PartRelease>(season: SeasonPartsSource<R>, key: string): SeasonPart<R> | undefined {
  return seasonParts(season).find(part => samePart(part.key, key))
}

/** `previous` with the labels `current` has, where one of the two has a single part: a new label alone is no change. */
export function relabelledParts<S extends SeasonPartsSource>(previous: S, current: SeasonPartsSource): S {
  const [before, after] = [previous, current].map(season => seasonParts(season))
  if (before.length !== 1 && after.length !== 1) return previous
  const renamed = before.find(({ key, anilistId }) =>
    after.some(part => anilistId !== null && part.anilistId === anilistId && part.key !== key),
  )
  if (!renamed) return previous
  const label = after.find(part => part.anilistId === renamed.anilistId)!.key
  const relabelled = <R extends PartRelease>({ part: _part, ...release }: R) =>
    label ? { ...release, part: label } : release
  return {
    ...previous,
    parts: previous.parts!.map(record => (record.label === renamed.key ? { ...record, label } : record)),
    releases: previous.releases.map(release => ((release.part || '') === renamed.key ? relabelled(release) : release)),
  }
}

export function seasonAnilistIds(
  season: Pick<SeasonPartsSource, 'parts' | 'match_status'> & Partial<Pick<ResultItem, 'season_mapping_ids'>>,
): number[] {
  if (isUnmatched(season)) return season.season_mapping_ids || []
  return (season.parts || []).flatMap(part => (part.anilist_id === null ? [] : [part.anilist_id]))
}

export type UnavailablePart<R extends PartRelease = PartRelease> = SeasonPart<R> & {
  outcome: Exclude<PartOutcome, 'listed'>
}

const offeringNothing = <R extends PartRelease>(season: SeasonPartsSource<R>): UnavailablePart<R>[] =>
  seasonParts(season).filter((part): part is UnavailablePart<R> => part.outcome !== 'listed')

export function unavailableParts<R extends PartRelease>(season: SeasonPartsSource<R>): UnavailablePart<R>[] {
  const unavailable = offeringNothing(season)
  return [
    ...unavailable.filter(part => part.outcome !== 'outside_preferences'),
    ...unavailable.filter(part => part.outcome === 'outside_preferences'),
  ]
}

export interface SeasonUnavailable {
  preferencesBlockAPart: boolean
  privateOnly: boolean
  unnamedOutcome?: PartOutcome
}

export const seasonUnavailable = (season: SeasonPartsSource): SeasonUnavailable => partsUnavailable(seasonParts(season))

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

export const preferencesBlockAPart = (season: SeasonPartsSource): boolean =>
  seasonUnavailable(season).preferencesBlockAPart

export const privateOnly = (season: SeasonPartsSource): boolean => seasonUnavailable(season).privateOnly
