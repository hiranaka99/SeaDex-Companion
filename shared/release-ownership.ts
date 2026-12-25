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

export interface ListedForEpisodes {
  release: OwnedRelease & { episode_selection?: EpisodeSelection }
  /** Those of the release's part, or none where the result does not say. */
  partEpisodes: readonly number[]
}

/**
 * A listed release that covers an episode decides it, since it knows the listed sizes. The library's groups decide only
 * the episodes that none covers.
 */
export function requestedEpisodesOwned(
  listed: readonly ListedForEpisodes[],
  requested: readonly number[],
  inLibrary: ReadonlySet<number>,
): boolean {
  const covered = new Set<number>()
  const held = new Set<number>()
  for (const { release, partEpisodes } of listed) {
    const selection = release.episode_selection
    const covers = selection?.covered ?? (partEpisodes.length ? partEpisodes : requested)
    for (const episode of covers) covered.add(episode)
    for (const episode of releaseOwned(release) ? covers : (selection?.held ?? [])) held.add(episode)
  }
  return requested.every(episode => held.has(episode) || (!covered.has(episode) && inLibrary.has(episode)))
}

export function mismatchedGroups(season: { releases: readonly (OwnedRelease & { releaseGroup: string })[] }): string[] {
  const groups = new Map<string, string>()
  for (const release of season.releases)
    if (releaseOwnership(release) === 'mismatched' && !groups.has(groupKey(release.releaseGroup)))
      groups.set(groupKey(release.releaseGroup), release.releaseGroup)
  return [...groups.values()]
}
