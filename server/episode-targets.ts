import type { EpisodeSelection, Release } from '../shared/contracts.js'
import { needsFileSelection, releaseOffered, selectedEpisodes } from '../shared/download-plan.js'
import { sameEpisodes } from '../shared/releases.js'
import type { PartHoldings, PartOwnership, Stretch } from './part-ownership.js'
import { scopeHashes } from './season-scope.js'
import type { ReleaseCandidate, SeasonScope } from './types.js'

/** One option for a target. Tracker copies share the target, but use their own file names. */
export interface EpisodeOption {
  candidate: ReleaseCandidate
  row: Release
  scope?: SeasonScope
  covered: ReadonlySet<number>
  publicOnly: boolean
}

/**
 * Assign each episode to its preferred release and retain other best options that can fetch the same episodes.
 * A release has one listing and one send, even when settled episodes leave gaps in its selection.
 */
export function applyEpisodeTargets(
  options: EpisodeOption[],
  stretches: readonly Stretch[],
  holdings: PartHoldings,
  owned: PartOwnership,
  sameListing: (left: ReleaseCandidate, right: ReleaseCandidate) => boolean,
): void {
  const targets = new Map<EpisodeOption, number[]>()
  for (const stretch of stretches) {
    const target = stretch.target
    if (!target) continue
    const option =
      options.find(({ candidate }) => candidate === target) ??
      options.find(({ candidate }) => sameListing(candidate, target))
    if (!option?.row.target) continue
    const episodes = targets.get(option) ?? []
    episodes.push(...stretch.episodes)
    targets.set(option, episodes)
  }
  const wanted = new Map<EpisodeOption, number[]>()
  for (const [option, episodes] of targets) {
    const needed = episodes.filter(episode => (owned.episodes ? owned.episodes.unsettled.has(episode) : !owned.settled))
    if (!needed.length) continue
    wanted.set(option, needed)
  }
  // Reserve each target's own unsettled episodes first. A settled target can still be another
  // best option for an overlapping stretch, with its own file selection.
  for (const option of targets.keys()) {
    const needed = wanted.get(option)
    if (!needed) continue
    for (const other of options) {
      if (
        wanted.has(other) ||
        (other.publicOnly && !other.row.torrent_available) ||
        !releaseOffered({ ...other.row, target: false })
      )
        continue
      if (needed.every(episode => other.covered.has(episode))) wanted.set(other, needed)
    }
  }
  for (const option of options) {
    const { candidate, row, covered, scope } = option
    const target = targets.get(option) ?? []
    const needed = wanted.get(option) ?? []
    const selection: EpisodeSelection = {
      covered: [...covered],
      held: [...(owned.episodes?.held(candidate) ?? [])],
      target,
      wanted: needed,
    }
    const localSize = needed.length ? replacedBytes(holdings, needed) : undefined
    if (localSize !== undefined) selection.local_size = localSize
    row.episode_selection = selection
    if (needsFileSelection(selection)) narrow(row, selection, scope, new Set(selectedEpisodes(selection)))
  }
}

/** Missing files contribute zero. A held file whose size Sonarr omitted makes the estimate unknown. */
function replacedBytes(holdings: PartHoldings, episodes: number[]): number | undefined {
  if (!holdings.episodesByGroup && holdings.size > 0) return undefined
  const byGroup = [...(holdings.episodesByGroup?.values() ?? [])]
  let total = 0
  for (const episode of episodes) {
    const bytes = holdings.sizesByEpisode?.get(episode)
    if (!bytes && byGroup.some(held => held.has(episode))) return undefined
    total += bytes ?? 0
  }
  return total
}

/** A missing placement or a video spanning an unwanted episode must never turn a partial send into a whole one. */
function narrow(row: Release, selection: EpisodeSelection, scope: SeasonScope | undefined, wanted: Set<number>) {
  const files = scope?.episode_files?.filter(item => item.episodes.some(episode => wanted.has(episode))) ?? []
  const selected = new Set(files.flatMap(item => item.episodes))
  if (!sameEpisodes(selected, wanted)) {
    selection.scope = 'inseparable'
    return
  }
  selection.scope = 'narrowed'
  selection.listed_size = row.size
  selection.listed_hashes = row.info_hashes
  const taken = [...files.map(item => item.file), ...(scope?.bundled_specials ?? []).map(item => item.file)]
  row.selected_files = taken.map(file => file.name)
  row.size = taken.reduce((sum, file) => sum + file.length, 0)
  row.info_hashes = scopeHashes(row)
  row.torrent_available = row.info_hashes.length > 0
}
