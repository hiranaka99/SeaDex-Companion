import { VIDEO_FILE, releaseComparison } from '../shared/releases.js'
import type { Ownership } from '../shared/download-plan.js'
import { groupKey } from '../shared/season-parts.js'
import type { LocalFile, LocalSeason, ReleaseCandidate } from './types.js'

/** What the library holds of one part. */
export interface PartHoldings {
  /** The season's library files, each with its size and episodes; absent when the library reports none. */
  files?: LocalFile[]
  /** The part's Sonarr episodes, which pick the part's files out of the season's; absent when they are not known. */
  episodeNumbers?: number[]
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
      return { named: [...sorted], partial: sorted, size: 0 }
    }
    return {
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
}

/** What the release preferences let settle a part. */
export interface SettlementRule {
  /** Only the target settles the part. */
  strict: boolean
  /** Any listed release settles the part. */
  acceptAlternatives: boolean
  /** Compare the library's file sizes with the listed releases before judging by names. */
  verify: boolean
}

export interface PartOwnership {
  /** Why the library holds this listed release of the part, or does not. */
  ownership(release: ReleaseCandidate): Ownership
  /** The part is a settled part: the library holds a release of it that settles it. */
  settled: boolean
  /** The release groups the library holds the part by, once their files are compared, in lower case. */
  heldGroups: ReadonlySet<string>
}

/**
 * Ownership of one part: why the library holds each of its listed releases, and whether it holds one that settles
 * the part. A release group's name says who made a file, not which of the group's releases it is, so where the
 * library and SeaDex both report file sizes, the sizes decide (`verifyPart`), and names decide only where they do
 * not. Settling is judged per release, never per group: holding a group's other release does not settle a part its
 * target is wanted for.
 */
export function partOwnership(holdings: PartHoldings, listing: PartListing, rule: SettlementRule): PartOwnership {
  const candidates = [listing.target, ...listing.alternatives]
  const verification =
    rule.verify && (holdings.wholeSeason || holdings.episodeNumbers)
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
  const replacesUnreachable = (release: ReleaseCandidate) =>
    listing.replacedUnreachable && same(release, listing.target, true)
  const settles = (release: ReleaseCandidate) =>
    rule.strict && !listing.blocked
      ? same(release, listing.target, true)
      : rule.acceptAlternatives ||
        replacesUnreachable(release) ||
        candidates.some(listed => listing.isBest(listed) && same(listed, release, true))
  const held = (release: ReleaseCandidate) => ['verified', 'named'].includes(ownership(release))
  return {
    ownership,
    settled: candidates.some(release => held(release) && settles(release)),
    heldGroups,
  }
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
