import { loadCatalogPage } from './catalog-client.js'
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

const TRACKER_ORIGINS: Record<string, string> = { AB: 'https://animebytes.tv' }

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
  const height = filename.match(/\d{3,4}x(2160|1080|720)(?!\d)/i)?.[1]
  const resolution = filename.match(/(2160p|1080p|720p)/i)?.[1] || (height ? `${height}p` : '?')
  const source = filename.match(/(Blu-ray|Web-DL|WebRip|BD-Remux)/i)?.[1] || ''
  return `${resolution} ${source}`.trim()
}

interface MergeSet {
  members: ReleaseCandidate[]
  coverage: Map<number, Set<number | null>>
}

function holds(set: MergeSet, episode: LabelledEpisode): boolean {
  const seasons = set.coverage.get(episode.episode)
  return seasons !== undefined && (episode.season === null || seasons.has(episode.season) || seasons.has(null))
}

function mergeGroup(uploads: ReleaseCandidate[]): ReleaseCandidate[] {
  if (uploads.length === 1) return uploads
  const sets: MergeSet[] = []
  const first = new Map<ReleaseCandidate, LabelledEpisode | undefined>()
  for (const candidate of uploads) {
    const episodes = labelledEpisodes(candidate)
    first.set(candidate, episodes[0])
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
 * Non-overlapping uploads of one entry by the same group and tracker (per-episode torrents, partial batches) are merged
 * into one release. Overlapping ones are re-releases and stay separate, as do uploads whose episodes cannot be read.
 */
export function mergeComplementaryCandidates(candidates: ReleaseCandidate[]): ReleaseCandidate[] {
  const groups = new Map<string, ReleaseCandidate[]>()
  for (const candidate of candidates)
    addToList(groups, `${groupKey(candidate.releaseGroup)}\0${trackerKey(candidate.tracker)}`, candidate)
  return [...groups.values()].flatMap(mergeGroup)
}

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
    size: files.reduce((sum, file) => sum + file.length, 0),
    file_count: files.length,
    info_hashes: hash ? [hash] : [],
    ...(privateSource ? { private_sources: [privateSource] } : {}),
    is_best: Boolean(torrent.isBest),
    source_files: files,
    torrent_files: hash ? [{ hash: hash.toLowerCase(), files }] : [],
  }
}

const PAGE_CONCURRENCY = 4

interface ListedEntry {
  alid: number
  notes: string
  releases: ReleaseCandidate[]
}

function fileLength(value: unknown): number {
  const length = Number(value || 0)
  return Number.isFinite(length) ? length : 0
}

function readPage(data: JsonObject): ListedEntry[] {
  return (data.items as JsonObject[]).map(item => ({
    alid: Number(item.alID),
    notes: item.notes || '',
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

export const privateTrackers = (entry: SeaDexEntry): string[] => [
  ...new Set(entry.releases.flatMap(release => (isDownloadable(release) ? [] : trackerKey(release.tracker) || []))),
]

export async function seadexBest(
  dependencies: { loadPage?: typeof loadCatalogPage } = {},
): Promise<Map<number, SeaDexEntry>> {
  const loadPage = dependencies.loadPage ?? loadCatalogPage
  const first = await loadPage(1)
  const pages: ListedEntry[][] = [readPage(first)]
  const rest = Array.from({ length: Math.max(0, Number(first.totalPages) - 1) }, (_, index) => index + 2)
  await forEachBounded(rest, PAGE_CONCURRENCY, async (page, index) => {
    pages[index + 1] = readPage(await loadPage(page))
  })
  const listings = new Map<number, { notes: string; uploads: ReleaseCandidate[] }>()
  for (const { alid, notes, releases } of pages.flat())
    getOrCreate(listings, alid, () => ({ notes, uploads: [] })).uploads.push(...releases)
  return new Map(
    [...listings].map(([alid, { notes, uploads }]) => [
      alid,
      { url: `https://seadex.moe/${alid}/`, notes, releases: mergeComplementaryCandidates(uploads) },
    ]),
  )
}
