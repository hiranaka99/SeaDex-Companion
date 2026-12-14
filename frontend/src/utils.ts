import { sourceNameOf } from '../../shared/arr-instances.js'
import { baseGroupKey, resultGroupKey, seasonTag } from '../../shared/ids.js'

import { wantedParts } from '../../shared/download-plan.js'
import { seasonPart } from '../../shared/season-parts.js'
import { seasonStatus, titleStatus, upgradeWanted } from '../../shared/season-status.js'
import type { GroupedCard, ResultItem } from './types.js'

/** Short explanation for a background Usenet sweep that is waiting on paused providers or Prowlarr indexers. */
export function usenetPauseText(
  paused: { provider: { label: string }; resume_in_seconds: number; rate_limited: boolean }[] | undefined,
): string | null {
  if (!paused?.length) return null
  const longest = Math.max(...paused.map(pause => pause.resume_in_seconds))
  const wait = longest < 90 ? `${longest}s` : `${Math.ceil(longest / 60)} min`
  const labels = paused.map(pause => pause.provider.label)
  // Any number of indexers can be paused at once; the sidebar has room for a few names.
  const shown = labels.length > 3 ? [...labels.slice(0, 2), `${labels.length - 2} more`] : labels
  const names = [shown.slice(0, -1).join(', '), shown[shown.length - 1]].filter(Boolean).join(' and ')
  const cause = paused.every(pause => pause.rate_limited) ? 'rate limiting' : 'not responding'
  return `${names} ${paused.length > 1 ? 'are' : 'is'} ${cause}. Resuming in about ${wait}.`
}

/** Display names for Usenet indexers, in lookup order. */
export const PROVIDER_LABEL: Record<string, string> = {
  animetosho: 'AnimeTosho',
  amenzb: 'AmeNZB',
  prowlarr: 'Prowlarr',
}

/** Deduplicated display names for a list of provider ids; empty when unknown. */
export function providerNames(providers: (string | undefined)[]): string[] {
  return [...new Set(providers)]
    .filter((provider): provider is string => Boolean(provider))
    .map(provider => PROVIDER_LABEL[provider] || provider)
}

/** An unknown replacement size makes the whole growth estimate unknown. */
export function addGrowth(total: number | null, change: number | null): number | null {
  return total === null || change === null ? null : total + change
}

/** Count only the local files the selected episodes replace. */
export function seasonGrowth(season: ResultItem): number | null {
  if (!season.releases.some(release => release.episode_selection))
    return (season.best_size || 0) - (season.local_size || 0)
  let growth = 0
  for (const part of wantedParts(season)) {
    const { release } = part.options[0]
    const local = release.episode_selection
      ? release.episode_selection.local_size
      : seasonPart(season, part.part)?.localSize
    if (!release.size || local === undefined) return null
    growth += release.size - local
  }
  return growth
}

/** Potential library growth if every upgradable season the user has not ignored used its targets. */
export function cardSizeDelta(group: GroupedCard): number | null {
  return group.seasons.reduce<number | null>(
    (total, season) => (upgradeWanted(seasonStatus(season)) ? addGrowth(total, seasonGrowth(season)) : total),
    0,
  )
}

/** Whether two lists hold the very same values (`Object.is`) in the same order. */
export const sameValues = (left: readonly unknown[], right: readonly unknown[]): boolean =>
  left.length === right.length && left.every((value, at) => Object.is(value, right[at]))

export function formatBytes(n: number): string {
  if (!n) return ''
  const sign = n < 0 ? '-' : ''
  let v = Math.abs(n)
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return sign + v.toFixed(v >= 100 || i === 0 ? 0 : 1) + ' ' + units[i]
}

export function sizeDelta(best: number, local: number): string {
  if (!best || !local) return ''
  const d = best - local
  if (!d) return ''
  return (d > 0 ? '+' : '') + formatBytes(d)
}

/**
 * Human-readable time remaining for a download. Returns an empty string when
 * there is no usable speed or nothing left to download.
 */
export function formatEta(remaining: number, speed: number): string {
  if (remaining <= 0 || speed <= 0) return ''
  const seconds = remaining / speed
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m ${s}s`
  return `${s}s`
}

export function seasonLabel(r: ResultItem): string {
  if (r.season) return seasonTag(r.season)
  // Season 0 is a Radarr movie.
  return 'Movie'
}

/** How release details name a season: a movie, a numbered season, or a release outside any season. */
export function detailsSeasonName(season: ResultItem): string {
  return season.arr === 'Radarr' || season.season === 0
    ? 'Movie'
    : typeof season.season === 'number'
      ? `Season ${season.season}`
      : 'Release'
}

export { resultGroupKey }

/**
 * Group flat scan results into one card per anime. Grouping uses the base
 * (season 1) AniList id so all seasons of one anime land on a single card,
 * even when each season maps to its own AniList entry.
 */
export function groupResults(results: ResultItem[]): GroupedCard[] {
  const map = new Map<number | string, Omit<GroupedCard, 'titleStatus'>>()
  for (const r of results) {
    const gid = resultGroupKey(r)
    if (!map.has(gid)) {
      const base = baseGroupKey(r)
      map.set(gid, {
        key: String(gid),
        title: r.title,
        arr: r.arr,
        source: sourceNameOf(r),
        image: r.image,
        banner: r.banner,
        url: r.url,
        notes: r.notes,
        anilist_id: base,
        arr_url: r.arr_url,
        seasons: [],
      })
    }
    map.get(gid)!.seasons.push(r)
  }

  return [...map.values()].map(g => {
    g.seasons.sort((a, b) => (a.season || 0) - (b.season || 0))
    // The card inherits its artwork from the first season result, but the
    // first season can have no AniList banner (or cover). Prefer the first
    // season that actually has one so the card still shows artwork.
    g.banner = g.seasons.find(s => s.banner)?.banner ?? g.banner
    g.image = g.seasons.find(s => s.image)?.image ?? g.image
    return { ...g, titleStatus: titleStatus(g.seasons) }
  })
}
