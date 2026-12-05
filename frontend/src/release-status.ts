import { upgradeAvailable } from '../../shared/download-plan.js'
import {
  isUnmatched,
  preferencesBlockAPart,
  privateOnly as onlyPrivate,
  seasonParts,
  type SeasonPart,
  type UnavailablePart,
} from '../../shared/season-parts.js'
import { PRIVATE_ONLY_REASON } from '../../shared/settings.js'
import type { Release, ResultItem } from './types.js'

/** A part of a season as the status words read it. */
export type ReleasePart = SeasonPart<Release>

export type ReleaseQuality = 'best' | 'upgrade' | 'partial' | 'review' | 'missing' | 'incomplete'
export interface QualityStatus {
  kind: ReleaseQuality
  label: string
}

/**
 * The parts a season's status is told from: every named part, listed or not, so a gap in coverage cannot hide, and
 * the unnamed part when SeaDex lists releases for it.
 */
const statusParts = (season: ResultItem): ReleasePart[] =>
  seasonParts(season).filter(part => part.key || part.releases.length > 0)

/** How a part SeaDex offers nothing for reads in a status, by its outcome. */
const UNAVAILABLE: Record<UnavailablePart['outcome'], string> = {
  not_listed: 'Not on SeaDex',
  no_releases: 'Not on SeaDex',
  none_in_scope: 'Not on SeaDex',
  private_only: 'No public release',
  outside_preferences: 'Outside your preferences',
}

/**
 * How the release details say why SeaDex offers a part nothing, by its outcome: of a named part, and of the unnamed
 * part of a season, in the season's words.
 */
const DETAILS_UNAVAILABLE: Record<UnavailablePart['outcome'], { named: string; unnamed: string }> = {
  not_listed: { named: 'Not listed on SeaDex', unnamed: 'Not listed on seadex.moe.' },
  no_releases: { named: 'No releases available on SeaDex', unnamed: 'This season has no releases on SeaDex.' },
  none_in_scope: { named: 'This cour has no releases on SeaDex.', unnamed: 'This season has no releases on SeaDex.' },
  private_only: {
    named: PRIVATE_ONLY_REASON,
    unnamed:
      'SeaDex lists releases for this season only on private trackers, which are turned off in Release preferences.',
  },
  outside_preferences: {
    named:
      'SeaDex lists releases for this cour, but your release preferences exclude all of them. Each release below says why.',
    unnamed:
      'SeaDex lists releases for this season, but your release preferences exclude all of them. Each release below says why.',
  },
}

/** Why SeaDex offers a part nothing, as the release details say it. Undefined for a listed part. */
export function unavailableText(season: ResultItem, part: ReleasePart): string | undefined {
  if (part.outcome === 'listed') return undefined
  // A split season's part with no releases for it reads as a part SeaDex lists none for, as it always has. The SeaDex
  // replay listing says it the same way (`partListing` in tests/support/seadex-replay.ts).
  const outcome = part.outcome === 'none_in_scope' && season.split_seasons?.length ? 'no_releases' : part.outcome
  const text = DETAILS_UNAVAILABLE[outcome]
  return part.key ? text.named : text.unnamed
}

/** The status of the season, or of one of its parts. */
export function releaseQuality(season: ResultItem, part?: ReleasePart): QualityStatus {
  if (isUnmatched(season)) return { kind: 'review', label: 'Match needs review' }
  if (part && part.outcome !== 'listed') return { kind: 'missing', label: UNAVAILABLE[part.outcome] }
  if (!part && (season.status === 'missing' || season.status === 'uncovered')) {
    // SeaDex does list releases here; the saved preferences rule all of them out.
    if (preferencesBlockAPart(season)) return { kind: 'missing', label: 'Outside your preferences' }
    // SeaDex lists releases here, but only on private trackers, which public-tracker mode leaves out.
    if (onlyPrivate(season)) return { kind: 'missing', label: 'No public release' }
    return { kind: 'missing', label: 'Not on SeaDex' }
  }
  if (!part && season.status === 'partial') return { kind: 'partial', label: 'Partially on SeaDex' }
  if (!part && (season.missing_episode_count || 0) > 0) return { kind: 'incomplete', label: 'Episodes missing' }

  const parts = part ? [part] : statusParts(season)
  const ownsBest = parts.length > 0 && parts.every(found => found.settled)
  // Without groups named per episode, the season's groups cannot confirm that any one part is held.
  const confirmedOwnership = part
    ? season.precise_part_ownership
    : season.status === 'best' && (!parts.some(found => found.key) || season.precise_part_ownership)
  if (ownsBest && confirmedOwnership) return { kind: 'best', label: 'Best owned' }
  if (part && !part.releases.some(({ release }) => release.kind === 'best' || release.target))
    return { kind: 'partial', label: 'No release details' }
  if (upgradeAvailable(season) && !ownsBest) return { kind: 'upgrade', label: 'Upgrade available' }
  return { kind: 'partial', label: 'Ownership unconfirmed' }
}

export function releaseOverview(seasons: ResultItem[], arr: string) {
  const statuses = seasons.map(season => releaseQuality(season))
  const count = (kind: ReleaseQuality) => statuses.filter(status => status.kind === kind).length
  const best = count('best'),
    review = count('review'),
    partial = count('partial'),
    missing = count('missing'),
    incomplete = count('incomplete')
  // Seasons SeaDex does list, but whose releases the saved preferences all exclude.
  const blocked = seasons.filter(
    (season, index) => statuses[index].kind === 'missing' && preferencesBlockAPart(season),
  ).length
  // Seasons SeaDex lists only on private trackers, in public-tracker mode.
  const privateOnly = seasons.filter(
    (season, index) => statuses[index].kind === 'missing' && !preferencesBlockAPart(season) && onlyPrivate(season),
  ).length
  const partialCoverage = seasons.filter(
    (season, index) => season.status === 'partial' && statuses[index].kind === 'partial',
  ).length
  const upgrades = seasons.filter(
    (season, index) => upgradeAvailable(season) && statuses[index].kind !== 'review',
  ).length
  const unit = arr === 'Radarr' ? 'movie' : 'season'
  const quantity = (n: number) => `${n} ${unit}${n === 1 ? '' : 's'}`
  const facts = [
    best && `${best} best owned`,
    upgrades && `${upgrades} upgradable`,
    review && `${review} ${review === 1 ? 'needs' : 'need'} a match review`,
    partialCoverage && `${partialCoverage} partially on SeaDex`,
    partial > partialCoverage && `${partial - partialCoverage} ownership unconfirmed`,
    missing > blocked + privateOnly && `${missing - blocked - privateOnly} not on SeaDex`,
    blocked && `${blocked} outside your preferences`,
    privateOnly && `${privateOnly} without a public release`,
    incomplete && `${incomplete} with missing episodes`,
  ].filter((fact): fact is string => Boolean(fact))
  // The title already states one of these facts; the description only adds what the title does not say.
  const besides = (restated: string) => facts.filter(fact => !fact.includes(restated)).join(' · ')
  if (seasons.length > 0 && best === seasons.length)
    return {
      kind: 'best' as const,
      title: seasons.length === 1 ? 'Best release owned' : `Best releases owned for all ${quantity(seasons.length)}`,
      description: '',
    }
  if (review)
    return {
      kind: 'review' as const,
      title: `${quantity(review)} ${review === 1 ? 'needs' : 'need'} a match review`,
      description: besides('match review') || 'SeaDex releases can be checked once the right AniList entry is chosen.',
    }
  if (upgrades)
    return {
      kind: 'upgrade' as const,
      title: `${quantity(upgrades)} can be upgraded`,
      description: besides('upgradable'),
    }
  if (incomplete)
    return {
      kind: 'incomplete' as const,
      title: 'Your library has missing episodes',
      description: besides('missing episodes'),
    }
  if (missing === seasons.length && blocked === missing)
    return { kind: 'missing' as const, title: 'No listed release fits your preferences', description: '' }
  if (missing === seasons.length && privateOnly === missing)
    return { kind: 'missing' as const, title: 'No release on a public tracker', description: '' }
  if (missing === seasons.length)
    return { kind: 'missing' as const, title: 'No releases found on SeaDex', description: besides('not on SeaDex') }
  return { kind: 'partial' as const, title: 'Some releases still need checking', description: facts.join(' · ') }
}
