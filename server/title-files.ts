import type { ResultItem, TitleFiles } from '../shared/contracts.js'
import { releaseIdentity } from '../shared/releases.js'
import { addToList } from '../shared/maps.js'

const indexes = new WeakMap<readonly ResultItem[], Map<string, ResultItem[]>>()

export function titleSeasons(results: readonly ResultItem[]): ReadonlyMap<string, ResultItem[]> {
  let index = indexes.get(results)
  if (!index) {
    index = new Map()
    for (const result of results) if (result.library_key) addToList(index, result.library_key, result)
    indexes.set(results, index)
  }
  return index
}

export function titleFiles(results: readonly ResultItem[], libraryKey: string, revision: string): TitleFiles | null {
  const seasons = titleSeasons(results).get(libraryKey)
  if (!seasons) return null
  return {
    library_key: libraryKey,
    results_revision: revision,
    seasons: seasons.map(season => ({
      key: season.key,
      releases: season.releases.map(release => ({
        identity: releaseIdentity(release),
        selected_files: release.selected_files,
        bundled_specials: release.bundled_specials,
        torrent_files: release.torrent_files,
        private_sources: release.private_sources,
      })),
    })),
  }
}
