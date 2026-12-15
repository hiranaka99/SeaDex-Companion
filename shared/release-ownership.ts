/**
 * The one reading of a listed release's ownership, as the assessment decided it (see "One eligibility policy" in
 * CODING_STANDARDS.md). Every other module asks these instead of reading `ownership`.
 */
import type { EpisodeSelection, Ownership } from './contracts.js'
import { groupKey } from './season-parts.js'

interface OwnedRelease {
  ownership?: Ownership
}

export const releaseOwnership = (release: OwnedRelease): Ownership => release.ownership ?? 'none'

export function releaseOwned(release: OwnedRelease): boolean {
  const ownership = releaseOwnership(release)
  return ownership === 'verified' || ownership === 'named'
}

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

export function mismatchedGroups(season: { releases: readonly (OwnedRelease & { releaseGroup: string })[] }): string[] {
  const groups = new Map<string, string>()
  for (const release of season.releases)
    if (releaseOwnership(release) === 'mismatched' && !groups.has(groupKey(release.releaseGroup)))
      groups.set(groupKey(release.releaseGroup), release.releaseGroup)
  return [...groups.values()]
}
