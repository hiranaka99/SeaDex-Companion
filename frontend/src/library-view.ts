import type { GroupedCard } from './types.js'
import { torrentPathNormalizer, wantedParts } from '../../shared/download-plan.js'
import { estimateDownloads, type EstimatableRelease } from '../../shared/download-estimate.js'
import type { LibraryFilters, LibraryStatusFilter } from './library-filters.js'
import type { StatusKind } from '../../shared/season-status.js'
import { latestReleaseChange } from './release-changes.js'
import { addGrowth, cardSizeDelta, seasonGrowth, seasonLabel } from './utils.js'
import { missingEpisodeCount } from './title-summary.js'

export interface LibraryTitle {
  group: GroupedCard
  missingEpisodes: boolean
  latestChange: number
  sizeDelta: number | null
  wantedPartCount: number
  growth: number | null
  torrents: ReadonlyMap<string, number | null>
  selections: readonly { release: EstimatableRelease; category: string }[]
  normalizePath: (path: string) => string
}

const TITLE_ORDER = new Intl.Collator(undefined, { sensitivity: 'base' })
const SIZE_TITLE_ORDER = new Intl.Collator()
const STATUS_RANK: Record<StatusKind, number> = { review: 0, upgrade: 1, partial: 2, missing: 3, best: 4, ignored: 5 }

const titlesByGroup = new WeakMap<GroupedCard, LibraryTitle>()

export function libraryTitles(groups: readonly GroupedCard[]): LibraryTitle[] {
  return groups.map(group => {
    const previous = titlesByGroup.get(group)
    if (previous) return previous
    const normalizePath = torrentPathNormalizer()
    let wantedPartCount = 0
    let growth: number | null = 0
    const selections: LibraryTitle['selections'][number][] = []
    for (const season of group.seasons) {
      const parts = wantedParts(season)
      if (!parts.length) continue
      wantedPartCount += parts.length
      growth = addGrowth(growth, seasonGrowth(season))
      for (const part of parts) selections.push({ release: part.options[0].release, category: '' })
    }
    const title = {
      group,
      missingEpisodes: missingEpisodeCount(group.seasons) > 0,
      latestChange: latestReleaseChange(group),
      sizeDelta: cardSizeDelta(group),
      wantedPartCount,
      growth,
      torrents: new Map(
        estimateDownloads(selections, normalizePath).torrents.map(torrent => [torrent.hash, torrent.bytes]),
      ),
      selections,
      normalizePath,
    }
    titlesByGroup.set(group, title)
    return title
  })
}

function compareChanges(a: number | null, b: number | null, reversed: boolean): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return reversed ? a - b : b - a
}

export function sortLibraryTitles(
  titles: readonly LibraryTitle[],
  { sort, reversed, unseen }: Pick<LibraryFilters, 'sort' | 'reversed' | 'unseen'>,
): LibraryTitle[] {
  const ordered = [...titles]
  if (unseen || sort === 'changed')
    return ordered.sort(
      (a, b) =>
        compareChanges(a.latestChange || null, b.latestChange || null, !unseen && reversed) ||
        TITLE_ORDER.compare(a.group.title, b.group.title),
    )
  if (sort === 'size')
    return ordered.sort(
      (a, b) =>
        compareChanges(a.sizeDelta, b.sizeDelta, reversed) || SIZE_TITLE_ORDER.compare(a.group.title, b.group.title),
    )
  if (sort === 'title')
    return ordered.sort((a, b) => (reversed ? -1 : 1) * TITLE_ORDER.compare(a.group.title, b.group.title))
  return ordered.sort(
    (a, b) =>
      STATUS_RANK[a.group.titleStatus.kind] - STATUS_RANK[b.group.titleStatus.kind] ||
      TITLE_ORDER.compare(a.group.title, b.group.title),
  )
}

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
  titles: LibraryTitle[]
  groups: GroupedCard[]
  statusCounts: Record<LibraryStatusFilter, number>
  episodeCount: number
  unseenTitles: LibraryTitle[]
}

export function libraryView(
  ordered: readonly LibraryTitle[],
  filters: Pick<LibraryFilters, 'search' | 'source' | 'statusFilter' | 'episodes' | 'unseen'>,
): LibraryView {
  const { source, statusFilter, episodes, unseen } = filters
  const query = filters.search.trim().toLowerCase()
  const view: LibraryView = {
    titles: [],
    groups: [],
    statusCounts: { '': 0, review: 0, upgrade: 0, partial: 0, missing: 0, best: 0, ignored: 0 },
    episodeCount: 0,
    unseenTitles: [],
  }
  for (const title of ordered) {
    const { group, missingEpisodes } = title
    if (source && !group.titles.some(title => title.source === source)) continue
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

export function libraryUpgradeSummary(titles: readonly LibraryTitle[]): {
  titles: number
  download: { bytes: number; unknown: number }
  growth: number | null
} {
  let withUpgrades = 0
  let growth: number | null = 0
  const owners = new Map<string, LibraryTitle[]>()
  for (const title of titles) {
    if (!title.wantedPartCount) continue
    withUpgrades++
    growth = addGrowth(growth, title.growth)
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
  if (shared.size) {
    const titlesSharing = [...shared]
    const selections = titlesSharing.flatMap(title => title.selections)
    for (const torrent of estimateDownloads(selections, titlesSharing[0].normalizePath).torrents)
      if (owners.get(torrent.hash)!.length > 1) sizes.set(torrent.hash, torrent.bytes)
  }
  let bytes = 0
  let unknown = 0
  for (const size of sizes.values())
    if (size === null) unknown++
    else bytes += size
  return { titles: withUpgrades, download: { bytes, unknown }, growth }
}
