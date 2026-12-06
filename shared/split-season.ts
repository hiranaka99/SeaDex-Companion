// Split seasons and their whole releases, decided once for the server and the browser: which split seasons list the
// same release, whether a row offers its whole release, and what a season's own files may be sent by. See the
// glossary's "Split season" and "Whole release".

import type { Release, ResultItem, WholeRelease } from './contracts.js'
import type { DownloadProtocol, DownloadSelectionRef } from './download-contracts.js'
import type { EstimatableRelease } from './download-estimate.js'
import { releaseForbidden, torrentHashes } from './download-plan.js'
import { releaseOwned } from './release-ownership.js'
import { releaseIdentity } from './releases.js'

/**
 * Every torrent a release lists: those its season scope takes files of, and the release's other torrents, which a
 * split season's scope can leave out when each torrent holds other seasons' episodes.
 */
function listedHashes(release: { info_hashes?: string[]; torrent_files?: { hash: string }[] }): string[] {
  return torrentHashes({
    info_hashes: [...(release.info_hashes || []), ...(release.torrent_files || []).map(torrent => torrent.hash)],
  })
}

/**
 * The release apart from its season scope: the same release listed on several split seasons, each with its own
 * season scope, has one whole-release identity, made of every torrent it lists. A private-tracker release has no
 * hash, so its sources count.
 */
export function wholeReleaseIdentity(release: {
  part?: string
  releaseGroup?: string
  tracker?: string
  info_hashes?: string[]
  torrent_files?: { hash: string }[]
  private_sources?: { id: string }[]
}): string {
  return JSON.stringify([
    releaseIdentity({ ...release, info_hashes: listedHashes(release), selected_files: [] }),
    (release.private_sources || []).map(source => source.id).sort(),
  ])
}

/**
 * The whole release of a split season's listing: the same release without its season scope, so every file of every
 * torrent it lists. Its size is the sum of their file lists when every torrent lists its files, or of a private-tracker
 * release's listed files; otherwise it is unknown (0), never the season's size.
 */
export function wholeRelease<R extends EstimatableRelease & { private_sources?: { files: { length: number }[] }[] }>(
  release: R,
): R {
  const { selected_files: _selected, ...rest } = release
  const hashes = listedHashes(release)
  const catalogs = hashes.map(hash =>
    (release.torrent_files || []).find(catalog => catalog.hash.toLowerCase() === hash && catalog.files.length > 0),
  )
  const privateFiles = hashes.length ? [] : (release.private_sources || []).flatMap(source => source.files)
  const files = catalogs.every(Boolean) && hashes.length ? catalogs.flatMap(catalog => catalog!.files) : privateFiles
  const size = files.every(file => Number.isSafeInteger(file.length) && file.length >= 0)
    ? files.reduce((sum, file) => sum + file.length, 0)
    : 0
  return { ...rest, info_hashes: hashes.length ? hashes : rest.info_hashes, size } as R
}

type SplitResult = Pick<ResultItem, 'key' | 'season' | 'split_seasons' | 'library_key' | 'releases'>

/** Where the title's split seasons, this one among them, list the same release in the same library instance. */
function listings<T extends SplitResult>(result: SplitResult, release: Release, results: T[]) {
  if (!result.library_key || !result.split_seasons?.length) return []
  const identity = wholeReleaseIdentity(release)
  return results.flatMap(other => {
    if (other.library_key !== result.library_key) return []
    if (other.season === null || !result.split_seasons!.includes(other.season)) return []
    const index = other.releases.findIndex(candidate => wholeReleaseIdentity(candidate) === identity)
    return index < 0 ? [] : [{ result: other, season: other.season, index, release: other.releases[index] }]
  })
}

const sortedSeasons = (seasons: number[]): number[] => [...new Set(seasons)].sort((left, right) => left - right)

/**
 * The whole release of one listing: the split seasons that list the release, when that is more than this season, and
 * those whose library already holds it. A release whose numbering does not fit the episode order of any of them has
 * none, because downloading it whole would put that season's files on the wrong episodes.
 */
function linkedWholeRelease(result: ResultItem, release: Release, results: ResultItem[]): WholeRelease | null {
  const found = listings(result, release, results)
  const seasons = sortedSeasons(found.map(listing => listing.season))
  if (seasons.length < 2) return null
  if (found.some(listing => releaseForbidden(listing.release))) return null
  const held = sortedSeasons(found.filter(listing => releaseOwned(listing.release)).map(listing => listing.season))
  return { seasons, held }
}

/**
 * Gives every release of a split season its whole release, or takes away one it no longer has. `results` may hold any
 * number of titles; a split season's siblings are the seasons of its own title in the same library instance. Linking
 * again gives the same results, so saved results are re-linked whenever they are read.
 */
export function linkSplitSeasons<T extends ResultItem>(results: T[]): T[] {
  return results.map(result => {
    if (!result.split_seasons?.length && !result.releases.some(release => release.whole_release)) return result
    return {
      ...result,
      releases: result.releases.map(release => {
        const { whole_release: _previous, ...rest } = release
        const whole = linkedWholeRelease(result, release, results)
        return whole ? { ...rest, whole_release: whole } : rest
      }),
    }
  })
}

/**
 * The rows a whole-release send also downloads: the same release on the title's other split seasons, whatever season
 * scope each takes.
 */
export function splitSiblings(result: SplitResult, release: Release, results: SplitResult[]): DownloadSelectionRef[] {
  return listings(result, release, results)
    .filter(listing => listing.result.key !== result.key)
    .map(listing => ({ key: listing.result.key, release: listing.index }))
}

/** A whole release a split season's row offers, and whether every split season it covers already holds it. */
export interface OfferedWholeRelease extends WholeRelease {
  everyHeld: boolean
}

/**
 * The whole release this row offers: a split season's listing of a release that covers more than this season. Null
 * where there is none, which includes every release whose numbering does not fit the episode order.
 */
export function wholeReleaseOf(
  result: Pick<ResultItem, 'split_seasons'>,
  release: Pick<Release, 'whole_release'>,
): OfferedWholeRelease | null {
  const whole = release.whole_release
  if (!result.split_seasons?.length || !whole || whole.seasons.length < 2) return null
  return { ...whole, everyHeld: whole.seasons.every(season => whole.held.includes(season)) }
}

/**
 * Whether this season's own files may be sent alone by `protocol`. An NZB carries every file of its source and cannot
 * be narrowed to one season, so a season whose release has a whole release goes by torrent; Usenet takes the whole
 * release.
 */
export const seasonAlone = (
  result: Pick<ResultItem, 'split_seasons'>,
  release: Pick<Release, 'whole_release'>,
  protocol: DownloadProtocol,
): boolean => protocol !== 'usenet' || !wholeReleaseOf(result, release)

/** A download of the whole torrent or NZB, rather than of one season's files of it. */
export const wholeTransfer = (transfer: { scope?: string[] }): boolean => !transfer.scope?.length
