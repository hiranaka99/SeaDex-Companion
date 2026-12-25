import type { LibraryRelease, LibraryResult, Release, ResultItem } from '../shared/contracts.js'
import { normalizeTorrentPath } from '../shared/download-plan.js'
import { getOrCreate } from '../shared/maps.js'
import { summarizeFiles, type CompleteFiles, type SummarizedFiles } from '../shared/file-summaries.js'

type Naming = ReadonlySet<string> | 'every' | 'none'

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

export function libraryRelease(release: Release, nameEvery = false): LibraryRelease {
  const { torrent_files: torrents, private_sources: sources, ...rest } = release
  const naming: Naming =
    nameEvery || sharesPaths([...(torrents || []), ...(sources || [])])
      ? 'every'
      : release.selected_files?.length
        ? new Set(
            [...release.selected_files, ...(release.cuts || []).flatMap(({ cuts }) => cuts.map(cut => cut.file))].map(
              normalizeTorrentPath,
            ),
          )
        : 'none'
  return {
    ...rest,
    ...(torrents ? { torrent_files: torrents.map(({ hash, files }) => summarized({ hash, files }, naming)) } : {}),
    ...(sources ? { private_sources: sources.map(source => summarized(source, naming)) } : {}),
  }
}

export function libraryResult(result: ResultItem): LibraryResult {
  const { search_titles: _searchTitles, held_episodes: _held, releases, parts, ...rest } = result
  return {
    ...rest,
    releases: releases.map(release => libraryRelease(release, !result.library_key)),
    ...(parts ? { parts: parts.map(({ seadex_listing: _listing, sonarr_episodes: _episodes, ...part }) => part) } : {}),
  }
}

const summaries = new WeakMap<ResultItem, LibraryResult>()

export function libraryResults(results: readonly ResultItem[]): LibraryResult[] {
  return results.map(result => getOrCreate(summaries, result, () => libraryResult(result)))
}
