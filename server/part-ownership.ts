import { getOrCreate } from '../shared/maps.js'
import { VIDEO_FILE, releaseComparison, sameEpisodes } from '../shared/releases.js'
import type { Ownership } from '../shared/contracts.js'
import { isDownloadable } from '../shared/download-plan.js'
import { releaseOwned } from '../shared/release-ownership.js'
import { groupKey } from '../shared/season-parts.js'
import { listedRelease } from './season-scope.js'
import { smallerPieces } from './episode-map.js'
import type { LocalFile, LocalSeason, ScopedCandidate, SeasonScope } from './types.js'

export interface PartHoldings {
  files?: LocalFile[]
  episodeNumbers?: number[]
  episodes?: number[]
  episodesByGroup?: ReadonlyMap<string, ReadonlySet<number>>
  sizesByEpisode?: ReadonlyMap<number, number>
  wholeSeason: boolean
  named: string[]
  partial: string[]
  size: number
}

export interface HeldPart {
  episodeCount: number
  episodeNumbers?: number[]
}

export const heldEpisodes = (local: LocalSeason): Record<string, number[]> =>
  Object.fromEntries(
    Object.entries(local.groups_by_episode || {})
      .map(([group, episodes]) => [group, episodes.map(Number).filter(episode => episode > 0)] as const)
      .filter(([, episodes]) => episodes.length > 0),
  )

export function seasonHoldings(
  local: LocalSeason,
  parts: readonly HeldPart[],
): { holdings: PartHoldings[]; precise: boolean } {
  const groups: string[] = [...(local.groups || [])]
  const episodeEntries = Object.entries(heldEpisodes(local)).map(
    ([group, episodes]) => [group, new Set(episodes)] as const,
  )
  const precise = episodeEntries.length > 0
  const episodeSizes = new Map(
    Object.entries(local.sizes_by_episode || {}).map(([episode, size]) => [Number(episode), Number(size || 0)]),
  )
  const localSize = Number(local.size || 0)
  const wholeSeason = parts.length === 1
  let offset = 0
  const held = parts.map(part => {
    const count = part.episodeCount
    const expected = part.episodeNumbers || Array.from({ length: count }, (_, index) => offset + index + 1)
    offset += count
    const sizes = episodeSizes.size ? { sizesByEpisode: episodeSizes } : {}
    const size = expected.reduce((total, episode) => total + (episodeSizes.get(episode) || 0), 0)
    if (!precise) {
      const sorted = [...groups].sort()
      return { episodes: expected, ...sizes, named: [...sorted], partial: sorted, size }
    }
    const inPart = new Set(expected)
    const episodesByGroup = new Map<string, Set<number>>()
    for (const [group, episodes] of episodeEntries) {
      const owned = episodesByGroup.get(groupKey(group)) || new Set<number>()
      for (const episode of episodes) if (inPart.has(episode)) owned.add(episode)
      episodesByGroup.set(groupKey(group), owned)
    }
    return {
      episodes: expected,
      episodesByGroup,
      ...sizes,
      named: episodeEntries
        .filter(([, episodes]) => expected.length > 0 && expected.every(episode => episodes.has(episode)))
        .map(([group]) => group)
        .sort(),
      partial: episodeEntries
        .filter(([, episodes]) => expected.some(episode => episodes.has(episode)))
        .map(([group]) => group)
        .sort(),
      size,
    }
  })
  const totalEpisodes = parts.reduce((total, part) => total + part.episodeCount, 0)
  // The proportional estimate only stands in when per-episode file sizes are unavailable. When they exist, a part
  // summing to zero is genuinely unowned, so it stays at zero.
  if (!wholeSeason && localSize > 0 && totalEpisodes > 0 && !episodeSizes.size) {
    parts.forEach((part, index) => {
      if (!held[index].size) held[index].size = (localSize * part.episodeCount) / totalEpisodes
    })
  }
  const holdings = parts.map((part, index): PartHoldings => ({
    ...(local.files ? { files: local.files } : {}),
    ...(part.episodeNumbers ? { episodeNumbers: part.episodeNumbers } : {}),
    wholeSeason,
    ...held[index],
    ...(wholeSeason ? { size: localSize } : {}),
  }))
  return { holdings, precise }
}

export type HeldCandidate = Pick<ScopedCandidate, 'release' | 'scope'>

export interface Stretch {
  episodes: readonly number[]
  target?: HeldCandidate
  isBest: (candidate: HeldCandidate) => boolean
  dormant: boolean
}

export interface PartListing {
  candidates: readonly HeldCandidate[]
  target?: HeldCandidate
  isBest: (candidate: HeldCandidate) => boolean
  stretches?: readonly Stretch[]
}

export interface SettlementRule {
  strict: boolean
  acceptAlternatives: boolean
}

export interface PartOwnership {
  episodes?: {
    held: (candidate: HeldCandidate) => ReadonlySet<number>
    mismatchedSizes: (candidate: HeldCandidate) => Record<string, number> | undefined
    unsettled: ReadonlySet<number>
  }
  ownership: (candidate: HeldCandidate) => Ownership
  settled: boolean
  heldGroups: ReadonlySet<string>
}

export interface PartOwnershipReader {
  covered: (candidate: HeldCandidate) => ReadonlySet<number>
  held: (candidate: HeldCandidate) => ReadonlySet<number>
  sameListing: (left: HeldCandidate, right: HeldCandidate) => boolean
  listedInPublicMode: <Candidate extends HeldCandidate>(candidates: readonly Candidate[]) => Candidate[]
  settle: (listing: PartListing, rule: SettlementRule) => PartOwnership
}

interface EpisodeOwnership {
  held: Set<number>
  verified: Set<number>
  mismatched: Map<number, number>
}

const acceptedFiles = (scope: SeasonScope | undefined): SeasonScope['episode_files'] =>
  scope?.episode_files && [...scope.episode_files, ...(scope.alternate_cuts || [])]

function episodeChecker(holdings: PartHoldings, verify: boolean) {
  const files = new Map<number, number[]>()
  if (verify && (holdings.wholeSeason || holdings.episodeNumbers)) {
    for (const file of holdings.files || []) {
      if (!(file.size > 0)) continue
      for (const episode of file.episodes) files.set(episode, [...(files.get(episode) || []), file.size])
    }
  }
  return (candidate: HeldCandidate, covered: ReadonlySet<number>): EpisodeOwnership => {
    const named = holdings.episodesByGroup?.get(groupKey(candidate.release.releaseGroup))
    const placements = acceptedFiles(candidate.scope)
    const mapped = new Map<number, Set<number>>()
    const partial = new Map<number, Set<number>>()
    if (files.size) {
      const smaller = smallerPieces(candidate.scope?.episode_files)
      for (const { file, episodes } of placements ?? []) {
        if (!Number.isSafeInteger(file.length) || file.length <= 0) continue
        for (const episode of episodes)
          getOrCreate(smaller.has(file) ? partial : mapped, episode, () => new Set()).add(file.length)
      }
    }
    const unplaced = files.size && !placements ? listedSizes([candidate]) : undefined
    const held = new Set<number>()
    const verified = new Set<number>()
    const mismatched = new Map<number, number>()
    for (const episode of covered) {
      const local = files.get(episode)
      const sizes = mapped.get(episode) ?? unplaced
      if (sizes?.size && local) {
        if (local.every(size => sizes.has(size))) {
          held.add(episode)
          verified.add(episode)
        } else if (named?.has(episode) && !local.every(size => sizes.has(size) || partial.get(episode)?.has(size)))
          mismatched.set(
            episode,
            local.reduce((sum, size) => sum + size, 0),
          )
      } else if (named?.has(episode)) held.add(episode)
    }
    return { held, verified, mismatched }
  }
}

export function partOwnership(holdings: PartHoldings, verify: boolean): PartOwnershipReader {
  const episodes = holdings.episodes || []
  const all: ReadonlySet<number> = new Set(episodes)
  const covered = ({ scope }: HeldCandidate): ReadonlySet<number> => {
    if (!scope?.missing_episodes) return all
    const missing = new Set(scope.missing_episodes)
    return new Set(episodes.filter(episode => !missing.has(episode)))
  }
  const compare = releaseComparison()
  const sameListing = (left: HeldCandidate, right: HeldCandidate) => {
    if (left === right || (left.release === right.release && left.scope === right.scope)) return true
    if (!compare(left.release, right.release, true)) return false
    return sameEpisodes(covered(left), covered(right))
  }
  const byEpisode = holdings.episodesByGroup && episodes.length ? episodeChecker(holdings, verify) : undefined
  const held = (candidate: HeldCandidate): ReadonlySet<number> => {
    const expected = covered(candidate)
    return byEpisode ? byEpisode(candidate, expected).held : expected
  }
  const readWhole = (candidates: readonly HeldCandidate[]) => wholePartReading(holdings, candidates, verify, compare)

  const listedInPublicMode = <Candidate extends HeldCandidate>(candidates: readonly Candidate[]): Candidate[] => {
    if (!candidates.some(candidate => !isDownloadable(candidate.release))) return [...candidates]
    if (!byEpisode) {
      const scoped = candidates.map(candidate => ({ ...candidate, release: listedRelease(candidate) }))
      const { reason } = readWhole(scoped)
      return candidates.filter(
        (candidate, index) => isDownloadable(candidate.release) || releaseOwned({ ownership: reason(scoped[index]) }),
      )
    }
    const hasPublic = candidates.some(candidate => isDownloadable(candidate.release))
    return candidates.filter(candidate => {
      if (isDownloadable(candidate.release)) return true
      const heldCount = held(candidate).size
      return heldCount > 0 && (heldCount === covered(candidate).size || hasPublic)
    })
  }

  const settle = (listing: PartListing, rule: SettlementRule): PartOwnership => {
    const { candidates } = listing
    const settles = (candidate: HeldCandidate, lead: Pick<Stretch, 'target' | 'isBest'>) => {
      if (lead.target && sameListing(candidate, lead.target)) return true
      if (rule.strict && lead.target) return false
      return rule.acceptAlternatives || candidates.some(listed => lead.isBest(listed) && sameListing(listed, candidate))
    }
    const lead = { target: listing.target, isBest: listing.isBest }
    if (!byEpisode) {
      const reading = readWhole(candidates)
      const settled = candidates.some(
        candidate => releaseOwned({ ownership: reading.reason(candidate) }) && settles(candidate, lead),
      )
      return { ownership: reading.reason, heldGroups: reading.heldGroups, settled }
    }

    const readings = candidates.map(candidate => {
      const expected = covered(candidate)
      return {
        candidate,
        group: groupKey(candidate.release.releaseGroup),
        covered: expected,
        ...byEpisode(candidate, expected),
      }
    })
    // A sibling can explain a different size only for an episode it actually verifies. Its other episodes
    // cannot disprove the files this release contributed.
    const reasons = new Map<HeldCandidate, Ownership>()
    const heldByCandidate = new Map<HeldCandidate, ReadonlySet<number>>()
    const mismatchedByCandidate = new Map<HeldCandidate, Record<string, number>>()
    const heldGroups = new Set<string>()
    for (const { candidate, group, covered: expected, held, verified, mismatched } of readings) {
      const sibling = (episode: number) => readings.some(other => other.group === group && other.verified.has(episode))
      const unexplained = [...mismatched].filter(([episode]) => !sibling(episode))
      let reason: Ownership
      if (held.size && held.size === expected.size) reason = verified.size === held.size ? 'verified' : 'named'
      else if (unexplained.length) reason = 'mismatched'
      else if (held.size) reason = 'partial'
      else if (mismatched.size) reason = 'sibling'
      else reason = 'none'
      reasons.set(candidate, reason)
      heldByCandidate.set(candidate, held)
      if (reason === 'mismatched') mismatchedByCandidate.set(candidate, Object.fromEntries(unexplained))
      if (held.size === all.size && listing.isBest(candidate)) heldGroups.add(group)
    }
    const ownership = (candidate: HeldCandidate): Ownership => reasons.get(candidate) ?? 'none'
    const stretches = listing.stretches ?? [{ ...lead, episodes, dormant: false }]
    const allDormant = stretches.every(stretch => stretch.dormant)
    let anySettled = false
    const unsettled = new Set<number>()
    for (const stretch of stretches) {
      const accepted = readings.filter(({ candidate }) => settles(candidate, stretch))
      for (const episode of stretch.episodes) {
        if (accepted.some(({ held }) => held.has(episode))) anySettled = true
        else if (allDormant || !stretch.dormant) unsettled.add(episode)
      }
    }
    return {
      ownership,
      heldGroups,
      settled: anySettled && !unsettled.size,
      episodes: {
        held: candidate => heldByCandidate.get(candidate) ?? new Set<number>(),
        mismatchedSizes: candidate => mismatchedByCandidate.get(candidate),
        unsettled,
      },
    }
  }

  return { covered, held, sameListing, listedInPublicMode, settle }
}

function wholePartReading(
  holdings: PartHoldings,
  candidates: readonly HeldCandidate[],
  verify: boolean,
  compare: ReturnType<typeof releaseComparison>,
) {
  const verification =
    verify && (holdings.wholeSeason || holdings.episodeNumbers)
      ? verifyPart(holdings.files || [], holdings.episodeNumbers, holdings.named, candidates)
      : none()
  const keys = (groups: string[]) => new Set(groups.map(groupKey))
  const verified = keys(verification.verified)
  const mismatched = keys(verification.mismatched)
  const named = keys(holdings.named)
  const partial = keys(holdings.partial)
  const heldGroups = new Set(named)
  for (const group of [...verification.mismatched, ...verification.other]) heldGroups.delete(groupKey(group))
  for (const group of verification.verified) heldGroups.add(groupKey(group))

  const filesMatch = (candidate: HeldCandidate) =>
    verification.matches.some(matched => matched === candidate || compare(matched.release, candidate.release))
  const reason = (candidate: HeldCandidate): Ownership => {
    const group = groupKey(candidate.release.releaseGroup)
    if (filesMatch(candidate)) return 'verified'
    if (verification.matches.some(matched => groupKey(matched.release.releaseGroup) === group)) return 'sibling'
    if (verified.has(group)) return 'verified'
    if (mismatched.has(group)) return 'mismatched'
    if (named.has(group)) return 'named'
    if (partial.has(group)) return 'partial'
    return 'none'
  }
  return { reason, heldGroups }
}

interface PartVerification {
  verified: string[]
  mismatched: string[]
  other: string[]
  matches: HeldCandidate[]
}

const none = (): PartVerification => ({ verified: [], mismatched: [], other: [], matches: [] })

function listedSizes(candidates: readonly HeldCandidate[]): Set<number> {
  const sizes = new Set<number>()
  for (const { release, scope } of candidates) {
    const movie = scope?.movie_file
    for (const file of movie ? [movie] : release.source_files || []) {
      if (VIDEO_FILE.test(file.name) && Number.isSafeInteger(file.length) && file.length > 0) sizes.add(file.length)
    }
  }
  return sizes
}

/**
 * A group's name says who made a file, not which of its releases it is. The exact size tells them apart, because Sonarr
 * and Radarr import files unchanged. Nothing is concluded when either side lacks sizes.
 */
function verifyPart(
  files: LocalFile[],
  episodeNumbers: number[] | undefined,
  namedOwners: string[],
  candidates: readonly HeldCandidate[],
): PartVerification {
  if (!files.length || !candidates.length) return none()
  const expected = episodeNumbers ? new Set(episodeNumbers) : null
  const partFiles = expected ? files.filter(file => file.episodes.some(episode => expected.has(episode))) : files
  if (!partFiles.length || partFiles.some(file => !(file.size > 0))) return none()
  const covered = new Set(partFiles.flatMap(file => file.episodes))
  const complete = expected ? [...expected].every(episode => covered.has(episode)) : true
  const holds = (sizes: Set<number>) => sizes.size > 0 && complete && partFiles.every(file => sizes.has(file.size))

  const matches = candidates.filter(candidate => holds(listedSizes([candidate])))
  const byGroup = new Map<string, HeldCandidate[]>()
  for (const candidate of candidates) {
    const key = groupKey(candidate.release.releaseGroup)
    const list = byGroup.get(key)
    if (list) list.push(candidate)
    else byGroup.set(key, [candidate])
  }
  const owners = new Set(namedOwners.map(groupKey))
  const verified: string[] = []
  const mismatched: string[] = []
  const other: string[] = []
  for (const [group, releases] of byGroup) {
    const flagged = releases.filter(candidate => candidate.release.is_best)
    const sizes = listedSizes(flagged.length ? flagged : releases)
    if (!sizes.size) continue
    const name = releases[0].release.releaseGroup
    if (holds(sizes)) {
      verified.push(name)
      continue
    }
    if (!owners.has(group)) continue
    if (matches.some(match => groupKey(match.release.releaseGroup) === group)) {
      other.push(name)
      continue
    }
    const groupFiles = partFiles.filter(file => groupKey(file.group) === group)
    if (groupFiles.length && !groupFiles.every(file => sizes.has(file.size))) mismatched.push(name)
  }
  return verified.length || mismatched.length || other.length || matches.length
    ? { verified, mismatched, other, matches }
    : none()
}
