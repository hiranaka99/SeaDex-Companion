// The library results the browser reads (`LibraryResult` in `shared/contracts.ts`), projected from the server's full
// results as `GET /api/results` answers. Each season result leaves out `search_titles`, which only Prowlarr searching
// reads, and each listed torrent and private source keeps its identity, page and file summary, with the names and sizes
// of the release's season scope's files alone. The full results stay in memory and on disk for the server's own reads;
// Release details read complete file lists from the title's manifest (`server/title-files.ts`).

import type {
  LibraryRelease,
  LibraryResult,
  PrivateSource,
  PrivateSourceSummary,
  Release,
  ResultItem,
} from '../shared/contracts.js'
import type { TorrentFiles, TorrentSummary } from '../shared/download-estimate.js'
import { normalizeTorrentPath } from '../shared/download-plan.js'
import { summarizeFiles, type CompleteFiles, type SummarizedFiles } from '../shared/file-summaries.js'

/**
 * A file list's summary and, where the release has a season scope, the files of it the list holds. A release without
 * one takes every file it lists, so none is named.
 */
function summarized(listing: CompleteFiles, scope: ReadonlySet<string> | null): SummarizedFiles {
  const scopeFiles = scope && listing.files.filter(file => scope.has(normalizeTorrentPath(file.name)))
  return { ...summarizeFiles(listing.files), ...(scopeFiles ? { scope_files: scopeFiles } : {}) }
}

/** The release as the library results carry it. */
export function libraryRelease(release: Release): LibraryRelease {
  const { torrent_files: torrents, private_sources: sources, ...rest } = release
  const scope = release.selected_files?.length ? new Set(release.selected_files.map(normalizeTorrentPath)) : null
  const torrent = ({ files, ...listing }: TorrentFiles): TorrentSummary => ({
    ...listing,
    ...summarized({ files }, scope),
  })
  const source = ({ files, ...listing }: PrivateSource): PrivateSourceSummary => ({
    ...listing,
    ...summarized({ files }, scope),
  })
  return {
    ...rest,
    ...(torrents ? { torrent_files: torrents.map(torrent) } : {}),
    ...(sources ? { private_sources: sources.map(source) } : {}),
  }
}

/** The season result as the library results carry it. */
export function libraryResult(result: ResultItem): LibraryResult {
  const { search_titles: _searchTitles, releases, ...rest } = result
  return { ...rest, releases: releases.map(libraryRelease) }
}

/** The library results, as `GET /api/results` sends them. */
export const libraryResults = (results: readonly ResultItem[]): LibraryResult[] => results.map(libraryResult)
