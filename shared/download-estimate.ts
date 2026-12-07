import { planTorrents, torrentPathNormalizer, type PlannedTorrent } from './download-plan.js'
import { fileSummary, namedFiles, type CompleteFiles, type SummarizedFiles } from './file-summaries.js'

/** A listed torrent with its complete file list, as the server keeps it. */
export interface TorrentFiles extends CompleteFiles {
  hash: string
}

/**
 * A listed torrent as the library results carry it (`server/results-view.ts`): its summary, and the files of the
 * release's season scope alone.
 */
export interface TorrentSummary extends SummarizedFiles {
  hash: string
}

/** A listed torrent as either results carry it. */
export type TorrentListing = TorrentFiles | TorrentSummary

/** What an estimate reads of a release: its torrents as the server's results list them, or as the library results do. */
export interface EstimatableRelease<T extends TorrentListing = TorrentListing> {
  info_hashes: string[]
  size?: number
  selected_files?: string[]
  torrent_files?: T[]
}

export interface EstimatedTorrent {
  hash: string
  category: string
  bytes: number | null
  approximate: boolean
  selected_file_count: number | null
  existing: boolean
}

export interface DownloadEstimate {
  torrents: EstimatedTorrent[]
  new_bytes: number
  new_torrents: number
  existing_torrents: number
  unknown_torrents: number
  approximate_torrents: number
  selected_file_count: number
  whole_torrents: number
}

const validBytes = (size: unknown): size is number =>
  typeof size === 'number' && Number.isSafeInteger(size) && size >= 0

/**
 * Mirrors bulk add: a hash is added once, file scopes are united, and any whole-torrent request wins. Planning and
 * sizing meet the same file names again, so each is normalized once; pass `normalizePath` to share that work with
 * other estimates over the same files.
 */
export function estimateDownloads(
  selections: readonly { release: EstimatableRelease; category: string }[],
  existingHashes: string[] = [],
  normalizePath: (path: string) => string = torrentPathNormalizer(),
): DownloadEstimate {
  return estimatePlannedDownloads(planTorrents(selections, normalizePath), existingHashes, normalizePath)
}

/**
 * The estimate of torrents already planned by `planTorrents`, for a caller that needs the plan itself too. Pass the
 * `normalizePath` the plan was made with, so each file name is normalized once.
 */
export function estimatePlannedDownloads(
  planned: readonly PlannedTorrent[],
  existingHashes: string[] = [],
  normalizePath: (path: string) => string = torrentPathNormalizer(),
): DownloadEstimate {
  const existing = new Set(existingHashes.map(hash => hash.toLowerCase()))
  const torrents: EstimatedTorrent[] = planned.map(entry => {
    const { hash, category } = entry
    const whole = !entry.selectedFiles
    const wanted = new Set((entry.selectedFiles || []).map(normalizePath))
    // The whole torrent's size comes from its summary; a file scope's from the files it names, which a library
    // release lists even though it leaves out the files of other seasons.
    const files = new Map<string, number>()
    let wholeBytes: number | null = null
    let invalidMetadata = false
    for (const release of entry.releases)
      for (const metadata of release.torrent_files || []) {
        if (metadata.hash.toLowerCase() !== hash) continue
        const summary = fileSummary(metadata)
        if (!summary.file_count || summary.total_bytes === null) invalidMetadata = true
        else wholeBytes = Math.max(wholeBytes ?? 0, summary.total_bytes)
        if (whole) continue
        for (const file of namedFiles(metadata))
          if (file.name && validBytes(file.length)) {
            const path = normalizePath(file.name)
            files.set(path, Math.max(files.get(path) || 0, file.length))
          }
      }
    let bytes: number | null = null
    let approximate = false
    const requested = [...wanted]
    if (!invalidMetadata && whole && wholeBytes !== null) {
      bytes = wholeBytes
    } else if (!invalidMetadata && !whole && requested.length && requested.every(name => files.has(name))) {
      bytes = requested.reduce((sum, name) => sum + files.get(name)!, 0)
    } else {
      // Old saved results have only a release total. Never divide a multi-hash
      // total or sum overlapping scopes: neither reveals each torrent's size.
      const singleHash = entry.releases.every(
        release => new Set(release.info_hashes.map(hash => hash.toLowerCase())).size === 1,
      )
      const scopes = new Set(
        entry.releases.map(release => JSON.stringify((release.selected_files || []).map(normalizePath).sort())),
      )
      const sizes = entry.releases
        .filter(release => !whole || !release.selected_files?.length)
        .map(release => release.size)
      if (
        singleHash &&
        (whole || scopes.size === 1) &&
        sizes.length &&
        sizes.every(size => validBytes(size) && size > 0)
      ) {
        bytes = Math.max(...(sizes as number[]))
        approximate = true
      }
    }
    return {
      hash,
      category,
      bytes,
      approximate,
      selected_file_count: whole ? null : wanted.size,
      existing: existing.has(hash),
    }
  })
  const fresh = torrents.filter(torrent => !torrent.existing)
  return {
    torrents,
    new_bytes: fresh.reduce((sum, torrent) => sum + (torrent.bytes || 0), 0),
    new_torrents: fresh.length,
    existing_torrents: torrents.length - fresh.length,
    unknown_torrents: fresh.filter(torrent => torrent.bytes === null).length,
    approximate_torrents: fresh.filter(torrent => torrent.approximate).length,
    selected_file_count: fresh.reduce((sum, torrent) => sum + (torrent.selected_file_count || 0), 0),
    whole_torrents: fresh.filter(torrent => torrent.selected_file_count === null).length,
  }
}
