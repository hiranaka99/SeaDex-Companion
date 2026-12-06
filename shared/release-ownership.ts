/**
 * The one reading of a listed release's ownership, as the assessment decided it (see "One eligibility policy" in
 * CODING_STANDARDS.md). Every other module asks these instead of reading `ownership`.
 */
import type { Ownership } from './contracts.js'
import { groupKey } from './season-parts.js'

/** A release as its ownership is read. */
interface OwnedRelease {
  /** Why the library holds this release, or does not; absent means `none`. */
  ownership?: Ownership
}

/** Why the library holds this listed release, or does not, as the assessment decided it. */
export const releaseOwnership = (release: OwnedRelease): Ownership => release.ownership ?? 'none'

/**
 * Whether the library holds this listed release. A file-size match proves ownership whatever the files are named;
 * a size mismatch disproves it even when the release group name matches, and so does a match with another release
 * by the same group.
 */
export function releaseOwned(release: OwnedRelease): boolean {
  const ownership = releaseOwnership(release)
  return ownership === 'verified' || ownership === 'named'
}

/** The release groups whose files of some part of the season differ in size from what SeaDex lists, each once. */
export function mismatchedGroups(season: { releases: readonly (OwnedRelease & { releaseGroup: string })[] }): string[] {
  const groups = new Map<string, string>()
  for (const release of season.releases)
    if (releaseOwnership(release) === 'mismatched' && !groups.has(groupKey(release.releaseGroup)))
      groups.set(groupKey(release.releaseGroup), release.releaseGroup)
  return [...groups.values()]
}
