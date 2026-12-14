import { VIDEO_FILE, releaseComparison } from '../shared/releases.js'
import type { Ownership } from '../shared/download-plan.js'
import { releaseOwned } from '../shared/release-ownership.js'
import { groupKey } from '../shared/season-parts.js'
import type { LocalFile, LocalSeason, ReleaseCandidate, SeasonScope } from './types.js'

/** What the library holds of one part. */
export interface PartHoldings {
  /** The season's library files, each with its size and episodes; absent when the library reports none. */
  files?: LocalFile[]
  /** The part's Sonarr episodes, which pick the part's files out of the season's; absent when they are not known. */
  episodeNumbers?: number[]
  /** The part's Sonarr episodes as its holdings are read: its `episodeNumbers`, or the stretch of the season its count takes. */
  episodes?: number[]
  /** The part's episodes each release group holds, by its group key, where Sonarr names a group per episode. */
  episodesByGroup?: ReadonlyMap<string, ReadonlySet<number>>
  sizesByEpisode?: ReadonlyMap<number, number>
  /** The part is its season's only one, so every file of the season is the part's. */
  wholeSeason: boolean
  /** Release groups holding every episode of the part, by the names of the files. */
  named: string[]
  /** Release groups holding any episode of the part, by the names of the files. */
  partial: string[]
  /** The size of the part's files in the library: of a season's only part, the season's size. */
  size: number
}

/** The episodes of one part of a season, as the season layout gives them. */
export interface HeldPart {
  /** The Sonarr episodes the part holds, or AniList's count for it when Sonarr's episodes of the season are unknown. */
  episodeCount: number
  /** The part's Sonarr episode numbers in the season, when they are known. */
  episodeNumbers?: number[]
}

/**
 * What the library holds of each part of a season, in the season's order. Release groups hold a part by the groups
 * Sonarr names per episode when it does (`precise`), else by the season's groups for every part. A part's size is
 * the size of its episodes' files; without per-episode sizes, a part of several is given its share of the season's
 * size by episode count. A season's only part is the whole season, and takes the season's size.
 */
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

/**
 * A stretch of a part's episodes that the same listed releases cover, and
 * what settles them. Episodes no listed release covers are in none.
 */
export interface Stretch {
  /** The part's episodes these releases cover. */
  episodes: readonly number[]
  /** Their target among the releases covering them; absent when the preferences or the episode order exclude every one. */
  target?: ReleaseCandidate
  /** The target took the place of a release on a tracker Prowlarr cannot reach. */
  replacedUnreachable: boolean
  /** The release counts as best for these episodes: SeaDex marks it so, or none covering them is marked and it is the pick. */
  isBest(release: ReleaseCandidate): boolean
  /**
   * No release the preferences allow covers these episodes, and SeaDex's own pick of them fits the series' episode
   * order: unsettled, they are not held against the part, as a part outside preferences is not.
   */
  dormant: boolean
}

/** How the part's releases are listed: the pick decides this, ownership does not. */
export interface PartListing {
  /** The part's target, or SeaDex's own pick when the release preferences rule out every release. */
  target: ReleaseCandidate
  alternatives: ReleaseCandidate[]
  /** The release preferences or the episode order exclude every release of the part. */
  blocked: boolean
  /** The target took the place of a release on a tracker Prowlarr cannot reach. */
  replacedUnreachable: boolean
  /** The release is listed as one of SeaDex's best releases of the part. */
  isBest(release: ReleaseCandidate): boolean
  /** The release's covered episodes, where its season scope says which of the part's episodes it holds. */
  covered?(release: ReleaseCandidate): ReadonlySet<number> | undefined
  episodeFiles?(release: ReleaseCandidate): SeasonScope['episode_files']
  sameListing?: (left: ReleaseCandidate, right: ReleaseCandidate) => boolean
  /** The stretches with distinct choices, omitted when one choice applies to every episode. */
  stretches?: readonly Stretch[]
}

/** What the release preferences let settle a part. */
export interface SettlementRule {
  /** Only the target for each episode settles it. */
  strict: boolean
  /** Any listed release can settle the episodes it covers. */
  acceptAlternatives: boolean
  /** Compare the library's file sizes with the listed releases before judging by names. */
  verify: boolean
}

export interface PartOwnership {
  /** Episode evidence is absent for a whole-part judgement. */
  episodes?: {
    held(release: ReleaseCandidate): ReadonlySet<number>
    unsettled: ReadonlySet<number>
  }
  /** Why the library holds this listed release of the part, or does not. */
  ownership(release: ReleaseCandidate): Ownership
  /** The library holds releases that together settle the part. */
  settled: boolean
  /** The release groups the library holds the part by, once their files are compared, in lower case. */
  heldGroups: ReadonlySet<string>
}

/** The files and group names that identify the episodes held from one release. */
interface EpisodeOwnership {
  held: Set<number>
  verified: Set<number>
  mismatched: Set<number>
}

/**
 * Index the part's local files once. Each release is checked independently, including a partial hold of a
 * longer release. A size wins over the group name only on the episodes linked to that file.
 */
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
    // Only fall back to a release-wide fingerprint when the episode map could not place the files.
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

/**
 * A part is settled by the releases allowed for each episode. Where Sonarr gives no groups per episode,
 * the same rules apply to the whole part, preserving the season's name and file-size checks.
 */
export function partOwnership(holdings: PartHoldings, listing: PartListing, rule: SettlementRule): PartOwnership {
  const candidates = [listing.target, ...listing.alternatives]
  const compare = releaseComparison()
  const same = listing.sameListing ?? ((left, right) => compare(left, right, true))
  const settles = (release: ReleaseCandidate, lead: Pick<Stretch, 'target' | 'replacedUnreachable' | 'isBest'>) => {
    if (rule.strict && lead.target) return same(release, lead.target)
    return (
      rule.acceptAlternatives ||
      (lead.replacedUnreachable && !!lead.target && same(release, lead.target)) ||
      candidates.some(listed => lead.isBest(listed) && same(listed, release))
    )
  }
  const lead = { ...listing, target: listing.blocked ? undefined : listing.target }
  if (!holdings.episodesByGroup || !holdings.episodes?.length) {
    return wholePartOwnership(holdings, candidates, rule.verify, release => settles(release, lead))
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

/** Without per-episode groups the library can identify releases only against the part as a whole. */
function wholePartOwnership(
  holdings: PartHoldings,
  candidates: ReleaseCandidate[],
  verify: boolean,
  settles: (release: ReleaseCandidate) => boolean,
): PartOwnership {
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
  // Holding another of a group's releases is not holding the group's best release.
  for (const group of [...verification.mismatched, ...verification.other]) heldGroups.delete(groupKey(group))
  for (const group of verification.verified) heldGroups.add(groupKey(group))

  // The part's releases are compared with one another again for every release asked about.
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
  /** Release groups whose listed files are exactly the files in the library. */
  verified: string[]
  /** Release groups the library files are named after, although their sizes differ from every release the group has listed. */
  mismatched: string[]
  /** Release groups the library files are named after, whose files are another of the group's listed releases, not its best one. */
  other: string[]
  /** The listed releases whose video files are exactly the files in the library. */
  matches: ReleaseCandidate[]
}

const none = (): PartVerification => ({ verified: [], mismatched: [], other: [], matches: [] })

/** Exact sizes of the video files a release lists. Extras and subtitles never identify an episode. */
function listedSizes(candidates: ReleaseCandidate[]): Set<number> {
  const sizes = new Set<number>()
  for (const candidate of candidates)
    for (const file of candidate.source_files || []) {
      if (VIDEO_FILE.test(file.name) && Number.isSafeInteger(file.length) && file.length > 0) sizes.add(file.length)
    }
  return sizes
}

/**
 * Compares the library files of one season or part with the releases it lists of its SeaDex entry's release list.
 * A release group's name says who made a file, not which of the group's releases it is:
 * an earlier batch, or the group's WEB release beside its BD release, carries the same name.
 * The exact file size tells them apart, because Sonarr and Radarr import files unchanged.
 *
 * Nothing is concluded when either side lacks file sizes.
 */
function verifyPart(
  files: LocalFile[],
  episodeNumbers: number[] | undefined,
  namedOwners: string[],
  candidates: ReleaseCandidate[],
): PartVerification {
  if (!files.length || !candidates.length) return none()
  const expected = episodeNumbers ? new Set(episodeNumbers) : null
  const partFiles = expected ? files.filter(file => file.episodes.some(episode => expected.has(episode))) : files
  if (!partFiles.length || partFiles.some(file => !(file.size > 0))) return none()
  const covered = new Set(partFiles.flatMap(file => file.episodes))
  const complete = expected ? [...expected].every(episode => covered.has(episode)) : true
  const holds = (sizes: Set<number>) => sizes.size > 0 && complete && partFiles.every(file => sizes.has(file.size))

  const matches = candidates.filter(candidate => holds(listedSizes([candidate])))
  const byGroup = new Map<string, ReleaseCandidate[]>()
  for (const candidate of candidates)
    byGroup.set(groupKey(candidate.releaseGroup), [...(byGroup.get(groupKey(candidate.releaseGroup)) || []), candidate])
  const owners = new Set(namedOwners.map(groupKey))
  const verified: string[] = []
  const mismatched: string[] = []
  const other: string[] = []
  for (const [group, releases] of byGroup) {
    // A group's best release is the one that has to be owned; its other uploads are different releases.
    const flagged = releases.filter(release => release.is_best)
    const sizes = listedSizes(flagged.length ? flagged : releases)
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
