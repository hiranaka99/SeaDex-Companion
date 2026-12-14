// Split seasons and their whole releases, decided once for the server and the browser: which split seasons list the
// same release, whether a row offers its whole release, and what a season's own files may be sent by. See the
// glossary's "Split season" and "Whole release".

import type { Release, ResultItem, WholeRelease } from './contracts.js'
import type { DownloadProtocol, DownloadSelectionRef } from './download-contracts.js'
import type { EstimatableRelease } from './download-estimate.js'
import { fileSummary, totalBytes, type AnyFiles } from './file-summaries.js'
import { releaseForbidden, torrentHashes } from './download-plan.js'
import { releaseOwned } from './release-ownership.js'
import { releaseIdentity } from './releases.js'
import { addToList, getOrCreate } from './maps.js'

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
 * torrent it lists. Its size is the sum of their whole totals when every torrent lists its files, or of a
 * private-tracker release's sources; otherwise it is unknown (0), never the season's size. The totals come from each
 * file list's summary, so a library release, which names only its season scope's files, has the same whole release.
 */
export function wholeRelease<R extends EstimatableRelease & { private_sources?: AnyFiles[] }>(release: R): R {
  const { selected_files: _selected, ...rest } = release
  const hashes = listedHashes(release)
  const catalogs = hashes.map(hash =>
    (release.torrent_files || []).find(
      catalog => catalog.hash.toLowerCase() === hash && fileSummary(catalog).file_count > 0,
    ),
  )
  const lists: AnyFiles[] = hashes.length
    ? catalogs.every(Boolean)
      ? (catalogs as AnyFiles[])
      : []
    : release.private_sources || []
  const size = totalBytes(lists) ?? 0
  return { ...rest, info_hashes: hashes.length ? hashes : rest.info_hashes, size } as R
}

type SplitResult = Pick<ResultItem, 'key' | 'season' | 'split_seasons' | 'library_key' | 'releases'>

interface Listing<T extends SplitResult> {
  result: T
  season: number
  index: number
  release: Release
}

/**
 * Where split seasons list a release, read from one set of results: each library instance's seasons are gathered once,
 * and each release's whole-release identity is worked out once, so finding a release's listings reads only the seasons
 * of its own title and instance.
 */
function splitListings<T extends SplitResult>(results: readonly T[]) {
  const seasonsByLibrary = new Map<string, T[]>()
  for (const result of results) {
    if (result.library_key && result.season !== null) addToList(seasonsByLibrary, result.library_key, result)
  }
  const identities = new WeakMap<Release, string>()
  const identity = (release: Release): string => getOrCreate(identities, release, () => wholeReleaseIdentity(release))
  // Each season's first listing of every whole release it lists.
  const positions = new WeakMap<T, Map<string, number>>()
  const position = (result: T, wanted: string): number => {
    let index = positions.get(result)
    if (!index) {
      index = new Map()
      for (const [at, release] of result.releases.entries()) {
        const key = identity(release)
        if (!index.has(key)) index.set(key, at)
      }
      positions.set(result, index)
    }
    return index.get(wanted) ?? -1
  }

  /** Where the title's split seasons, this one among them, list the same release in the same library instance. */
  return (result: SplitResult, release: Release): Listing<T>[] => {
    if (!result.library_key || !result.split_seasons?.length) return []
    const splitSeasons = new Set(result.split_seasons)
    const wanted = identity(release)
    return (seasonsByLibrary.get(result.library_key) || []).flatMap(other => {
      if (!splitSeasons.has(other.season!)) return []
      const index = position(other, wanted)
      return index < 0 ? [] : [{ result: other, season: other.season!, index, release: other.releases[index] }]
    })
  }
}

const sortedSeasons = (seasons: number[]): number[] => [...new Set(seasons)].sort((left, right) => left - right)

/**
 * The whole release of one listing: the split seasons that list the release, including a single season with a narrower episode selection, and
 * those whose library already holds it. A release whose numbering does not fit the episode order of any of them has
 * none, because downloading it whole would put that season's files on the wrong episodes.
 */
function linkedWholeRelease(found: Listing<ResultItem>[]): WholeRelease | null {
  const seasons = sortedSeasons(found.map(listing => listing.season))
  if (seasons.length < 2 && !found.some(listing => listing.release.episode_selection?.scope)) return null
  if (found.some(listing => releaseForbidden(listing.release))) return null
  const held = sortedSeasons(found.filter(listing => releaseOwned(listing.release)).map(listing => listing.season))
  return { seasons, held }
}

/**
 * Gives every release of a split season its whole release, or takes away one it no longer has. `results` may hold any
 * number of titles; a split season's siblings are the seasons of its own title in the same library instance. Linking
 * again gives the same results, so saved results are re-linked whenever they are read.
 */
export function linkSplitSeasons<T extends ResultItem>(results: readonly T[]): T[] {
  const listings = splitListings(results)
  return results.map(result => {
    if (!result.split_seasons?.length && !result.releases.some(release => release.whole_release)) return result
    return {
      ...result,
      releases: result.releases.map(release => {
        const { whole_release: _previous, ...rest } = release
        const whole = linkedWholeRelease(listings(result, release))
        return whole ? { ...rest, whole_release: whole } : rest
      }),
    }
  })
}

/**
 * The rows a whole-release send of a row of `results` also downloads: the same release on the title's other split
 * seasons, whatever season scope each takes. The results are read once, for every row asked about.
 */
export function splitSiblings(
  results: SplitResult[],
): (result: SplitResult, release: Release) => DownloadSelectionRef[] {
  const listings = splitListings(results)
  return (result, release) =>
    listings(result, release)
      .filter(listing => listing.result.key !== result.key)
      .map(listing => ({ key: listing.result.key, release: listing.index }))
}

/** A whole release a split season's row offers, and whether every split season it covers already holds it. */
export interface OfferedWholeRelease extends WholeRelease {
  everyHeld: boolean
}

/**
 * A split season offers the linked seasons. A narrower episode selection also offers the entire release,
 * without claiming it covers other seasons.
 */
export function wholeReleaseOf(
  result: Pick<ResultItem, 'split_seasons'>,
  release: Pick<Release, 'whole_release' | 'episode_selection' | 'excluded_kind'>,
): OfferedWholeRelease | null {
  const whole = release.whole_release
  if (!result.split_seasons?.length)
    return release.episode_selection?.scope && !releaseForbidden(release)
      ? { seasons: [], held: [], everyHeld: false }
      : null
  // Only linking can prove that no sibling has incompatible episode numbering.
  if (!whole?.seasons.length || (whole.seasons.length < 2 && !release.episode_selection?.scope)) return null
  return { ...whole, everyHeld: whole.seasons.every(season => whole.held.includes(season)) }
}

/**
 * Whether this season's own files may be sent alone by `protocol`. An NZB carries every file of its source and cannot
 * be narrowed to one season, so a season whose release has a whole release goes by torrent; Usenet takes the whole
 * release.
 */
export const seasonAlone = (
  result: Pick<ResultItem, 'split_seasons'>,
  release: Pick<Release, 'whole_release' | 'episode_selection' | 'excluded_kind'>,
  protocol: DownloadProtocol,
): boolean => protocol !== 'usenet' || !wholeReleaseOf(result, release)

/** A download of the whole torrent or NZB, rather than of one season's files of it. */
export const wholeTransfer = (transfer: { scope?: string[] }): boolean => !transfer.scope?.length
