import type { EpisodeMisfit } from './contracts.js'
import { releaseForbidden, type RecommendationRelease } from './download-plan.js'
import { releaseOwned } from './release-ownership.js'

const ORDER_NAMES: Record<string, string> = {
  official: 'aired order',
  dvd: 'DVD order',
  absolute: 'absolute order',
  alternate: 'alternate order',
  altdvd: 'alternate DVD order',
  regional: 'regional order',
}

export function episodeOrderName(order: string): string {
  const key = order.trim().toLowerCase()
  return ORDER_NAMES[key] || `${order.trim()} order`
}

export const EPISODE_MISFIT_TITLE = "Doesn't fit your episode order"

export function episodeMisfitDetail(group: string, season: number | null, misfit: EpisodeMisfit): string {
  const numbering = `${group || 'This release'} numbers Season ${season ?? 1} as ${misfit.release_episodes} episodes`
  const series = misfit.episode_order
    ? `your series uses ${episodeOrderName(misfit.episode_order)}, which has ${misfit.series_episodes}`
    : `your series has ${misfit.series_episodes}`
  return `${numbering}, but ${series}. Sonarr would import its files onto the wrong episodes.`
}

export const episodeMisfitReason = (group: string, season: number | null, misfit: EpisodeMisfit): string =>
  `${EPISODE_MISFIT_TITLE}: ${episodeMisfitDetail(group, season, misfit)}`

export const WRONG_EPISODES_NOTE =
  'Your files follow a different episode order than your series, so Sonarr probably has them on the wrong episodes. Nothing here changes your files.'

export function wrongEpisodesNote(release: RecommendationRelease): string | null {
  return releaseForbidden(release) && releaseOwned(release) ? WRONG_EPISODES_NOTE : null
}
