import { plural } from '../../shared/plural.js'
import { seasonStatus, upgradeWanted, type PreciseKind } from '../../shared/season-status.js'
import { onlyUpgradeIgnored, releaseOverview } from './release-status.js'
import type { GroupedCard, ResultItem } from './types.js'
import { cardSizeDelta, formatBytes } from './utils.js'

export interface TitleWalk {
  kind: 'review' | 'upgrade' | 'partial' | 'incomplete'
  label: string
  targets: number[]
  landing: 'season' | 'recommended'
}

export interface TitleSummary {
  overview: { kind: PreciseKind; title: string }
  facts: string
  missingEpisodes: number
  sizeDelta: number | null
  upgradableSeasons: number
  walk: TitleWalk | null
  openSeasons: number[]
}

export const missingEpisodeCount = (seasons: readonly Pick<ResultItem, 'missing_episode_count'>[]): number =>
  seasons.reduce((sum, season) => sum + (season.missing_episode_count || 0), 0)

export const missingEpisodesText = (count: number): string => `${plural(count, 'episode')} missing`

export function titleSummary(group: GroupedCard): TitleSummary {
  const { seasons, arr } = group
  const statuses = seasons.map(seasonStatus)
  const overview = releaseOverview(seasons, arr, statuses)
  const unit = arr === 'Radarr' ? 'movie' : 'season'
  const indexesWhere = (keep: (index: number) => boolean) => seasons.map((_, index) => index).filter(keep)
  const reviewTargets = indexesWhere(index => statuses[index].precise.kind === 'review')
  const upgradeTargets = indexesWhere(
    index => upgradeWanted(statuses[index]) && statuses[index].precise.kind !== 'review',
  )
  const coverageTargets = indexesWhere(
    index => statuses[index].precise.kind === overview.kind && !onlyUpgradeIgnored(statuses[index]),
  )
  const single = seasons.length === 1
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
    missingEpisodes > 0 && missingEpisodesText(missingEpisodes),
    overview.description,
  ]
    .filter(Boolean)
    .join(' · ')
  const decisions = new Set([...reviewTargets, ...upgradeTargets])
  return {
    overview: { kind: overview.kind, title: overview.title },
    facts,
    missingEpisodes,
    sizeDelta,
    upgradableSeasons: statuses.filter(upgradeWanted).length,
    walk: walk && (!single || singleUpgrade) ? { ...walk, landing: singleUpgrade ? 'recommended' : 'season' } : null,
    openSeasons: indexesWhere(index => single || decisions.has(index)),
  }
}
