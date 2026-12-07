import { checkCatalogFreshness, loadCatalogPage, readFreshness, type CatalogFreshness } from './catalog-client.js'
import { scanRequests } from './http.js'
import { log } from './logging.js'
import { errorMessage } from '../shared/errors.js'
import { byLabelledEpisode, labelledEpisodes, type LabelledEpisode } from './episode-map.js'
import type { JsonObject, ReleaseCandidate, SeaDexEntry } from './types.js'
import { normalizeInfoHash } from '../shared/ids.js'
import { groupKey } from '../shared/season-parts.js'
import { filesSourceId } from './source-files.js'
import { forEachBounded } from './concurrency.js'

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

/**
 * Whether two episodes as file names give them may be one: the same number, labelled with the same season or either
 * without a label, as nothing says an unlabelled episode is of another season than a labelled one.
 */
const mayBeOneEpisode = (left: LabelledEpisode, right: LabelledEpisode): boolean =>
  left.episode === right.episode && (left.season === right.season || left.season === null || right.season === null)

/**
 * Groups upload an entry either as one batched torrent or as several complementary torrents (per-episode uploads or
 * partial batches). The releases of one SeaDex entry from the same group and tracker whose episodes, as their file
 * names give them with their season labels, do not overlap are merged into one release, so downloading it queues every
 * torrent of it. Overlapping uploads (re-releases of the same episodes under new hashes) stay separate, so the pick
 * chooses one of them, as do uploads whose episodes cannot be read. An unlabelled episode overlaps a labelled one of
 * the same number, as either upload may be the other re-released.
 */
export function mergeComplementaryCandidates(candidates: ReleaseCandidate[]): ReleaseCandidate[] {
  const sets = new Map<string, Array<{ members: ReleaseCandidate[]; coverage: LabelledEpisode[] }>>()
  const first = new Map<ReleaseCandidate, LabelledEpisode | undefined>()
  for (const candidate of candidates) {
    const key = `${groupKey(candidate.releaseGroup)}\0${String(candidate.tracker || '')
      .trim()
      .toLowerCase()}`
    const episodes = labelledEpisodes(candidate)
    first.set(candidate, episodes[0])
    const groupSets = sets.get(key) || []
    // Without episode coverage, separate uploads may be alternate full batches.
    let target = episodes.length
      ? groupSets.find(
          set =>
            set.coverage.length > 0 &&
            !episodes.some(episode => set.coverage.some(held => mayBeOneEpisode(held, episode))),
        )
      : undefined
    if (!target) {
      target = { members: [], coverage: [] }
      groupSets.push(target)
      sets.set(key, groupSets)
    }
    target.members.push(candidate)
    target.coverage.push(...episodes)
  }
  const merged: ReleaseCandidate[] = []
  for (const groupSets of sets.values()) {
    for (const set of groupSets) {
      if (set.members.length === 1) {
        merged.push(set.members[0])
        continue
      }
      // Members are merged in the order of their first episodes; an upload without one comes last.
      const members = [...set.members].sort((left, right) => {
        const [leftFirst, rightFirst] = [first.get(left), first.get(right)]
        if (!leftFirst || !rightFirst) return Number(!leftFirst) - Number(!rightFirst)
        return byLabelledEpisode(leftFirst, rightFirst)
      })
      merged.push({
        ...members[0],
        size: members.reduce((sum, member) => sum + (member.size || 0), 0),
        file_count: members.reduce((sum, member) => sum + (member.file_count || 0), 0),
        info_hashes: members.flatMap(member => member.info_hashes),
        private_sources: members.flatMap(member => member.private_sources || []),
        source_files: members.flatMap(member => member.source_files || []),
        torrent_files: members.flatMap(member => member.torrent_files || []),
        is_best: members.some(member => member.is_best),
      })
    }
  }
  return merged
}

/**
 * One torrent of a SeaDex entry as a release, with every file SeaDex lists for it. The release's fields share the one
 * list of files, which is never changed once listed.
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
    tracker: torrent.tracker,
    ...(page ? { tracker_url: page } : {}),
    quality: guessQuality(files.map(file => file.name).join(' ')),
    tags: torrent.tags || [],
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
          length: Number(file.length || 0),
        })),
      ),
    ),
  }))
}

/** The freshness of each downloaded catalog, as its pages gave it, which a later freshness check is compared with. */
const catalogFreshness = new WeakMap<Map<number, SeaDexEntry>, CatalogFreshness>()

/**
 * Whether SeaDex still has the catalog `previous` was downloaded as: its latest entry update and its entry count are
 * unchanged. A catalog whose pages did not give them, or a check that fails, is never taken as current.
 */
async function stillCurrent(previous: Map<number, SeaDexEntry>, check: typeof checkCatalogFreshness): Promise<boolean> {
  const held = catalogFreshness.get(previous)
  if (!held) return false
  try {
    const current = await check()
    if (current.updated === held.updated && current.count === held.count) {
      log('INFO', `SeaDex catalog unchanged since it was loaded (${held.count} entries); reusing it`)
      return true
    }
    return false
  } catch (error) {
    // Only the scan's own cancellation stops the scan; any other failure downloads the catalog as before.
    scanRequests.getStore()?.throwIfAborted()
    log('WARNING', `SeaDex catalog freshness could not be checked (${errorMessage(error)}); downloading it`)
    return false
  }
}

/**
 * SeaDex's catalog of best releases by AniList ID. Given `previous`, a catalog this downloaded before, it first asks
 * SeaDex whether that catalog is still current and answers it unchanged if so, instead of downloading every page.
 */
export async function seadexBest(
  dependencies: {
    loadPage?: typeof loadCatalogPage
    checkFreshness?: typeof checkCatalogFreshness
    previous?: Map<number, SeaDexEntry>
  } = {},
): Promise<Map<number, SeaDexEntry>> {
  const loadPage = dependencies.loadPage ?? loadCatalogPage
  const { previous } = dependencies
  if (previous && (await stillCurrent(previous, dependencies.checkFreshness ?? checkCatalogFreshness))) return previous
  // The first page gives the page count; the others load at once and are read back in page order, so the catalog
  // is the one loading them one after another gives.
  const first = await loadPage(1)
  const pages: ListedEntry[][] = [readPage(first)]
  const rest = Array.from({ length: Math.max(0, Number(first.totalPages) - 1) }, (_, index) => index + 2)
  await forEachBounded(rest, PAGE_CONCURRENCY, async (page, index) => {
    pages[index + 1] = readPage(await loadPage(page))
  })
  const listings = pages.flat()
  // The latest update among the entries the pages listed, as they were read: an entry updated during the download
  // after its page was read keeps its earlier time here, so the next freshness check sees the change.
  const freshness = listings.every(listed => listed.updated)
    ? readFreshness(
        listings.reduce((latest, listed) => (listed.updated > latest ? listed.updated : latest), ''),
        first.totalItems,
      )
    : undefined
  const best = new Map<number, SeaDexEntry>()
  if (freshness) catalogFreshness.set(best, freshness)
  for (const listed of listings) {
    // An entry SeaDex lists no torrent for (a filler or placeholder page) is kept with no releases, so the scan
    // marks its season uncovered with the page's link instead of not listed at all.
    let entry = best.get(listed.alid)
    if (!entry) {
      entry = { url: `https://seadex.moe/${listed.alid}/`, notes: listed.notes, releases: [] }
      best.set(listed.alid, entry)
    }
    for (const release of listed.releases) entry.releases.push(release)
  }
  // Once per entry, so uploads labelled with different seasons are complementary too.
  for (const entry of best.values())
    if (entry.releases.length > 1) entry.releases = mergeComplementaryCandidates(entry.releases)
  return best
}
