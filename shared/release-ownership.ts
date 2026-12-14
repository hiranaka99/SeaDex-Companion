/**
 * The one reading of a listed release's ownership, as the assessment decided it (see "One eligibility policy" in
 * CODING_STANDARDS.md). Every other module asks these instead of reading `ownership`.
 */
import type { EpisodeSelection, Ownership } from './contracts.js'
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

/** Whether the group holds every episode requested at send time, even if it supplies only part of the season. */
export function requestedEpisodesOwned(
  releases: readonly (OwnedRelease & { episode_selection?: EpisodeSelection })[],
  requested?: readonly number[],
): boolean {
  if (!requested?.length) return releases.some(releaseOwned)
  const held = new Set<number>()
  for (const release of releases) {
    const selection = release.episode_selection
    if (!selection) {
      if (releaseOwned(release)) return true
      continue
    }
    for (const episode of releaseOwned(release) ? selection.covered : selection.held) held.add(episode)
  }
  return requested.every(episode => held.has(episode))
}

/** The release groups whose files of some part of the season differ in size from what SeaDex lists, each once. */
export function mismatchedGroups(season: { releases: readonly (OwnedRelease & { releaseGroup: string })[] }): string[] {
  const groups = new Map<string, string>()
  for (const release of season.releases)
    if (releaseOwnership(release) === 'mismatched' && !groups.has(groupKey(release.releaseGroup)))
      groups.set(groupKey(release.releaseGroup), release.releaseGroup)
  return [...groups.values()]
}
