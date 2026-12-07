// The library results the browser reads (`LibraryResult` in `shared/contracts.ts`), projected from the server's full
// results as `GET /api/results` answers. Each season result leaves out `search_titles`, which only Prowlarr searching
// reads, and each listed torrent and private source keeps its identity, page and file summary, with the names and sizes
// of the release's season scope's files alone. The full results stay in memory and on disk for the server's own reads;
// Release details read complete file lists from the title's manifest (`server/title-files.ts`).
//
// Two kinds of release keep every file named. A result saved before results named their library title has no
// manifest, so its own release is all Release details can inspect. And a release whose file lists share a path counts
// that path once, as the browser always has, which only its names can tell.

import type { LibraryRelease, LibraryResult, Release, ResultItem } from '../shared/contracts.js'
import { normalizeTorrentPath } from '../shared/download-plan.js'
import { summarizeFiles, type CompleteFiles, type SummarizedFiles } from '../shared/file-summaries.js'

/** The files a release's lists name: its season scope's (by normalized path), every file, or none. */
type Naming = ReadonlySet<string> | 'every' | 'none'

/** A file list as the library results carry it: its summary, and the files of it `naming` names. */
function summarized<L extends CompleteFiles>(
  { files, ...listing }: L,
  naming: Naming,
): Omit<L, 'files'> & SummarizedFiles {
  const named =
    naming === 'none'
      ? null
      : naming === 'every'
        ? files
        : files.filter(file => naming.has(normalizeTorrentPath(file.name)))
  return { ...listing, ...summarizeFiles(files), ...(named ? { scope_files: named } : {}) }
}

/** Some path is listed more than once among the release's torrents and private sources. */
function sharesPaths(listings: readonly CompleteFiles[]): boolean {
  const seen = new Set<string>()
  for (const listing of listings)
    for (const file of listing.files) {
      const path = normalizeTorrentPath(file.name)
      if (seen.has(path)) return true
      seen.add(path)
    }
  return false
}

/**
 * The release as the library results carry it. `nameEvery` keeps every file named, for a result without a title
 * manifest.
 */
export function libraryRelease(release: Release, nameEvery = false): LibraryRelease {
  const { torrent_files: torrents, private_sources: sources, ...rest } = release
  const naming: Naming =
    nameEvery || sharesPaths([...(torrents || []), ...(sources || [])])
      ? 'every'
      : release.selected_files?.length
        ? new Set(release.selected_files.map(normalizeTorrentPath))
        : 'none'
  return {
    ...rest,
    ...(torrents ? { torrent_files: torrents.map(torrent => summarized(torrent, naming)) } : {}),
    ...(sources ? { private_sources: sources.map(source => summarized(source, naming)) } : {}),
  }
}

/** The season result as the library results carry it. */
export function libraryResult(result: ResultItem): LibraryResult {
  const { search_titles: _searchTitles, releases, ...rest } = result
  return { ...rest, releases: releases.map(release => libraryRelease(release, !result.library_key)) }
}

/** The library results, as `GET /api/results` sends them. */
export const libraryResults = (results: readonly ResultItem[]): LibraryResult[] => results.map(libraryResult)
