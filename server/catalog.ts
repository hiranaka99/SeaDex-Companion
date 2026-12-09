import {
  checkCatalogFreshness,
  loadCatalogPage,
  readFreshness,
  type CatalogFreshness,
  type CollectionFreshness,
} from './catalog-client.js'
import { scanRequests } from './http.js'
import { log } from './logging.js'
import { errorMessage } from '../shared/errors.js'
import { byLabelledEpisode, labelledEpisodes, type LabelledEpisode } from './episode-map.js'
import type { JsonObject, ReleaseCandidate, SeaDexEntry } from './types.js'
import { normalizeInfoHash } from '../shared/ids.js'
import { isDownloadable } from '../shared/download-plan.js'
import { trackerKey } from '../shared/send-routes.js'
import { groupKey } from '../shared/season-parts.js'
import { filesSourceId } from './source-files.js'
import { forEachBounded } from './concurrency.js'
import { addToList, getOrCreate } from '../shared/maps.js'
import { strings } from '../shared/guards.js'

/** Trackers SeaDex links with a site-relative path instead of a full address. */
const TRACKER_ORIGINS: Record<string, string> = { AB: 'https://animebytes.tv' }

/** The release's page on its tracker as an absolute web address, or undefined when SeaDex gives none. */
export function trackerPage(torrent: JsonObject): string | undefined {
  const url = String(torrent.url || '').trim()
  if (!url) return undefined
  try {
    const origin = TRACKER_ORIGINS[String(torrent.tracker || '')]
    const page = origin ? new URL(url, origin) : new URL(url)
    return page.protocol === 'https:' || page.protocol === 'http:' ? page.href : undefined
  } catch {
    return undefined
  }
}

export function guessQuality(filename: string): string {
  const resolution = filename.match(/(2160p|1080p|720p)/i)?.[1] || '?'
  const source = filename.match(/(Blu-ray|Web-DL|WebRip|BD-Remux)/i)?.[1] || ''
  return `${resolution} ${source}`.trim()
}

/** Reads a release's episodes as its file names give them, each with its season label. */
type EpisodeReader = typeof labelledEpisodes

/**
 * The uploads of one group on one tracker, in the order of each group's first upload: only uploads of one such group
 * may be complementary.
 */
function uploadGroups(candidates: ReleaseCandidate[]): ReleaseCandidate[][] {
  const groups = new Map<string, ReleaseCandidate[]>()
  for (const candidate of candidates) {
    const key = `${groupKey(candidate.releaseGroup)}\0${trackerKey(candidate.tracker)}`
    addToList(groups, key, candidate)
  }
  return [...groups.values()]
}

/** Uploads merged into one release, with every episode they hold: each number with the season labels it has. */
interface MergeSet {
  members: ReleaseCandidate[]
  coverage: Map<number, Set<number | null>>
}

/**
 * Whether an episode as file names give it may be one the set holds: the same number, labelled with the same season
 * or either without a label, as nothing says an unlabelled episode is of another season than a labelled one.
 */
function holds(set: MergeSet, episode: LabelledEpisode): boolean {
  const seasons = set.coverage.get(episode.episode)
  return seasons !== undefined && (episode.season === null || seasons.has(episode.season) || seasons.has(null))
}

/** The releases of one group's uploads on one tracker, merging the complementary ones (see below). */
function mergeGroup(uploads: ReleaseCandidate[], readEpisodes: EpisodeReader): ReleaseCandidate[] {
  if (uploads.length === 1) return uploads
  const sets: MergeSet[] = []
  const first = new Map<ReleaseCandidate, LabelledEpisode | undefined>()
  for (const candidate of uploads) {
    const episodes = readEpisodes(candidate)
    first.set(candidate, episodes[0])
    // Without episode coverage, separate uploads may be alternate full batches.
    let target = episodes.length
      ? sets.find(set => set.coverage.size > 0 && !episodes.some(episode => holds(set, episode)))
      : undefined
    if (!target) {
      target = { members: [], coverage: new Map() }
      sets.push(target)
    }
    target.members.push(candidate)
    for (const episode of episodes) getOrCreate(target.coverage, episode.episode, () => new Set()).add(episode.season)
  }
  return sets.map(set => {
    if (set.members.length === 1) return set.members[0]
    // Members are merged in the order of their first episodes; an upload without one comes last.
    const members = [...set.members].sort((left, right) => {
      const [leftFirst, rightFirst] = [first.get(left), first.get(right)]
      if (!leftFirst || !rightFirst) return Number(!leftFirst) - Number(!rightFirst)
      return byLabelledEpisode(leftFirst, rightFirst)
    })
    return {
      ...members[0],
      size: members.reduce((sum, member) => sum + (member.size || 0), 0),
      file_count: members.reduce((sum, member) => sum + (member.file_count || 0), 0),
      info_hashes: members.flatMap(member => member.info_hashes),
      private_sources: members.flatMap(member => member.private_sources || []),
      source_files: members.flatMap(member => member.source_files || []),
      torrent_files: members.flatMap(member => member.torrent_files || []),
      is_best: members.some(member => member.is_best),
    }
  })
}

/**
 * Groups upload an entry either as one batched torrent or as several complementary torrents (per-episode uploads or
 * partial batches). The releases of one SeaDex entry from the same group and tracker whose episodes, as their file
 * names give them with their season labels, do not overlap are merged into one release, so downloading it queues every
 * torrent of it. Overlapping uploads (re-releases of the same episodes under new hashes) stay separate, so the pick
 * chooses one of them, as do uploads whose episodes cannot be read. An unlabelled episode overlaps a labelled one of
 * the same number, as either upload may be the other re-released. The file names of a group's only upload on a
 * tracker are not read.
 */
export function mergeComplementaryCandidates(
  candidates: ReleaseCandidate[],
  readEpisodes: EpisodeReader = labelledEpisodes,
): ReleaseCandidate[] {
  return uploadGroups(candidates).flatMap(uploads => mergeGroup(uploads, readEpisodes))
}

/**
 * One torrent of a SeaDex entry as a release, with every file SeaDex lists for it. The release's fields share the one
 * list of files, which is never changed once listed. Its tracker, tags and file sizes are of the type the results file
 * reads them as, since a scan's results are never decoded.
 */
function torrentRelease(torrent: JsonObject, files: { name: string; length: number }[]): ReleaseCandidate {
  const hash = String(torrent.infoHash || '')
  const page = trackerPage(torrent)
  // SeaDex withholds a private tracker's info hash ("<redacted>") but still lists the torrent's files.
  const privateSource =
    !normalizeInfoHash(hash) && files.length && files.every(file => file.name && Number.isSafeInteger(file.length))
      ? { id: filesSourceId(files), ...(page ? { page } : {}), files }
      : undefined
  return {
    releaseGroup: torrent.releaseGroup,
    tracker: typeof torrent.tracker === 'string' ? torrent.tracker : '',
    ...(page ? { tracker_url: page } : {}),
    quality: guessQuality(files.map(file => file.name).join(' ')),
    tags: strings(torrent.tags),
    dual_audio: Boolean(torrent.dualAudio),
    size: files.reduce((sum, file) => sum + (file.length || 0), 0),
    file_count: files.length,
    info_hashes: hash ? [hash] : [],
    ...(privateSource ? { private_sources: [privateSource] } : {}),
    is_best: Boolean(torrent.isBest),
    source_files: files,
    torrent_files: hash ? [{ hash: hash.toLowerCase(), files }] : [],
  }
}

/** Catalog pages loaded at once after the first. */
const PAGE_CONCURRENCY = 4

/** One listing of a SeaDex page: an entry with the releases of its torrents. */
interface ListedEntry {
  alid: number
  notes: string
  /** When SeaDex last updated the entry, as PocketBase gives it; empty when the page does not say. */
  updated: string
  releases: ReleaseCandidate[]
}

/** A listed file's size in bytes, as SeaDex gives it; 0 when it gives none, or no finite number. */
function fileLength(value: unknown): number {
  const length = Number(value || 0)
  return Number.isFinite(length) ? length : 0
}

/** The entries of one catalog page, in its order, so the page's raw answer can be let go once read. */
function readPage(data: JsonObject): ListedEntry[] {
  return (data.items as JsonObject[]).map(item => ({
    alid: Number(item.alID),
    notes: item.notes || '',
    updated: typeof item.updated === 'string' ? item.updated : '',
    releases: ((item.expand?.trs || []) as JsonObject[]).map(torrent =>
      torrentRelease(
        torrent,
        (torrent.files || []).map((file: JsonObject) => ({
          name: String(file.name || ''),
          length: fileLength(file.length),
        })),
      ),
    ),
  }))
}

/** The freshness of each downloaded catalog, as its pages gave it, which a later freshness check is compared with. */
const catalogFreshness = new WeakMap<Map<number, SeaDexEntry>, CatalogFreshness>()

/**
 * SeaDex's freshness now: the torrents', and the entries' too when `withEntries`, asked at once. Undefined when
 * either check fails, which never fails the scan: the catalog is downloaded and is not taken as current next time.
 */
async function currentFreshness(
  check: typeof checkCatalogFreshness,
  withEntries: boolean,
): Promise<{ entries?: CollectionFreshness; torrents: CollectionFreshness } | undefined> {
  try {
    const [entries, torrents] = await Promise.all([withEntries ? check('entries') : undefined, check('torrents')])
    return { entries, torrents }
  } catch (error) {
    // Only the scan's own cancellation stops the scan; any other failure downloads the catalog as before.
    scanRequests.getStore()?.throwIfAborted()
    log('WARNING', `SeaDex catalog freshness could not be checked (${errorMessage(error)}); downloading it`)
    return undefined
  }
}

const sameFreshness = (left: CollectionFreshness | undefined, right: CollectionFreshness) =>
  left?.updated === right.updated && left.count === right.count

/** The uploads of a catalog entry no title has read yet, which reading its releases merges. */
const unmerged = new WeakMap<SeaDexEntry, ReleaseCandidate[]>()

/**
 * A SeaDex entry whose complementary uploads are merged the first time its releases are read, once, so the entries no
 * library title reads (most of the catalog) are never merged. `releases` is an enumerable getter until then: anything
 * that reads every property of the entry (serializing it, spreading or cloning it) merges it as a read does.
 */
function listedEntry(
  url: string,
  notes: string,
  uploads: ReleaseCandidate[],
  readEpisodes: EpisodeReader,
): SeaDexEntry {
  const entry = { url, notes } as SeaDexEntry
  const settle = (releases: ReleaseCandidate[]): ReleaseCandidate[] => {
    unmerged.delete(entry)
    Object.defineProperty(entry, 'releases', { value: releases, writable: true, enumerable: true, configurable: true })
    return releases
  }
  Object.defineProperty(entry, 'releases', {
    get: () => settle(mergeComplementaryCandidates(uploads, readEpisodes)),
    set: settle,
    enumerable: true,
    configurable: true,
  })
  unmerged.set(entry, uploads)
  return entry
}

/**
 * The trackers, as trackers are matched (`trackerKey`), of an entry's releases without a public info hash: those of
 * its merged releases. A merged release is public when any of its uploads is, so the entry is merged to tell only when
 * one group's uploads on one tracker are some public and some not.
 */
export function privateTrackers(entry: SeaDexEntry): string[] {
  const uploads = unmerged.get(entry)
  const releases =
    uploads && uploadGroups(uploads).every(group => group.every(isDownloadable) || !group.some(isDownloadable))
      ? uploads
      : entry.releases
  return [
    ...new Set(releases.filter(release => !isDownloadable(release)).map(release => trackerKey(release.tracker))),
  ].filter(Boolean)
}

/**
 * SeaDex's catalog of best releases by AniList ID. Given `previous`, a catalog this downloaded before, it first asks
 * SeaDex whether that catalog is still current (its entries and its torrents unchanged) and answers it unchanged if
 * so, instead of downloading every page. Freshness is only asked of the SeaDex the pages come from: a catalog read
 * from given pages (`loadPage`) is checked only with a given `checkFreshness`.
 */
export async function seadexBest(
  dependencies: {
    loadPage?: typeof loadCatalogPage
    labelledEpisodes?: EpisodeReader
    checkFreshness?: typeof checkCatalogFreshness
    previous?: Map<number, SeaDexEntry>
  } = {},
): Promise<Map<number, SeaDexEntry>> {
  const loadPage = dependencies.loadPage ?? loadCatalogPage
  const check = dependencies.checkFreshness ?? (dependencies.loadPage ? undefined : checkCatalogFreshness)
  const held = dependencies.previous && catalogFreshness.get(dependencies.previous)
  // Asked before any page is read, so a torrent changed during the download is seen by the next check. The entries
  // are only asked to compare with a held catalog: a download takes theirs from its pages.
  const current = check ? await currentFreshness(check, Boolean(held)) : undefined
  if (
    held &&
    current &&
    sameFreshness(current.entries, held.entries) &&
    sameFreshness(current.torrents, held.torrents)
  ) {
    log('INFO', `SeaDex catalog unchanged since it was loaded (${held.entries.count} entries); reusing it`)
    return dependencies.previous!
  }
  // The first page gives the page count; the others load at once and are read back in page order, so the catalog
  // is the one loading them one after another gives.
  const first = await loadPage(1)
  const pages: ListedEntry[][] = [readPage(first)]
  const rest = Array.from({ length: Math.max(0, Number(first.totalPages) - 1) }, (_, index) => index + 2)
  await forEachBounded(rest, PAGE_CONCURRENCY, async (page, index) => {
    pages[index + 1] = readPage(await loadPage(page))
  })
  const entries = pages.flat()
  // The latest update among the entries the pages listed, as they were read: an entry updated during the download
  // after its page was read keeps its earlier time here, so the next freshness check sees the change.
  const entryFreshness = entries.every(listed => listed.updated)
    ? readFreshness(
        entries.reduce((latest, listed) => (listed.updated > latest ? listed.updated : latest), ''),
        first.totalItems,
      )
    : undefined
  const freshness: CatalogFreshness | undefined =
    entryFreshness && current ? { entries: entryFreshness, torrents: current.torrents } : undefined
  const listings = new Map<number, { notes: string; uploads: ReleaseCandidate[] }>()
  for (const listed of entries) {
    // An entry SeaDex lists no torrent for (a filler or placeholder page) is kept with no releases, so the scan
    // marks its season uncovered with the page's link instead of not listed at all.
    let listing = listings.get(listed.alid)
    if (!listing) {
      listing = { notes: listed.notes, uploads: [] }
      listings.set(listed.alid, listing)
    }
    for (const release of listed.releases) listing.uploads.push(release)
  }
  // Once per entry, so uploads labelled with different seasons are complementary too.
  const readEpisodes = dependencies.labelledEpisodes ?? labelledEpisodes
  const best = new Map<number, SeaDexEntry>()
  if (freshness) catalogFreshness.set(best, freshness)
  for (const [alid, { notes, uploads }] of listings)
    best.set(alid, listedEntry(`https://seadex.moe/${alid}/`, notes, uploads, readEpisodes))
  return best
}
