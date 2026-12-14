// What the library says of one season: its chip, and the summary, parts and options of its Release details. The card's
// release actions (`release-actions.ts`) build one per season result and hand it to the season badge and the season's
// Release details, which lay it out and derive nothing; GLOSSARY.md names what it reads (Part, Part outcome, Season
// status, Ignored, Ownership).

import { mismatchedGroups } from '../../shared/release-ownership.js'
import { seasonParts, type SeasonPart, type UnavailablePart } from '../../shared/season-parts.js'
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

/** A season's chip: its label and one reading per part SeaDex lists releases for, or the season's own. */
export interface BadgeSummary {
  label: string
  segments: Reading<PartKind>[]
  /** Every segment's reading, each named by its part where there are several. */
  title: string
}

/** Releases of a part, each with its position in the season's list, which its release row is found by. */
export type PartReleases = SeasonPart<Release>['releases']

/** An ignore rule of a season or a part: whether it is on and which kind, and why it cannot be changed, where it cannot. */
export interface IgnoreRule {
  /** The season or part is ignored, by its own rule or, for a part, by its season's. */
  ignored: boolean
  /** The kind of the ignore that covers it; null when it is not ignored. */
  kind: IgnoreKind | null
  /** It has a target to wait on a change of, so it can be ignored until SeaDex changes; otherwise only always. */
  waitable: boolean
  blocked: string | null
}

/** A link that opens in a new tab: what it shows, and the name a screen reader gives it. */
export interface SummaryLink {
  href: string
  text: string
  label: string
}

/** How a season's AniList match is reviewed or corrected. */
export interface MatchSummary {
  /** The season is matched on its own, so a correction is the season's; otherwise it is the whole title's. */
  season: boolean
  /** While the match needs review: what the prompt says, and its button. */
  review: { text: string; label: string } | null
  /** Otherwise, a correction of a Sonarr season's match, offered beside its links. */
  correct: { text: string; label: string } | null
  /** Why the match cannot be changed, where it cannot. */
  blocked: string | null
}

/** One named part of a season, as its section of Release details shows it. */
export interface PartSummary {
  /** The part's label, which the ignore rule names it by. */
  key: string
  name: string
  /** The part's precise reading. */
  reading: Reading<PreciseKind>
  /** An upgrade or a match review waits on it, so a season opened for a decision opens it too. */
  needsAction: boolean
  /** The groups found in any of its files. */
  holders: string[]
  releases: PartReleases
  /** Why SeaDex offers the part nothing; null for a listed part. */
  unavailable: string | null
  /** The part has no releases and SeaDex offers it something: its scan left no release details. */
  noDetails: boolean
  /** Ignored by a rule of its own, while its season is not. */
  ignored: boolean
  rule: IgnoreRule
  /** SeaDex's notes for the part, where it gives any. */
  notes: string | null
  /** The part's SeaDex page. */
  link: SummaryLink | null
}

export interface SeasonSummary {
  badge: BadgeSummary
  /** How Release details name the season: `Season 2`, `Movie`, or `Release`. */
  name: string
  /** The season's precise reading. */
  reading: Reading<PreciseKind>
  /** The season is divided into named parts, each with a section of its own. */
  split: boolean
  /** The library names the groups of each part, so the summary lists each part's files rather than the season's. */
  ownedByPart: boolean
  /** The named parts, in layout order; none for a season that is not split. */
  namedParts: PartSummary[]
  /** The releases of the season's unnamed part: all of them where it has no named parts. */
  releases: PartReleases
  /** Why SeaDex offers a season without named parts nothing, where it is Not on SeaDex; null otherwise. */
  unavailable: string | null
  /** A season without named parts has no releases, though it is on SeaDex and matched: a new scan would fill them in. */
  noDetails: boolean
  /** The season's own ignore rule. */
  rule: IgnoreRule
  /** The parts ignored on their own while the season is not, by name: only those with releases to leave out. */
  ignoredParts: string[]
  /** The groups whose files of some part differ from the listed release. */
  mismatched: string[]
  /** SeaDex's notes for a season without named parts, where it gives any; each named part has its own. */
  notes: string | null
  /** A split season's files could not be matched to single parts, so no part is confirmed as owned. */
  unscopedFiles: boolean
  match: MatchSummary
  /** The season's SeaDex page, where it has one rather than one per part, and its AniList entry. */
  links: SummaryLink[]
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

/**
 * The precise reading of a season or part whose upgrade the user ignored: it still says that a better release exists,
 * in the ignored tone, so nothing opens it for a decision.
 */
const ignoredReading = (precise: Reading<PreciseKind>, ignored: boolean): Reading<PreciseKind> =>
  ignored && precise.kind === 'upgrade' ? { kind: 'ignored', label: `${STATUS_LABEL.upgrade} · ignored` } : precise

/** SeaDex's notes, where it gives any: `-` says it has none. */
const notesOf = (notes: string | null | undefined): string | null => (notes && notes !== '-' ? notes : null)

function matchSummary(season: ResultItem, name: string, review: boolean): MatchSummary {
  // A season of a matched title is matched on its own; anything else needs the title's match.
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

/** Why SeaDex offers a named part nothing, as the release details say it. Null for a listed part. */
function partUnavailable(season: ResultItem, part: SeasonPart<Release>): string | null {
  if (part.outcome === 'listed') return null
  // A split season's part with no releases for it reads as a part SeaDex lists none for, as it always has. The SeaDex
  // replay listing says it the same way (`partListing` in tests/support/seadex-replay.ts).
  const outcome = part.outcome === 'none_in_scope' && season.split_seasons?.length ? 'no_releases' : part.outcome
  return DETAILS_UNAVAILABLE[outcome].named
}

/** The summary of one season result. A result is never changed once made, so its summary is worked out once. */
export function seasonSummary(season: ResultItem): SeasonSummary {
  const parts = seasonParts(season)
  const named = parts.filter(part => part.key)
  const unnamed = parts.find(part => !part.key)
  const split = named.length > 0
  const status = seasonStatus(season)
  const releases = unnamed?.releases ?? []
  const ignored = Boolean(season.excluded)
  const seasonKind = ignored ? (season.ignore_kind ?? 'always') : null
  // Results saved before results named their library title cannot say which title a rule is for.
  const unscanned = season.library_key ? null : 'Run a new scan to enable season rules.'
  const name = detailsSeasonName(season)
  // Results without a link per part name only the season's.
  const seadex = parts.some(part => part.url) ? unnamed?.url : season.url || undefined
  return {
    badge: badgeSummary(season, parts, status),
    name,
    reading: ignoredReading(status.precise, status.upgradeIgnored),
    split,
    ownedByPart: split && Boolean(season.precise_part_ownership),
    namedParts: named.map(part => {
      const partReading = partStatus(season, part)
      const reading = ignoredReading(partReading.precise, partReading.kind === 'ignored')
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
          kind: seasonKind ?? (part.ignored ? (part.ignoreKind ?? 'always') : null),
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
    notes: split ? null : notesOf(season.notes),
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
  // Each named part says its name; the unnamed part's segment has no label.
  const title =
    segments.length > 1
      ? segments.map(({ part, reading }) => `${part.key ? part.name : ''}: ${reading.label}`).join('; ')
      : readings[0].label
  return { label: seasonLabel(season), segments: readings, title }
}
