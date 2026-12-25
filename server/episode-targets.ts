import type { EpisodeSelection, Release } from '../shared/contracts.js'
import { needsFileSelection, releaseOffered, selectedEpisodes } from '../shared/download-plan.js'
import { sameEpisodes } from '../shared/releases.js'
import type { HeldCandidate, PartHoldings, PartOwnership, Stretch } from './part-ownership.js'
import { scopeHashes } from './season-scope.js'
import type { SeasonScope } from './types.js'

export interface EpisodeOption {
  candidate: HeldCandidate
  row: Release
  covered: ReadonlySet<number>
  publicOnly: boolean
}

export function applyEpisodeTargets(
  options: EpisodeOption[],
  stretches: readonly Stretch[],
  holdings: PartHoldings,
  owned: PartOwnership,
  sameListing: (left: HeldCandidate, right: HeldCandidate) => boolean,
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
  for (const option of targets.keys()) {
    const needed = wanted.get(option)
    if (!needed) continue
    const holdsAll = ({ candidate }: EpisodeOption) => {
      const held = owned.episodes?.held(candidate)
      return held !== undefined && needed.every(episode => held.has(episode))
    }
    for (const other of options) {
      if (
        wanted.has(other) ||
        (other.publicOnly && !other.row.torrent_available) ||
        !releaseOffered({ ...other.row, target: false }) ||
        holdsAll(other)
      )
        continue
      if (needed.every(episode => other.covered.has(episode))) wanted.set(other, needed)
    }
  }
  for (const option of options) {
    const { candidate, row, covered } = option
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
    if (needsFileSelection(selection))
      narrow(row, selection, candidate.scope, new Set(selectedEpisodes(selection)), holdings.episodes?.[0])
  }
}

function replacedBytes(holdings: PartHoldings, episodes: number[]): number | undefined {
  if (!holdings.episodesByGroup && !holdings.sizesByEpisode && holdings.size > 0) return undefined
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
function narrow(
  row: Release,
  selection: EpisodeSelection,
  scope: SeasonScope | undefined,
  wanted: Set<number>,
  firstEpisode: number | undefined,
) {
  const files = scope?.episode_files?.filter(item => item.episodes.some(episode => wanted.has(episode))) ?? []
  const selected = new Set(files.flatMap(item => item.episodes))
  if (!sameEpisodes(selected, wanted)) {
    selection.scope = 'inseparable'
    return
  }
  selection.scope = 'narrowed'
  // A leading episode is on none of the season's episodes, and the library does not say whether it is held.
  const leading =
    firstEpisode !== undefined && wanted.has(firstEpisode)
      ? (scope?.episode_files?.filter(item => !item.episodes.length) ?? [])
      : []
  const taken = [...leading, ...files, ...(scope?.bundled_specials ?? [])].map(item => item.file)
  row.selected_files = taken.map(file => file.name)
  row.size = taken.reduce((sum, file) => sum + file.length, 0)
  row.info_hashes = scopeHashes(row)
  row.torrent_available = row.info_hashes.length > 0
}
