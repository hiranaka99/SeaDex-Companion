// The results as the browser reads them: every listed torrent and private source of a release carries its file summary
// (`shared/file-summaries.ts`). The summaries are worked out here, as results are projected for the browser, and never
// saved: the results file and the server's own reads keep the file lists alone.

import type { Release } from '../shared/contracts.js'
import { normalizeTorrentPath } from '../shared/download-plan.js'
import { fileSummary, type SummarizedFiles } from '../shared/file-summaries.js'

interface FileListings {
  selected_files?: string[]
  torrent_files?: SummarizedFiles[]
  private_sources?: SummarizedFiles[]
}

/** The release with every listed torrent and private source carrying its summary. */
export function withFileSummaries<R extends FileListings>(release: R): R {
  if (!release.torrent_files?.length && !release.private_sources?.length) return release
  const summarized = <L extends SummarizedFiles>(listing: L): L => ({ ...listing, ...fileSummary(listing) })
  return {
    ...release,
    ...(release.torrent_files ? { torrent_files: release.torrent_files.map(summarized) } : {}),
    ...(release.private_sources ? { private_sources: release.private_sources.map(summarized) } : {}),
  }
}

/**
 * The release with its summaries and, of every file list, only the files of its season scope: those its selected files
 * name, or every file of a release without a season scope. The shared estimators read it exactly as the full release.
 */
export function seasonScopeView<R extends FileListings>(release: R): R {
  const summarized = withFileSummaries(release)
  if (!release.selected_files?.length) return summarized
  const scope = new Set(release.selected_files.map(normalizeTorrentPath))
  const scoped = <L extends SummarizedFiles>(listing: L): L => ({
    ...listing,
    files: listing.files.filter(file => scope.has(normalizeTorrentPath(file.name))),
  })
  return {
    ...summarized,
    ...(summarized.torrent_files ? { torrent_files: summarized.torrent_files.map(scoped) } : {}),
    ...(summarized.private_sources ? { private_sources: summarized.private_sources.map(scoped) } : {}),
  }
}

/** Results as the browser reads them, each release with its file summaries. */
export function resultsView<T extends { releases: Release[] }>(results: readonly T[]): T[] {
  return results.map(result =>
    result.releases.some(release => release.torrent_files?.length || release.private_sources?.length)
      ? { ...result, releases: result.releases.map(withFileSummaries) }
      : result,
  )
}
