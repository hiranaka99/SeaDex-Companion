import { mismatchedGroups } from '../../shared/release-ownership.js'
import { seasonIgnoreKind, seasonParts, type SeasonPart, type UnavailablePart } from '../../shared/season-parts.js'
import {
  partStatus,
  seasonStatus,
  STATUS_LABEL,
  type PartKind,
  type PreciseKind,
  type Reading,
  type SeasonStatus,
} from '../../shared/season-status.js'
import { PRIVATE_ONLY_REASON } from '../../shared/settings.js'
import type { Release, ResultItem } from './types.js'
import type { IgnoreKind } from '../../shared/contracts.js'
import { ignoreTargets } from '../../shared/ignore-targets.js'
import { detailsSeasonName, seasonLabel } from './utils.js'

export interface BadgeSummary {
  label: string
  segments: Reading<PartKind>[]
  title: string
}

export type PartReleases = SeasonPart<Release>['releases']

export interface IgnoreRule {
  ignored: boolean
  kind: IgnoreKind | null
  waitable: boolean
  blocked: string | null
}

export interface SummaryLink {
  href: string
  text: string
  label: string
}

export interface MatchSummary {
  season: boolean
  review: { text: string; label: string } | null
  correct: { text: string; label: string } | null
  blocked: string | null
}

export interface PartSummary {
  key: string
  name: string
  reading: Reading<PreciseKind>
  needsAction: boolean
  holders: string[]
  releases: PartReleases
  unavailable: string | null
  noDetails: boolean
  ignored: boolean
  rule: IgnoreRule
  notes: string | null
  link: SummaryLink | null
}

export interface SeasonSummary {
  badge: BadgeSummary
  name: string
  reading: Reading<PreciseKind>
  split: boolean
  ownedByPart: boolean
  namedParts: PartSummary[]
  releases: PartReleases
  unavailable: string | null
  noDetails: boolean
  rule: IgnoreRule
  ignoredParts: string[]
  mismatched: string[]
  notes: string | null
  unscopedFiles: boolean
  match: MatchSummary
  links: SummaryLink[]
}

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

const preciseWithIgnore = (precise: Reading<PreciseKind>, ignored: boolean): Reading<PreciseKind> =>
  ignored && precise.kind === 'upgrade' ? { kind: 'ignored', label: `${STATUS_LABEL.upgrade} · ignored` } : precise

function notesOf(notes: string | null | undefined): string | null {
  const text = notes?.trim()
  return text && text !== '-' ? text : null
}

function matchSummary(season: ResultItem, name: string, review: boolean): MatchSummary {
  const own = season.arr === 'Sonarr' && !!season.season && season.group_id !== null
  const verb = season.season_mapping_override ? 'Change' : 'Correct'
  return {
    season: own,
    review: review
      ? {
          text: own
            ? `No AniList entry matched ${name}, so its SeaDex releases cannot be checked.`
            : 'No AniList entry matched this title, so its SeaDex releases cannot be checked.',
          label: own ? `${verb} Season ${season.season} match` : 'Choose AniList match',
        }
      : null,
    correct:
      !review && season.arr === 'Sonarr' && !!season.season
        ? { text: `${verb} season match`, label: `${verb} Season ${season.season} match` }
        : null,
    blocked: season.library_key ? null : 'Run a new scan to enable manual matching.',
  }
}

function partUnavailable(season: ResultItem, part: SeasonPart<Release>): string | null {
  if (part.outcome === 'listed') return null
  const outcome = part.outcome === 'none_in_scope' && season.split_seasons?.length ? 'no_releases' : part.outcome
  return DETAILS_UNAVAILABLE[outcome].named
}

export function seasonSummary(season: ResultItem): SeasonSummary {
  const parts = seasonParts(season)
  const named = parts.filter(part => part.key)
  const unnamed = parts.find(part => !part.key)
  const split = named.length > 0
  const status = seasonStatus(season)
  const releases = unnamed?.releases ?? []
  const seasonKind = seasonIgnoreKind(season) ?? null
  const ignored = seasonKind !== null
  const unscanned = season.library_key ? null : 'Run a new scan to enable season rules.'
  const name = detailsSeasonName(season)
  const seadex = parts.some(part => part.url) ? unnamed?.url : season.url || undefined
  return {
    badge: badgeSummary(season, parts, status),
    name,
    reading: preciseWithIgnore(status.precise, status.upgradeIgnored),
    split,
    ownedByPart: split && Boolean(season.precise_part_ownership),
    namedParts: named.map(part => {
      const partReading = partStatus(season, part)
      const reading = preciseWithIgnore(partReading.precise, partReading.kind === 'ignored')
      const unavailable = partUnavailable(season, part)
      return {
        key: part.key,
        name: part.name,
        reading,
        needsAction: reading.kind === 'upgrade' || reading.kind === 'review',
        holders: part.partialHolders,
        releases: part.releases,
        unavailable,
        noDetails: !part.releases.length && !unavailable,
        ignored: part.ignored && !ignored,
        rule: {
          ignored: ignored || part.ignored,
          kind: seasonKind ?? part.ignoreKind ?? null,
          waitable: ignoreTargets(season, part.key).length > 0,
          blocked: ignored ? 'Restore the season to change individual cour rules.' : unscanned,
        },
        notes: notesOf(part.notes),
        link: part.url
          ? {
              href: part.url,
              text: `SeaDex · ${part.name}`,
              label: `Open ${name} ${part.name} on SeaDex (new tab)`,
            }
          : null,
      }
    }),
    releases,
    unavailable: (!split && status.unavailable && DETAILS_UNAVAILABLE[status.unavailable].unnamed) || null,
    noDetails: !split && !releases.length && status.kind !== 'missing' && status.kind !== 'review',
    rule: { ignored, kind: seasonKind, waitable: ignoreTargets(season, '').length > 0, blocked: unscanned },
    ignoredParts: ignored ? [] : parts.filter(part => part.ignored && part.releases.length > 0).map(part => part.name),
    mismatched: mismatchedGroups(season),
    notes:
      status.precise.kind === 'review' || named.some(part => notesOf(part.notes))
        ? null
        : (notesOf(season.notes) ?? notesOf(unnamed?.notes)),
    unscopedFiles: split && !season.precise_part_ownership && season.have.length > 0,
    match: matchSummary(season, name, status.precise.kind === 'review'),
    links: [
      ...(seadex ? [{ href: seadex, text: 'SeaDex', label: `Open ${name} on SeaDex (new tab)` }] : []),
      ...(season.arr === 'Sonarr' && !!season.season && season.anilist_id
        ? [
            {
              href: `https://anilist.co/anime/${season.anilist_id}`,
              text: `Season ${season.season} on AniList`,
              label: `Season ${season.season} on AniList (new tab)`,
            },
          ]
        : []),
    ],
  }
}

function badgeSummary(season: ResultItem, parts: readonly SeasonPart<Release>[], status: SeasonStatus): BadgeSummary {
  const listed = parts.filter(part => part.releases.length > 0)
  const segments = listed.map(part => ({ part, reading: partStatus(season, part) }))
  const readings: Reading<PartKind>[] = (segments.length ? segments.map(segment => segment.reading) : [status]).map(
    ({ kind, label }) => ({ kind, label }),
  )
  const title =
    segments.length > 1
      ? segments.map(({ part, reading }) => `${part.key ? part.name : ''}: ${reading.label}`).join('; ')
      : readings[0].label
  return { label: seasonLabel(season), segments: readings, title }
}
