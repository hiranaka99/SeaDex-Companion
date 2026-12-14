// What the library says of one title as a whole: the card's counts and the summary at the top of its Release details.
// The card's release actions (`release-actions.ts`) build one per title, from its seasons, and hand it to the card and
// its Release details, which lay it out and derive nothing; GLOSSARY.md names what it reads (Title status, Season
// status, Upgrade available).

import { seasonStatus, upgradeWanted, type PreciseKind } from '../../shared/season-status.js'
import { releaseOverview } from './release-status.js'
import type { GroupedCard, ResultItem } from './types.js'
import { cardSizeDelta, formatBytes } from './utils.js'

/** What the summary's button walks through: the seasons that explain the summary, in the order it names them. */
export interface TitleWalk {
  /** What the seasons it walks are waiting on, for its icon. */
  kind: 'review' | 'upgrade' | 'partial' | 'incomplete'
  label: string
  /** The seasons it walks, by their position in the title's seasons. */
  targets: number[]
  /**
   * Where it lands: the first target's season, or, for a title whose only season has an upgrade, the release worth
   * sending in it.
   */
  landing: 'season' | 'recommended'
}

export interface TitleSummary {
  /** The title's reading in Release details, and its headline. */
  overview: { kind: PreciseKind; title: string }
  /** The facts under the headline: the size change, the episodes missing, and what the headline does not say. */
  facts: string
  /** Episodes the library lacks, across the title's seasons. */
  missingEpisodes: number
  /** How much the title's size on disk changes if its upgrades are taken. */
  sizeDelta: number | null
  /** Seasons with an upgrade available that the user has not ignored. */
  upgradableSeasons: number
  /** The summary's button; null where the title has nothing to walk, or its only season already opens below. */
  walk: TitleWalk | null
  /** The seasons that open with Details, by position: those waiting on a decision, and a title's only season. */
  openSeasons: number[]
}

/** Episodes the library lacks across these seasons. */
export const missingEpisodeCount = (seasons: readonly Pick<ResultItem, 'missing_episode_count'>[]): number =>
  seasons.reduce((sum, season) => sum + (season.missing_episode_count || 0), 0)

/** What the library says of the title these seasons make up. */
export function titleSummary(group: GroupedCard): TitleSummary {
  const { seasons, arr } = group
  const statuses = seasons.map(seasonStatus)
  const overview = releaseOverview(seasons, arr, statuses)
  const unit = arr === 'Radarr' ? 'movie' : 'season'
  const indexesWhere = (keep: (index: number) => boolean) => seasons.map((_, index) => index).filter(keep)
  const reviewTargets = indexesWhere(index => statuses[index].precise.kind === 'review')
  // An upgrade the user ignored waits on no decision.
  const upgradeTargets = indexesWhere(
    index => upgradeWanted(statuses[index]) && statuses[index].precise.kind !== 'review',
  )
  const coverageTargets = indexesWhere(index => statuses[index].precise.kind === overview.kind)
  const single = seasons.length === 1
  // A title's only season with an upgrade still gets a way in: past owned releases to the one worth sending.
  const singleUpgrade = single && upgradeTargets.length === 1 && reviewTargets.length === 0
  const walk: Omit<TitleWalk, 'landing'> | null = reviewTargets.length
    ? {
        kind: 'review',
        label: reviewTargets.length === 1 ? 'Review match' : `Review ${reviewTargets.length} matches`,
        targets: reviewTargets,
      }
    : upgradeTargets.length
      ? {
          kind: 'upgrade',
          label: upgradeTargets.length === 1 ? 'Review upgrade' : `Review ${upgradeTargets.length} upgrades`,
          targets: upgradeTargets,
        }
      : (overview.kind === 'partial' || overview.kind === 'incomplete') && coverageTargets.length
        ? {
            kind: overview.kind,
            label:
              overview.kind === 'incomplete'
                ? 'Show missing episodes'
                : `Check ${coverageTargets.length === 1 ? unit : `${coverageTargets.length} ${unit}s`}`,
            targets: coverageTargets,
          }
        : null
  const missingEpisodes = missingEpisodeCount(seasons)
  const sizeDelta = cardSizeDelta(group)
  const facts = [
    sizeDelta === null ? 'Size change unknown' : sizeDelta > 0 && `+${formatBytes(sizeDelta)} if upgraded`,
    missingEpisodes > 0 && overview.kind !== 'incomplete' && `${missingEpisodes} episodes missing`,
    overview.kind === 'incomplete' && `${missingEpisodes} episode${missingEpisodes === 1 ? '' : 's'} missing`,
    overview.description,
  ]
    .filter(Boolean)
    .join(' · ')
  // Seasons waiting on a decision open with Details, and so does a title's only season.
  const decisions = new Set([...reviewTargets, ...upgradeTargets])
  return {
    overview: { kind: overview.kind, title: overview.title },
    facts,
    missingEpisodes,
    sizeDelta,
    upgradableSeasons: statuses.filter(upgradeWanted).length,
    // A title's only season already opens below the summary; its walk lands on the release to send.
    walk: walk && (!single || singleUpgrade) ? { ...walk, landing: singleUpgrade ? 'recommended' : 'season' } : null,
    openSeasons: indexesWhere(index => single || decisions.has(index)),
  }
}
