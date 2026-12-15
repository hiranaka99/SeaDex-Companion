import type { PartOutcome, ResultItem } from './contracts.js'
import { partIgnored, seasonIgnored, type RecommendationRelease } from './download-plan.js'
import { releaseOwned } from './release-ownership.js'
import {
  isUnmatched,
  partsUnavailable,
  seasonParts,
  seasonUnavailable,
  type SeasonPart,
  type SeasonPartsSource,
  type SeasonUnavailable,
} from './season-parts.js'

export type StatusKind = 'best' | 'upgrade' | 'partial' | 'missing' | 'review' | 'ignored'

export type PreciseKind = StatusKind | 'incomplete'

export interface Reading<K extends string = StatusKind> {
  kind: K
  label: string
}

export interface SeasonStatus extends Reading {
  precise: Reading<PreciseKind>
  upgradeAvailable: boolean
  upgradeIgnored: boolean
  history: StatusKind
  unavailable?: UnavailableOutcome
}

export type UnavailableOutcome = Exclude<PartOutcome, 'listed'>

export interface PartStatus extends Reading<PartKind> {
  precise: Reading<PreciseKind>
}

export type PartKind = StatusKind | 'alt'

export type StatusRelease = Pick<RecommendationRelease, 'part' | 'kind' | 'target' | 'ownership'>

export type StatusSource<R extends StatusRelease = StatusRelease> = SeasonPartsSource<R> &
  Partial<Pick<ResultItem, 'upgrade_available' | 'missing_episode_count' | 'excluded'>> & { status?: string }

export const STATUS_LABEL: Record<StatusKind, string> = {
  upgrade: 'Upgrade available',
  best: 'Best owned',
  missing: 'Not on SeaDex',
  partial: 'Partially on SeaDex',
  review: 'Match needs review',
  ignored: 'Ignored',
}

/**
 * A fact about the catalog and the library, whatever the user has ignored; `upgradeWanted` leaves ignored upgrades out.
 */
export const upgradeAvailable = (season: { status?: string; upgrade_available?: boolean }): boolean =>
  season.status === 'upgrade' || (season.status === 'partial' && season.upgrade_available === true)

export const upgradeWanted = (status: Pick<SeasonStatus, 'upgradeAvailable' | 'upgradeIgnored'>): boolean =>
  status.upgradeAvailable && !status.upgradeIgnored

function seasonKind(season: StatusSource): StatusKind {
  if (isUnmatched(season)) return 'review'
  const { status } = season
  return status === 'upgrade' || status === 'best' || status === 'partial' ? status : 'missing'
}

interface ShortReading {
  short: Reading
  unavailable?: UnavailableOutcome
}

function shortReading(season: StatusSource): ShortReading {
  const kind = seasonKind(season)
  if (kind !== 'missing') return { short: { kind, label: STATUS_LABEL[kind] } }
  return unavailableReading(seasonUnavailable(season), season.status)
}

function unavailableReading(parts: SeasonUnavailable, status: string | undefined): ShortReading {
  const unavailable = unavailableOutcome(parts, status)
  return { short: { kind: 'missing', label: UNAVAILABLE[unavailable] }, unavailable }
}

const statusParts = (season: StatusSource) => seasonParts(season).filter(part => part.key || part.releases.length > 0)

const UNAVAILABLE: Record<UnavailableOutcome, string> = {
  not_listed: STATUS_LABEL.missing,
  no_releases: STATUS_LABEL.missing,
  none_in_scope: STATUS_LABEL.missing,
  private_only: 'No public release',
  outside_preferences: 'Outside your preferences',
}

function preciseReading(season: StatusSource, short: Reading, part?: SeasonPart<StatusRelease>): Reading<PreciseKind> {
  if (short.kind === 'review') return short
  if (part && part.outcome !== 'listed') return { kind: 'missing', label: UNAVAILABLE[part.outcome] }
  if (!part && (short.kind === 'missing' || short.kind === 'partial')) return short
  if (!part && (season.missing_episode_count || 0) > 0) return { kind: 'incomplete', label: 'Episodes missing' }
  const parts = part ? [part] : statusParts(season)
  const ownsBest = parts.length > 0 && parts.every(found => found.settled)
  // Without groups named per episode, the season's groups cannot confirm that any one part is held.
  const confirmedOwnership = part
    ? season.precise_part_ownership
    : season.status === 'best' && (!parts.some(found => found.key) || season.precise_part_ownership)
  if (ownsBest && confirmedOwnership)
    return parts.some(found => found.uncoveredEpisodes.length > 0)
      ? { kind: 'partial', label: STATUS_LABEL.partial }
      : { kind: 'best', label: STATUS_LABEL.best }
  if (part && !part.releases.some(({ release }) => release.kind === 'best' || release.target))
    return { kind: 'partial', label: 'No release details' }
  if (upgradeAvailable(season) && !ownsBest) return { kind: 'upgrade', label: STATUS_LABEL.upgrade }
  return { kind: 'partial', label: 'Ownership unconfirmed' }
}

type OfferedNothing = Extract<UnavailableOutcome, 'not_listed' | 'no_releases' | 'none_in_scope'>

const offersNothing = (outcome: PartOutcome | undefined): outcome is OfferedNothing =>
  outcome === 'not_listed' || outcome === 'no_releases' || outcome === 'none_in_scope'

function unavailableOutcome(parts: SeasonUnavailable, status: string | undefined): UnavailableOutcome {
  if (parts.preferencesBlockAPart) return 'outside_preferences'
  if (parts.privateOnly) return 'private_only'
  if (offersNothing(parts.unnamedOutcome)) return parts.unnamedOutcome
  return status === 'uncovered' ? 'no_releases' : 'not_listed'
}

export const offeredNothing = (status: SeasonStatus): boolean =>
  status.kind === 'missing' && offersNothing(status.unavailable)

const upgradePart = (part: SeasonPart): boolean => part.outcome === 'listed' && !part.settled

const IGNORED: Reading = { kind: 'ignored', label: STATUS_LABEL.ignored }

function readingWithIgnores(season: StatusSource, short: Reading): ShortReading | undefined {
  if (short.kind === 'review' || !upgradeAvailable(season)) return undefined
  const parts = statusParts(season)
  const upgrades = parts.filter(upgradePart)
  if (!upgrades.length) return seasonIgnored(season) ? { short: IGNORED } : undefined
  if (upgrades.some(part => !partIgnored(season, part))) return undefined
  const others = parts.filter(part => !upgradePart(part))
  if (!others.length) return { short: IGNORED }
  const kind = combinedKind(
    others.map(part => ({
      kind: part.outcome !== 'listed' ? 'missing' : part.uncoveredEpisodes.length > 0 ? 'partial' : 'best',
    })),
  )
  return kind === 'missing'
    ? unavailableReading(partsUnavailable(others), season.status)
    : { short: { kind, label: STATUS_LABEL[kind] } }
}

export const seasonStatus = (season: StatusSource): SeasonStatus => readSeason(season, true)

export const seasonStatusWithoutIgnores = (season: StatusSource): SeasonStatus => readSeason(season, false)

function readSeason(season: StatusSource, ignores: boolean): SeasonStatus {
  const { short, unavailable } = shortReading(season)
  const available = upgradeAvailable(season)
  const ignored = ignores ? readingWithIgnores(season, short) : undefined
  const reading = ignored ?? { short, unavailable }
  return {
    ...reading.short,
    precise: preciseReading(season, short),
    upgradeAvailable: available,
    upgradeIgnored: ignored !== undefined,
    history: short.kind !== 'review' && available ? 'upgrade' : short.kind,
    ...(reading.unavailable ? { unavailable: reading.unavailable } : {}),
  }
}

function partReading(season: StatusSource, short: Reading, part: SeasonPart<StatusRelease>): Reading<PartKind> {
  // Ownership against an unconfirmed match proves nothing, so every part keeps the review reading.
  if (short.kind === 'review') return short
  const split = seasonParts(season).filter(found => found.releases.length > 0).length > 1
  if (split && part.settled) return { kind: 'best', label: STATUS_LABEL.best }
  if (!part.settled && part.releases.some(({ release }) => release.kind === 'alt' && releaseOwned(release)))
    return { kind: 'alt', label: 'Alternative owned' }
  return short
}

export function partStatus<R extends StatusRelease>(season: StatusSource<R>, part: SeasonPart<R>): PartStatus {
  const { short } = shortReading(season)
  const ignored = short.kind !== 'review' && upgradeAvailable(season) && upgradePart(part) && partIgnored(season, part)
  return { ...(ignored ? IGNORED : partReading(season, short, part)), precise: preciseReading(season, short, part) }
}

export interface TitleStatus extends Reading {
  upgradeAvailable: boolean
}

function combinedKind(readings: readonly Pick<Reading, 'kind'>[]): StatusKind {
  const kinds = new Set(readings.map(reading => reading.kind))
  if (kinds.size === 1 && kinds.has('ignored')) return 'ignored'
  kinds.delete('ignored')
  if (kinds.has('review')) return 'review'
  const onSeaDex = kinds.has('upgrade') || kinds.has('best')
  if (kinds.has('partial') || (kinds.has('missing') && onSeaDex)) return 'partial'
  if (kinds.has('missing')) return 'missing'
  return kinds.has('upgrade') ? 'upgrade' : 'best'
}

export function titleStatus(seasons: readonly StatusSource[]): TitleStatus {
  const all = seasons.map(seasonStatus)
  const kind = combinedKind(all)
  const counted = all.filter(status => status.kind !== 'ignored')
  const [reason, ...others] = new Set(counted.map(status => status.unavailable))
  return {
    kind,
    label: kind === 'missing' && reason && others.length === 0 ? UNAVAILABLE[reason] : STATUS_LABEL[kind],
    upgradeAvailable: counted.some(upgradeWanted),
  }
}

export const seasonHistoryStatus = (season: StatusSource): StatusKind => seasonStatus(season).history

const SAVED_HISTORY_STATUSES: Record<string, StatusKind> = {
  upgrade: 'upgrade',
  best: 'best',
  partial: 'partial',
  missing: 'missing',
  uncovered: 'missing',
  review: 'review',
}

export const savedHistoryStatus = (saved: string): StatusKind | undefined => SAVED_HISTORY_STATUSES[saved]
