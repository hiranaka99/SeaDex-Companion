/**
 * The season-status module: the one reading of how the library describes a season, a part and a title (see "Season
 * status" and "Title status" in `GLOSSARY.md`). It reads a season result's stored `status` and `upgrade_available`,
 * the ignore rules applied to it, and the season-parts reader for the rest; every other reader asks it instead.
 */
import type { PartOutcome, ResultItem } from './contracts.js'
import type { RecommendationRelease } from './download-plan.js'
import { releaseOwned } from './release-ownership.js'
import {
  isUnmatched,
  seasonParts,
  seasonUnavailable,
  type SeasonPart,
  type SeasonPartsSource,
  type UnavailablePart,
} from './season-parts.js'

/** A season's status, coarsely: what the chip, the card and the library filter tell apart. */
export type StatusKind = 'best' | 'upgrade' | 'partial' | 'missing' | 'review' | 'ignored'

/** A precise reading's kind, for its tone: a status kind, or a season with episodes missing from the library. */
export type PreciseKind = StatusKind | 'incomplete'

export interface Reading<K extends string = StatusKind> {
  kind: K
  label: string
}

/** How the library describes one season. */
export interface SeasonStatus extends Reading {
  /** What the release details say, more precisely than the short reading. */
  precise: Reading<PreciseKind>
  /** SeaDex lists a better release for this season than the library holds (see "Upgrade available"). */
  upgradeAvailable: boolean
  /**
   * Every upgrade available in the season is in a season or part the user ignored, so the library leaves it out of its
   * upgrades. `upgradeAvailable` stays true: Release details and scan history still read it.
   */
  upgradeIgnored: boolean
  /**
   * What scan history records for the season: its kind as if nothing were ignored, or `upgrade` when an upgrade is
   * available.
   */
  history: StatusKind
  /**
   * Why a season Not on SeaDex is offered nothing, as its label says: the settings leave out every release SeaDex
   * lists for a part, or SeaDex itself offers nothing, as its unnamed part's outcome; a season saved before parts gave
   * a reason reads as not listed, or as listing no releases where the scan found an entry. Undefined otherwise.
   */
  unavailable?: UnavailableOutcome
}

/** Why SeaDex offers a part, or a season, nothing. */
export type UnavailableOutcome = Exclude<PartOutcome, 'listed'>

/** How the library describes one part of a season. */
export interface PartStatus extends Reading<PartKind> {
  /** What the part's line in the release details says, more precisely than the short reading. */
  precise: Reading<PreciseKind>
}

/** A part's short reading: a season's, or an alternative the library holds that does not settle the part. */
export type PartKind = StatusKind | 'alt'

/** A release as the status reads it. */
export type StatusRelease = Pick<RecommendationRelease, 'part' | 'kind' | 'target' | 'ownership'>

/** A season result as the status reads it. */
export type StatusSource<R extends StatusRelease = StatusRelease> = SeasonPartsSource<R> &
  Partial<Pick<ResultItem, 'upgrade_available' | 'missing_episode_count' | 'excluded'>> & { status?: string }

/** The short label of each kind, where nothing more precise is known. */
export const STATUS_LABEL: Record<StatusKind, string> = {
  upgrade: 'Upgrade available',
  best: 'Best owned',
  missing: 'Not on SeaDex',
  partial: 'Partially on SeaDex',
  review: 'Match needs review',
  ignored: 'Ignored',
}

/**
 * SeaDex lists a better release for this season than the library holds. A fact about the catalog and the
 * library, whatever the user has ignored: the card, the Upgrade filter, history and regressions ask this.
 */
export const upgradeAvailable = (season: { status?: string; upgrade_available?: boolean }): boolean =>
  season.status === 'upgrade' || (season.status === 'partial' && season.upgrade_available === true)

/**
 * The season has an upgrade available that the user has not ignored: what the library's counts and walks of upgrades
 * ask, where `upgradeAvailable` is the fact about SeaDex and the library.
 */
export const upgradeWanted = (status: Pick<SeasonStatus, 'upgradeAvailable' | 'upgradeIgnored'>): boolean =>
  status.upgradeAvailable && !status.upgradeIgnored

/** The season's kind: an unconfirmed match needs review, and a season SeaDex lists no releases for is missing. */
function seasonKind(season: StatusSource): StatusKind {
  if (isUnmatched(season)) return 'review'
  const { status } = season
  // `missing`, and `uncovered`: SeaDex has an entry for the season, but it lists no releases.
  return status === 'upgrade' || status === 'best' || status === 'partial' ? status : 'missing'
}

/** The season's short reading, and for a season Not on SeaDex, why it is offered nothing, as its label says. */
interface ShortReading {
  short: Reading
  unavailable?: UnavailableOutcome
}

/** The season's short reading: a season Not on SeaDex says why it is offered nothing. */
function shortReading(season: StatusSource): ShortReading {
  const kind = seasonKind(season)
  if (kind !== 'missing') return { short: { kind, label: STATUS_LABEL[kind] } }
  const unavailable = unavailableOutcome(season)
  return { short: { kind, label: UNAVAILABLE[unavailable] }, unavailable }
}

/**
 * The parts a season's status is told from: every named part, listed or not, so a gap in coverage cannot hide, and
 * the unnamed part when SeaDex lists releases for it.
 */
const statusParts = (season: StatusSource) => seasonParts(season).filter(part => part.key || part.releases.length > 0)

/** How a part SeaDex offers nothing for reads, by its outcome. */
const UNAVAILABLE: Record<UnavailableOutcome, string> = {
  not_listed: STATUS_LABEL.missing,
  no_releases: STATUS_LABEL.missing,
  none_in_scope: STATUS_LABEL.missing,
  private_only: 'No public release',
  outside_preferences: 'Outside your preferences',
}

/** What the release details say of the season, or of one of its parts. */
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
  // Episodes no listed release covers leave a part held as well as SeaDex allows only partly on SeaDex.
  if (ownsBest && confirmedOwnership)
    return parts.some(found => found.uncoveredEpisodes.length > 0)
      ? { kind: 'partial', label: STATUS_LABEL.partial }
      : { kind: 'best', label: STATUS_LABEL.best }
  if (part && !part.releases.some(({ release }) => release.kind === 'best' || release.target))
    return { kind: 'partial', label: 'No release details' }
  if (upgradeAvailable(season) && !ownsBest) return { kind: 'upgrade', label: STATUS_LABEL.upgrade }
  return { kind: 'partial', label: 'Ownership unconfirmed' }
}

/** The outcomes of a part, or a season, SeaDex itself offers nothing for: not listed, no releases, none in scope. */
type OfferedNothing = Extract<UnavailableOutcome, 'not_listed' | 'no_releases' | 'none_in_scope'>

const offersNothing = (outcome: PartOutcome | undefined): outcome is OfferedNothing =>
  outcome === 'not_listed' || outcome === 'no_releases' || outcome === 'none_in_scope'

/**
 * Why a season Not on SeaDex is offered nothing, as its label says: the settings leave out every release SeaDex lists
 * for a part, or SeaDex itself offers nothing, as the unnamed part's outcome says; a season saved before parts gave a
 * reason reads as not listed, or as listing no releases where the scan found an entry.
 */
function unavailableOutcome(season: StatusSource): UnavailableOutcome {
  const parts = seasonUnavailable(season)
  if (parts.preferencesBlockAPart) return 'outside_preferences'
  if (parts.privateOnly) return 'private_only'
  if (offersNothing(parts.unnamedOutcome)) return parts.unnamedOutcome
  return season.status === 'uncovered' ? 'no_releases' : 'not_listed'
}

/**
 * The season is Not on SeaDex because SeaDex itself offers it nothing (it is not listed, or lists no releases or none
 * in scope), not because the settings leave out the releases it lists.
 */
export const offeredNothing = (status: SeasonStatus): boolean =>
  status.kind === 'missing' && offersNothing(status.unavailable)

/** A part with an upgrade, once the season has one: SeaDex lists the part, and the library does not settle it. */
const upgradePart = (part: SeasonPart): boolean => part.outcome === 'listed' && !part.settled

/** The user ignored the part, or its whole season. */
const partIgnored = (season: StatusSource, part: SeasonPart): boolean => season.excluded === true || part.ignored

const IGNORED: Reading = { kind: 'ignored', label: STATUS_LABEL.ignored }

/**
 * The season's short reading with the user's ignores, when every upgrade it has is ignored: an ignored season reads
 * Ignored, and a season whose upgrades are only in ignored parts reads as its other parts do, and Ignored when it has
 * none. Undefined when the season has an upgrade the user still wants, or none at all.
 */
function ignoredReading(season: StatusSource, short: Reading): ShortReading | undefined {
  if (short.kind === 'review' || !upgradeAvailable(season)) return undefined
  if (season.excluded) return { short: IGNORED }
  const parts = statusParts(season)
  const upgrades = parts.filter(upgradePart)
  if (!upgrades.length || upgrades.some(part => !partIgnored(season, part))) return undefined
  // The other parts are settled, partly covered by their releases, or offered nothing.
  const others = parts.filter(part => !upgradePart(part))
  if (!others.length) return { short: IGNORED }
  const kind = combinedKind(
    others.map(part => ({
      kind: part.outcome !== 'listed' ? 'missing' : part.uncoveredEpisodes.length > 0 ? 'partial' : 'best',
    })),
  )
  if (kind !== 'missing') return { short: { kind, label: STATUS_LABEL[kind] } }
  const unavailable = partsUnavailable(others as UnavailablePart[])
  return { short: { kind, label: UNAVAILABLE[unavailable] }, unavailable }
}

/** Why SeaDex offers these parts nothing, read as a season's unavailable parts are. */
function partsUnavailable(parts: readonly UnavailablePart[]): UnavailableOutcome {
  if (parts.some(part => part.outcome === 'outside_preferences')) return 'outside_preferences'
  if (parts.every(part => part.outcome === 'private_only')) return 'private_only'
  return offersNothing(parts[0].outcome) ? parts[0].outcome : 'not_listed'
}

/** How the library describes one season. */
export const seasonStatus = (season: StatusSource): SeasonStatus => readSeason(season, true)

/**
 * How the library would describe the season had the user ignored nothing: for readers that judge the catalog and the
 * library alone (regressions), or that leave ignored seasons and parts out by their own rules (status tags).
 */
export const seasonStatusWithoutIgnores = (season: StatusSource): SeasonStatus => readSeason(season, false)

function readSeason(season: StatusSource, ignores: boolean): SeasonStatus {
  const { short, unavailable } = shortReading(season)
  const available = upgradeAvailable(season)
  const ignored = ignores ? ignoredReading(season, short) : undefined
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

/** A part's short reading, for its segment of the season chip. */
function partReading(season: StatusSource, short: Reading, part: SeasonPart<StatusRelease>): Reading<PartKind> {
  // Ownership against an unconfirmed match proves nothing, so every part keeps the review reading.
  if (short.kind === 'review') return short
  // The chip shows a segment per part SeaDex lists releases for; a settled one of several is best owned.
  const split = seasonParts(season).filter(found => found.releases.length > 0).length > 1
  if (split && part.settled) return { kind: 'best', label: STATUS_LABEL.best }
  // An owned alternative only reads as a shortfall when it does not settle the part.
  if (!part.settled && part.releases.some(({ release }) => release.kind === 'alt' && releaseOwned(release)))
    return { kind: 'alt', label: 'Alternative owned' }
  return short
}

/**
 * How the library describes one part of the season, as `seasonParts` gives it. A part whose upgrade the user ignored,
 * on its own or with its season, reads Ignored; its precise reading still says the upgrade is available.
 */
export function partStatus<R extends StatusRelease>(season: StatusSource<R>, part: SeasonPart<R>): PartStatus {
  const { short } = shortReading(season)
  const ignored = short.kind !== 'review' && upgradeAvailable(season) && upgradePart(part) && partIgnored(season, part)
  return { ...(ignored ? IGNORED : partReading(season, short, part)), precise: preciseReading(season, short, part) }
}

/** How the library describes a title. */
export interface TitleStatus extends Reading {
  /** Some season of the title has an upgrade available that the user has not ignored. */
  upgradeAvailable: boolean
}

/**
 * A title's kind, from its seasons' short readings, or a season's from its parts': Ignored ones do not count, unless
 * every one is.
 */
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

/** How the library describes a title, from the statuses of its seasons: Ignored seasons do not count. */
export function titleStatus(seasons: readonly StatusSource[]): TitleStatus {
  const all = seasons.map(seasonStatus)
  const kind = combinedKind(all)
  const counted = all.filter(status => status.kind !== 'ignored')
  // A title Not on SeaDex says why where every season is offered nothing for the same reason.
  const [reason, ...others] = new Set(counted.map(status => status.unavailable))
  return {
    kind,
    label: kind === 'missing' && reason && others.length === 0 ? UNAVAILABLE[reason] : STATUS_LABEL[kind],
    upgradeAvailable: counted.some(upgradeWanted),
  }
}

// Scan history (#169).

/**
 * A season's status in scan history: its kind, except that a season with an upgrade available counts as `upgrade`,
 * and a season whose match is unconfirmed as `review`.
 */
export const seasonHistoryStatus = (season: StatusSource): StatusKind => seasonStatus(season).history

const SAVED_HISTORY_STATUSES: Record<string, StatusKind> = {
  upgrade: 'upgrade',
  best: 'best',
  partial: 'partial',
  missing: 'missing',
  uncovered: 'missing',
  review: 'review',
}

/** A status string saved in scan history, read by the same rule: `uncovered`, saved by older scans, is `missing`. */
export const savedHistoryStatus = (saved: string): StatusKind | undefined => SAVED_HISTORY_STATUSES[saved]
