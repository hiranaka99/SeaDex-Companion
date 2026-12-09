import type { GroupedCard, ResultItem } from './types.js'
import { torrentPathNormalizer, wantedParts } from '../../shared/download-plan.js'
import { estimateDownloads, type EstimatableRelease } from '../../shared/download-estimate.js'
import type { LibraryFilters, LibrarySort, LibraryStatusFilter } from './library-filters.js'
import type { StatusKind } from '../../shared/season-status.js'
import { latestReleaseChange } from './release-changes.js'
import { cardSizeDelta, seasonLabel } from './utils.js'
import { missingEpisodeCount } from './title-summary.js'

/** A library title with what filtering, sorting and the summary line read, worked out once per results change. */
export interface LibraryTitle {
  group: GroupedCard
  /** Some season lacks episodes the library should hold. */
  missingEpisodes: boolean
  /** When the newest unseen release change was detected, in milliseconds; 0 without one. */
  latestChange: number
  /** How much the title's upgrades change its size on disk, as its card shows it. */
  sizeDelta: number
  /** Wanted parts across the title's seasons: what Bulk download would fetch. */
  wantedPartCount: number
  /** How much the library grows once the wanted upgrades replace the current files. */
  growth: number
  /** Bytes per torrent hash of the default release of each wanted part, or null where the size is unknown. */
  torrents: ReadonlyMap<string, number | null>
  /** The default release of each wanted part, kept to size a torrent shared with other titles. */
  selections: readonly { release: EstimatableRelease; category: string }[]
  /** Normalizes torrent paths; shared by the titles worked out together and already holding their file names. */
  normalizePath: (path: string) => string
}

const TITLE_ORDER = new Intl.Collator(undefined, { sensitivity: 'base' })
const SIZE_TITLE_ORDER = new Intl.Collator()
const STATUS_RANK: Record<StatusKind, number> = { review: 0, upgrade: 1, partial: 2, missing: 3, best: 4 }

/** The library's titles with their metadata; call it once whenever the grouped results change. */
export function libraryTitles(groups: readonly GroupedCard[]): LibraryTitle[] {
  // One normalizer for every title, so sizing a torrent several titles share meets only file names it already knows.
  const normalizePath = torrentPathNormalizer()
  return groups.map(group => {
    let wantedPartCount = 0
    let growth = 0
    const selections: LibraryTitle['selections'][number][] = []
    for (const season of group.seasons) {
      const parts = wantedParts(season)
      if (!parts.length) continue
      wantedPartCount += parts.length
      // The library's size is known per season, not per part, so a season with an ignored part counts whole.
      growth += seasonGrowth(season)
      for (const part of parts) if (part.options[0]) selections.push({ release: part.options[0].release, category: '' })
    }
    return {
      group,
      missingEpisodes: missingEpisodeCount(group.seasons) > 0,
      latestChange: latestReleaseChange(group),
      sizeDelta: cardSizeDelta(group),
      wantedPartCount,
      growth,
      torrents: new Map(
        estimateDownloads(selections, [], normalizePath).torrents.map(torrent => [torrent.hash, torrent.bytes]),
      ),
      selections,
      normalizePath,
    }
  })
}

const seasonGrowth = (season: ResultItem) => (season.best_size || 0) - (season.local_size || 0)

/**
 * The titles in the chosen order. Unseen changes always lists the latest change first. Filtering keeps this order,
 * so it only needs sorting again when the titles or the sort change.
 */
export function sortLibraryTitles(titles: readonly LibraryTitle[], sort: LibrarySort, unseen: boolean): LibraryTitle[] {
  const ordered = [...titles]
  if (unseen || sort === 'changed')
    return ordered.sort((a, b) => b.latestChange - a.latestChange || TITLE_ORDER.compare(a.group.title, b.group.title))
  if (sort === 'size')
    return ordered.sort(
      (a, b) => Math.abs(b.sizeDelta) - Math.abs(a.sizeDelta) || SIZE_TITLE_ORDER.compare(a.group.title, b.group.title),
    )
  return ordered.sort(
    (a, b) =>
      (sort === 'title' ? 0 : STATUS_RANK[a.group.titleStatus.kind] - STATUS_RANK[b.group.titleStatus.kind]) ||
      TITLE_ORDER.compare(a.group.title, b.group.title),
  )
}

// Lowercased search text, built the first time a search reads a title and kept as long as its grouped results.
const searchTexts = new WeakMap<GroupedCard, string>()

function searchText(group: GroupedCard): string {
  let text = searchTexts.get(group)
  if (text === undefined) {
    text =
      `${group.title} ${group.seasons.map(season => `${season.title} ${season.best_group || ''} ${season.have.join(' ')} ${seasonLabel(season)}`).join(' ')}`.toLowerCase()
    searchTexts.set(group, text)
  }
  return text
}

export interface LibraryView {
  /** The titles every filter keeps, in the sorted order. */
  titles: LibraryTitle[]
  groups: GroupedCard[]
  /** Titles per status within the source, the search and both toggles; `''` counts them all. */
  statusCounts: Record<LibraryStatusFilter, number>
  /** Titles with episodes missing within every other filter. */
  episodeCount: number
  /** Titles with unseen changes within every other filter. */
  unseenTitles: LibraryTitle[]
}

/**
 * Filters the sorted titles and counts what each filter would show, in one pass. Each toggle counts within the chosen
 * status and the other toggle; the status counts honour both toggles.
 */
export function libraryView(
  ordered: readonly LibraryTitle[],
  filters: Pick<LibraryFilters, 'search' | 'source' | 'statusFilter' | 'episodes' | 'unseen'>,
): LibraryView {
  const { source, statusFilter, episodes, unseen } = filters
  const query = filters.search.trim().toLowerCase()
  const view: LibraryView = {
    titles: [],
    groups: [],
    statusCounts: { '': 0, review: 0, upgrade: 0, partial: 0, missing: 0, best: 0 },
    episodeCount: 0,
    unseenTitles: [],
  }
  for (const title of ordered) {
    const { group, missingEpisodes } = title
    if (source && group.source !== source) continue
    if (query && !searchText(group).includes(query)) continue
    const status = group.titleStatus
    const matchesStatus =
      !statusFilter || (statusFilter === 'upgrade' ? status.upgradeAvailable : status.kind === statusFilter)
    const changed = title.latestChange > 0
    if (matchesStatus && missingEpisodes && (!unseen || changed)) view.episodeCount++
    if (matchesStatus && changed && (!episodes || missingEpisodes)) view.unseenTitles.push(title)
    if ((episodes && !missingEpisodes) || (unseen && !changed)) continue
    view.statusCounts['']++
    if (status.kind !== 'upgrade') view.statusCounts[status.kind]++
    if (status.upgradeAvailable) view.statusCounts.upgrade++
    if (!matchesStatus) continue
    view.titles.push(title)
    view.groups.push(group)
  }
  return view
}

/**
 * The library summary line: what Bulk download would do for these titles. Like bulk review it counts wanted parts
 * only, so a title whose remaining parts are all ignored is not counted. Each torrent counts once, from the sizes
 * worked out with the titles; only a torrent several of these titles fetch is sized again, together.
 */
export function libraryUpgradeSummary(titles: readonly LibraryTitle[]): {
  titles: number
  download: { bytes: number; unknown: number }
  growth: number
} {
  let withUpgrades = 0
  let growth = 0
  const owners = new Map<string, LibraryTitle[]>()
  for (const title of titles) {
    if (!title.wantedPartCount) continue
    withUpgrades++
    growth += title.growth
    for (const hash of title.torrents.keys()) {
      const holders = owners.get(hash)
      if (holders) holders.push(title)
      else owners.set(hash, [title])
    }
  }
  const sizes = new Map<string, number | null>()
  const shared = new Set<LibraryTitle>()
  for (const [hash, holders] of owners)
    if (holders.length === 1) sizes.set(hash, holders[0].torrents.get(hash)!)
    else for (const holder of holders) shared.add(holder)
  // Titles fetching other files of the same torrent add up to the union of those files.
  if (shared.size) {
    const titlesSharing = [...shared]
    const selections = titlesSharing.flatMap(title => title.selections)
    for (const torrent of estimateDownloads(selections, [], titlesSharing[0].normalizePath).torrents)
      if (owners.get(torrent.hash)!.length > 1) sizes.set(torrent.hash, torrent.bytes)
  }
  let bytes = 0
  let unknown = 0
  for (const size of sizes.values())
    if (size === null) unknown++
    else bytes += size
  return { titles: withUpgrades, download: { bytes, unknown }, growth }
}
