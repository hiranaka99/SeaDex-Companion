import { sourceNameOf } from '../../shared/arr-instances.js'
import { addToList } from '../../shared/maps.js'
import { baseGroupKey, resultGroupKey, seasonTag } from '../../shared/ids.js'
import type { AnyRelease } from '../../shared/contracts.js'
import { wantedParts } from '../../shared/download-plan.js'
import { releaseIdentity } from '../../shared/releases.js'
import { localBytes, seasonParts } from '../../shared/season-parts.js'
import { seasonStatus, titleStatus, upgradeWanted } from '../../shared/season-status.js'
import type { CardTitle, GroupedCard, Release, ResultItem } from './types.js'

export function usenetPauseText(
  paused: { provider: { label: string }; resume_in_seconds: number; rate_limited: boolean }[] | undefined,
): string | null {
  if (!paused?.length) return null
  const longest = Math.max(...paused.map(pause => pause.resume_in_seconds))
  const wait = longest < 90 ? `${longest}s` : `${Math.ceil(longest / 60)} min`
  const labels = paused.map(pause => pause.provider.label)
  const shown = labels.length > 3 ? [...labels.slice(0, 2), `${labels.length - 2} more`] : labels
  const names = [shown.slice(0, -1).join(', '), shown[shown.length - 1]].filter(Boolean).join(' and ')
  const cause = paused.every(pause => pause.rate_limited) ? 'rate limiting' : 'not responding'
  return `${names} ${paused.length > 1 ? 'are' : 'is'} ${cause}. Resuming in about ${wait}.`
}

export const PROVIDER_LABEL: Record<string, string> = {
  animetosho: 'AnimeTosho',
  amenzb: 'AmeNZB',
  prowlarr: 'Prowlarr',
}

export function providerNames(providers: (string | undefined)[]): string[] {
  return [...new Set(providers)]
    .filter((provider): provider is string => Boolean(provider))
    .map(provider => PROVIDER_LABEL[provider] || provider)
}

export function addGrowth(total: number | null, change: number | null): number | null {
  return total === null || change === null ? null : total + change
}

export function seasonGrowth(season: ResultItem): number | null {
  if (seasonParts(season).length < 2 && !season.releases.some(release => release.episode_selection))
    return (season.best_size || 0) - (season.local_size || 0)
  let growth = 0
  for (const part of wantedParts(season)) {
    const { release } = part.options[0]
    const local = localBytes(season, release)
    if (!release.size || local === undefined) return null
    growth += release.size - local
  }
  return growth
}

export function cardSizeDelta(group: GroupedCard): number | null {
  return group.seasons.reduce<number | null>(
    (total, season) => (upgradeWanted(seasonStatus(season)) ? addGrowth(total, seasonGrowth(season)) : total),
    0,
  )
}

export function perRelease<T>(derive: (release: AnyRelease) => T): (release: AnyRelease) => T {
  const kept = new WeakMap<AnyRelease, { value: T }>()
  return release => {
    let found = kept.get(release)
    if (!found) kept.set(release, (found = { value: derive(release) }))
    return found.value
  }
}

export const identityOf = perRelease(releaseIdentity)

/** Compares two values read from JSON. A field left undefined counts as absent. */
export function sameData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || typeof right !== 'object' || !left || !right) return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const [a, b] = [left, right] as Record<string, unknown>[]
  return (
    Object.keys(a).every(key => sameData(a[key], b[key])) &&
    Object.keys(b).every(key => key in a || b[key] === undefined)
  )
}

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
  return 'Movie'
}

export function detailsSeasonName(season: ResultItem): string {
  return season.arr === 'Radarr' || season.season === 0
    ? 'Movie'
    : typeof season.season === 'number'
      ? `Season ${season.season}`
      : 'Release'
}

/** The tags to show beside a release, without the "Best" one its SeaDex rank already says. */
export const releaseTags = (release: Release): string[] =>
  [...new Set([...(release.dual_audio ? ['Dual Audio'] : []), ...(release.tags || [])])].filter(
    tag => !(release.kind === 'best' && tag.trim().toLowerCase() === 'best'),
  )

const cards = new WeakMap<ResultItem, GroupedCard>()

function cardTitles(first: ResultItem, seasons: readonly ResultItem[]): CardTitle[] {
  const byTitle = new Map<string, ResultItem[]>([[first.library_key, []]])
  for (const season of seasons) addToList(byTitle, season.library_key, season)
  return [...byTitle.values()].map(own => ({
    title: own[0].title,
    source: sourceNameOf(own[0]),
    arr_url: own[0].arr_url,
    seasons: own,
  }))
}

export function groupResults(results: ResultItem[]): GroupedCard[] {
  const map = new Map<number | string, ResultItem[]>()
  for (const result of results) addToList(map, resultGroupKey(result), result)
  return [...map].map(([key, seasons]) => {
    const first = seasons[0]
    const previous = cards.get(first)
    seasons.sort((a, b) => (a.season || 0) - (b.season || 0))
    if (previous && sameValues(previous.seasons, seasons)) return previous
    const card = {
      key: String(key),
      title: first.title,
      arr: first.arr,
      source: sourceNameOf(first),
      image: seasons.find(s => s.image)?.image ?? first.image,
      banner: seasons.find(s => s.banner)?.banner ?? first.banner,
      anilist_id: baseGroupKey(first),
      arr_url: first.arr_url,
      seasons,
      titles: cardTitles(first, seasons),
      titleStatus: titleStatus(seasons),
    }
    cards.set(first, card)
    return card
  })
}

/** Shows the start of an element that was scrolled past, below whatever its scroll margin leaves room for. */
export function scrollBackTo(element: Element): void {
  const room = parseFloat(getComputedStyle(element).scrollMarginTop) || 0
  if (element.getBoundingClientRect().top < room) element.scrollIntoView({ block: 'start' })
}
