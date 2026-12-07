import type { ResultItem, TitleFiles } from '../shared/contracts.js'
import { releaseIdentity } from '../shared/releases.js'
import { withFileSummaries } from './results-view.js'

/**
 * A library title's file manifest, read from the results of one revision: each of the title's seasons, in the order
 * the results hold them, with the complete file lists of every release, each listing with its file summary as the
 * results view gives it. Null when no season of the results belongs to the title.
 */
export function titleFiles(results: readonly ResultItem[], libraryKey: string, revision: string): TitleFiles | null {
  const seasons = results.filter(result => result.library_key === libraryKey)
  if (!libraryKey || !seasons.length) return null
  return {
    library_key: libraryKey,
    results_revision: revision,
    seasons: seasons.map(season => ({
      key: season.key,
      releases: season.releases.map(listed => {
        const release = withFileSummaries(listed)
        return {
          identity: releaseIdentity(release),
          selected_files: release.selected_files,
          bundled_specials: release.bundled_specials,
          torrent_files: release.torrent_files,
          private_sources: release.private_sources,
        }
      }),
    })),
  }
}
