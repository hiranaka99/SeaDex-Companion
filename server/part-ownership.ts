import { VIDEO_FILE, releaseComparison } from '../shared/releases.js'
import type { Ownership } from '../shared/download-plan.js'
import { releaseOwned } from '../shared/release-ownership.js'
import { groupKey } from '../shared/season-parts.js'
import type { LocalFile, LocalSeason, ReleaseCandidate, SeasonScope } from './types.js'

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

export function seasonHoldings(
  local: LocalSeason,
  parts: readonly HeldPart[],
): { holdings: PartHoldings[]; precise: boolean } {
  const groups: string[] = [...(local.groups || [])]
  const episodeEntries = Object.entries(local.groups_by_episode || {})
    .map(
      ([group, episodes]) =>
        [group, new Set((episodes as unknown[]).map(Number).filter(episode => episode > 0))] as const,
    )
    .filter(([, episodes]) => episodes.size > 0)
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
    if (!precise) {
      const sorted = [...groups].sort()
      return { episodes: expected, named: [...sorted], partial: sorted, size: 0 }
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
      ...(episodeSizes.size ? { sizesByEpisode: episodeSizes } : {}),
      named: episodeEntries
        .filter(([, episodes]) => expected.length > 0 && expected.every(episode => episodes.has(episode)))
        .map(([group]) => group)
        .sort(),
      partial: episodeEntries
        .filter(([, episodes]) => expected.some(episode => episodes.has(episode)))
        .map(([group]) => group)
        .sort(),
      size: expected.reduce((total, episode) => total + (episodeSizes.get(episode) || 0), 0),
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

export interface Stretch {
  episodes: readonly number[]
  target?: ReleaseCandidate
  isBest(release: ReleaseCandidate): boolean
  dormant: boolean
}

export interface PartListing {
  target: ReleaseCandidate
  alternatives: ReleaseCandidate[]
  blocked: boolean
  isBest(release: ReleaseCandidate): boolean
  covered?(release: ReleaseCandidate): ReadonlySet<number> | undefined
  episodeFiles?(release: ReleaseCandidate): SeasonScope['episode_files']
  movieFile?: (release: ReleaseCandidate) => SeasonScope['movie_file']
  sameListing?: (left: ReleaseCandidate, right: ReleaseCandidate) => boolean
  stretches?: readonly Stretch[]
}

export interface SettlementRule {
  strict: boolean
  acceptAlternatives: boolean
  verify: boolean
}

export interface PartOwnership {
  episodes?: {
    held(release: ReleaseCandidate): ReadonlySet<number>
    unsettled: ReadonlySet<number>
  }
  ownership(release: ReleaseCandidate): Ownership
  settled: boolean
  heldGroups: ReadonlySet<string>
}

interface EpisodeOwnership {
  held: Set<number>
  verified: Set<number>
  mismatched: Set<number>
}

export function episodeOwnership(holdings: PartHoldings, verify: boolean) {
  const files = new Map<number, number[]>()
  if (verify && (holdings.wholeSeason || holdings.episodeNumbers)) {
    for (const file of holdings.files || []) {
      if (!(file.size > 0)) continue
      for (const episode of file.episodes) files.set(episode, [...(files.get(episode) || []), file.size])
    }
  }
  return (
    release: ReleaseCandidate,
    covered: ReadonlySet<number>,
    placements?: SeasonScope['episode_files'],
  ): EpisodeOwnership => {
    const named = holdings.episodesByGroup?.get(groupKey(release.releaseGroup))
    const mapped = new Map<number, Set<number>>()
    if (files.size)
      for (const { file, episodes } of placements ?? []) {
        if (!Number.isSafeInteger(file.length) || file.length <= 0) continue
        for (const episode of episodes) {
          const sizes = mapped.get(episode) ?? new Set<number>()
          sizes.add(file.length)
          mapped.set(episode, sizes)
        }
      }
    const unplaced = files.size && !placements ? listedSizes([release]) : undefined
    const held = new Set<number>()
    const verified = new Set<number>()
    const mismatched = new Set<number>()
    for (const episode of covered) {
      const local = files.get(episode)
      const sizes = mapped.get(episode) ?? unplaced
      if (sizes?.size && local) {
        if (local.every(size => sizes.has(size))) {
          held.add(episode)
          verified.add(episode)
        } else if (named?.has(episode)) mismatched.add(episode)
      } else if (named?.has(episode)) held.add(episode)
    }
    return { held, verified, mismatched }
  }
}

export function partOwnership(holdings: PartHoldings, listing: PartListing, rule: SettlementRule): PartOwnership {
  const candidates = [listing.target, ...listing.alternatives]
  const compare = releaseComparison()
  const same = listing.sameListing ?? ((left, right) => compare(left, right, true))
  const settles = (release: ReleaseCandidate, lead: Pick<Stretch, 'target' | 'isBest'>) => {
    if (lead.target && same(release, lead.target)) return true
    if (rule.strict && lead.target) return false
    return rule.acceptAlternatives || candidates.some(listed => lead.isBest(listed) && same(listed, release))
  }
  const lead = { ...listing, target: listing.blocked ? undefined : listing.target }
  if (!holdings.episodesByGroup || !holdings.episodes?.length) {
    const settlesPart = (release: ReleaseCandidate) => settles(release, lead)
    return wholePartOwnership(holdings, candidates, rule.verify, settlesPart, listing.movieFile)
  }

  const all = new Set(holdings.episodes)
  const check = episodeOwnership(holdings, rule.verify)
  const readings = candidates.map(release => {
    const covered = listing.covered?.(release) ?? all
    return {
      release,
      group: groupKey(release.releaseGroup),
      covered,
      ...check(release, covered, listing.episodeFiles?.(release)),
    }
  })
  // A sibling can explain a different size only for an episode it actually verifies. Its other episodes
  // cannot disprove the files this release contributed.
  const reasons = new Map<ReleaseCandidate, Ownership>()
  const heldGroups = new Set<string>()
  for (const { release, group, covered, held, verified, mismatched } of readings) {
    const sibling = (episode: number) => readings.some(other => other.group === group && other.verified.has(episode))
    let reason: Ownership
    if (held.size && held.size === covered.size) reason = verified.size === held.size ? 'verified' : 'named'
    else if ([...mismatched].some(episode => !sibling(episode))) reason = 'mismatched'
    else if (held.size) reason = 'partial'
    else if (mismatched.size) reason = 'sibling'
    else reason = 'none'
    reasons.set(release, reason)
    if (held.size === all.size && listing.isBest(release)) heldGroups.add(group)
  }
  const ownership = (release: ReleaseCandidate): Ownership => reasons.get(release) ?? 'none'
  const stretches = listing.stretches ?? [{ ...lead, episodes: holdings.episodes, dormant: false }]
  let anySettled = false
  const unsettled = new Set<number>()
  for (const stretch of stretches) {
    const accepted = readings.filter(({ release }) => settles(release, stretch))
    for (const episode of stretch.episodes) {
      if (accepted.some(({ held }) => held.has(episode))) anySettled = true
      else if (!stretch.dormant) unsettled.add(episode)
    }
  }
  return {
    ownership,
    heldGroups,
    settled: anySettled && !unsettled.size,
    episodes: {
      held: release => readings.find(reading => reading.release === release)?.held ?? new Set<number>(),
      unsettled,
    },
  }
}

function wholePartOwnership(
  holdings: PartHoldings,
  candidates: ReleaseCandidate[],
  verify: boolean,
  settles: (release: ReleaseCandidate) => boolean,
  movieFile: PartListing['movieFile'],
): PartOwnership {
  const verification =
    verify && (holdings.wholeSeason || holdings.episodeNumbers)
      ? verifyPart(holdings.files || [], holdings.episodeNumbers, holdings.named, candidates, movieFile)
      : none()
  const keys = (groups: string[]) => new Set(groups.map(groupKey))
  const verified = keys(verification.verified)
  const mismatched = keys(verification.mismatched)
  const named = keys(holdings.named)
  const partial = keys(holdings.partial)
  const heldGroups = new Set(named)
  for (const group of [...verification.mismatched, ...verification.other]) heldGroups.delete(groupKey(group))
  for (const group of verification.verified) heldGroups.add(groupKey(group))

  const same = releaseComparison()
  const filesMatch = (release: ReleaseCandidate) => verification.matches.some(matched => same(matched, release))
  const ownership = (release: ReleaseCandidate): Ownership => {
    const group = groupKey(release.releaseGroup)
    if (filesMatch(release)) return 'verified'
    if (verification.matches.some(matched => groupKey(matched.releaseGroup) === group)) return 'sibling'
    if (verified.has(group)) return 'verified'
    if (mismatched.has(group)) return 'mismatched'
    if (named.has(group)) return 'named'
    if (partial.has(group)) return 'partial'
    return 'none'
  }
  const settled = candidates.some(release => releaseOwned({ ownership: ownership(release) }) && settles(release))
  return { ownership, heldGroups, settled }
}

interface PartVerification {
  verified: string[]
  mismatched: string[]
  other: string[]
  matches: ReleaseCandidate[]
}

const none = (): PartVerification => ({ verified: [], mismatched: [], other: [], matches: [] })

function listedSizes(candidates: ReleaseCandidate[], movieFile?: PartListing['movieFile']): Set<number> {
  const sizes = new Set<number>()
  for (const candidate of candidates) {
    const movie = movieFile?.(candidate)
    for (const file of movie ? [movie] : candidate.source_files || []) {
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
  candidates: ReleaseCandidate[],
  movieFile: PartListing['movieFile'],
): PartVerification {
  if (!files.length || !candidates.length) return none()
  const expected = episodeNumbers ? new Set(episodeNumbers) : null
  const partFiles = expected ? files.filter(file => file.episodes.some(episode => expected.has(episode))) : files
  if (!partFiles.length || partFiles.some(file => !(file.size > 0))) return none()
  const covered = new Set(partFiles.flatMap(file => file.episodes))
  const complete = expected ? [...expected].every(episode => covered.has(episode)) : true
  const holds = (sizes: Set<number>) => sizes.size > 0 && complete && partFiles.every(file => sizes.has(file.size))

  const matches = candidates.filter(candidate => holds(listedSizes([candidate], movieFile)))
  const byGroup = new Map<string, ReleaseCandidate[]>()
  for (const candidate of candidates)
    byGroup.set(groupKey(candidate.releaseGroup), [...(byGroup.get(groupKey(candidate.releaseGroup)) || []), candidate])
  const owners = new Set(namedOwners.map(groupKey))
  const verified: string[] = []
  const mismatched: string[] = []
  const other: string[] = []
  for (const [group, releases] of byGroup) {
    const flagged = releases.filter(release => release.is_best)
    const sizes = listedSizes(flagged.length ? flagged : releases, movieFile)
    if (!sizes.size) continue
    const name = releases[0].releaseGroup
    if (holds(sizes)) {
      verified.push(name)
      continue
    }
    if (!owners.has(group)) continue
    if (matches.some(match => groupKey(match.releaseGroup) === group)) {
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
