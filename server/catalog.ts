import { loadCatalogPage } from './catalog-client.js'
import {
  hasUnlabelledEpisodes,
  labelledEpisodes,
  listedEpisodes,
  numberedSeasons,
  seasonFiles,
  type LabelledEpisode,
} from './season-scope.js'
import type { JsonObject, ReleaseCandidate, SeaDexEntry } from './types.js'
import { normalizeInfoHash } from '../shared/ids.js'
import { filesSourceId } from './source-files.js'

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
 * Groups upload a season either as one batched torrent or as multiple
 * complementary torrents (per-episode uploads or partial batches). Complementary
 * uploads from the same group and tracker — ones whose episode coverage does not
 * overlap — are merged into a single candidate so downloading the group queues
 * the entire season. Overlapping uploads (re-releases of the same episodes under
 * new hashes) stay separate so pickBest can choose one torrent.
 *
 * `episodesOf` reads an upload's episodes, in order: by default their numbers alone, as within one season's listing.
 */
export function mergeComplementaryCandidates(
  candidates: ReleaseCandidate[],
  episodesOf: (release: ReleaseCandidate) => LabelledEpisode[] = release =>
    listedEpisodes(release).map(episode => ({ season: null, episode })),
): ReleaseCandidate[] {
  const sets = new Map<string, Array<{ members: ReleaseCandidate[]; coverage: Set<string> }>>()
  const first = new Map<ReleaseCandidate, LabelledEpisode | undefined>()
  for (const candidate of candidates) {
    const key = `${candidate.releaseGroup.trim().toLowerCase()}\0${String(candidate.tracker || '')
      .trim()
      .toLowerCase()}`
    const listed = episodesOf(candidate)
    first.set(candidate, listed[0])
    const episodes = listed.map(episode => `${episode.season}:${episode.episode}`)
    const groupSets = sets.get(key) || []
    // Without episode coverage, separate uploads may be alternate full batches.
    let target = episodes.length
      ? groupSets.find(set => set.coverage.size > 0 && !episodes.some(episode => set.coverage.has(episode)))
      : undefined
    if (!target) {
      target = { members: [], coverage: new Set<string>() }
      groupSets.push(target)
      sets.set(key, groupSets)
    }
    target.members.push(candidate)
    for (const episode of episodes) target.coverage.add(episode)
  }
  // Members are merged in the order of their first episodes; an upload without one comes last.
  const position = (release: ReleaseCandidate): [number, number] => {
    const episode = first.get(release)
    return episode ? [episode.season ?? -1, episode.episode] : [Infinity, Infinity]
  }
  const merged: ReleaseCandidate[] = []
  for (const groupSets of sets.values()) {
    for (const set of groupSets) {
      if (set.members.length === 1) {
        merged.push(set.members[0])
        continue
      }
      const members = [...set.members].sort((left, right) => {
        const [leftSeason, leftEpisode] = position(left)
        const [rightSeason, rightEpisode] = position(right)
        return leftSeason - rightSeason || leftEpisode - rightEpisode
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

/** One torrent of a SeaDex entry as a release, with every file SeaDex lists for it. */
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
    source_files: files.map(file => ({ ...file })),
    torrent_files: hash ? [{ hash: hash.toLowerCase(), files: files.map(file => ({ ...file })) }] : [],
  }
}

export async function seadexBest(
  dependencies: { loadPage?: typeof loadCatalogPage } = {},
): Promise<Map<number, SeaDexEntry>> {
  const loadPage = dependencies.loadPage ?? loadCatalogPage
  const best = new Map<number, SeaDexEntry>()
  let page = 1
  while (true) {
    const data = await loadPage(page)
    for (const item of data.items as JsonObject[]) {
      const alid = Number(item.alID)
      const torrents = item.expand?.trs || []
      if (!best.has(alid))
        best.set(alid, { url: `https://seadex.moe/${alid}/`, notes: item.notes || '-', releases: [], seasons: {} })
      const entry = best.get(alid)!
      // Keep filler/placeholder pages even when SeaDex has no torrents. The
      // scanner can then mark the mapped season as uncovered (with its page
      // link) instead of incorrectly claiming that it is not listed at all.
      if (!torrents.length) continue
      const torrentInfos: Array<[JsonObject, { name: string; length: number }[], Set<number>]> = []
      const entrySeasons = new Set<number>()
      for (const torrent of torrents) {
        const files = (torrent.files || []).map((file: JsonObject) => ({
          name: String(file.name || ''),
          length: Number(file.length || 0),
        }))
        const seasons = numberedSeasons(files)
        for (const season of seasons) entrySeasons.add(season)
        torrentInfos.push([torrent, files, seasons])
      }
      const regularSeasons = [...entrySeasons].filter(season => season > 0)
      for (const [torrent, allFiles, detectedSeasons] of torrentInfos) {
        // A batch whose only label is `S00Exx` on its specials numbers its regular episodes without one. Those
        // belong to the seasons the entry's other torrents label, as the episodes of a torrent without any label do.
        const specialsLabelled =
          detectedSeasons.size === 1 &&
          detectedSeasons.has(0) &&
          regularSeasons.length > 0 &&
          hasUnlabelledEpisodes(allFiles)
        const seasons = specialsLabelled
          ? new Set([0, ...regularSeasons])
          : detectedSeasons.size
            ? detectedSeasons
            : entrySeasons.size
              ? entrySeasons
              : new Set([0])
        entry.releases.push(torrentRelease(torrent, allFiles))
        for (const season of seasons) {
          entry.seasons[season] ||= { candidates: [] }
          const { files: ownFiles, size, count } = seasonFiles(allFiles, season, detectedSeasons)
          // Built afresh, so no season's listing shares an array with another's or with the entry's releases.
          entry.seasons[season].candidates.push({
            ...torrentRelease(torrent, allFiles),
            size,
            file_count: count,
            source_files: ownFiles.map(file => ({ ...file })),
          })
        }
      }
    }
    if (page >= data.totalPages) break
    page += 1
  }
  for (const entry of best.values()) {
    // Once per entry, so uploads labelled with different seasons are complementary too.
    if (entry.releases.length > 1) entry.releases = mergeComplementaryCandidates(entry.releases, labelledEpisodes)
    for (const slot of Object.values(entry.seasons || {})) {
      const candidates = slot.candidates
      if (Array.isArray(candidates) && candidates.length > 1) slot.candidates = mergeComplementaryCandidates(candidates)
    }
  }
  return best
}
