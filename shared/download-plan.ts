import { INFO_HASH_PATTERN } from './ids.js'
import type { EstimatableRelease } from './download-estimate.js'
import type { EpisodeSelection, ExclusionKind, Ownership, PartRecord } from './contracts.js'
import { fileSummary, namedFiles } from './file-summaries.js'
import { sameEpisodes } from './releases.js'
import { releaseOwned } from './release-ownership.js'
import { seasonIgnoreKind, seasonPart, seasonParts, unavailableParts, type SeasonPart } from './season-parts.js'
import { upgradeAvailable } from './season-status.js'

export type { Ownership }

/** Trimmed by index: an expression anchored at the end reads a long run of slashes again from each of them. */
function trimSlashes(path: string): string {
  let start = 0
  let end = path.length
  while (start < end && path[start] === '/') start += 1
  while (end > start && path[end - 1] === '/') end -= 1
  return path.slice(start, end)
}

export const normalizeTorrentPath = (path: string): string =>
  trimSlashes(path.replace(/\\/g, '/').replace(/^\.\//, '')).toLowerCase()
/** Tells whether two normalized paths differ only by leading folders, such as a torrent's root folder. */
export const sameTrailingPath = (left: string, right: string): boolean =>
  left.endsWith(`/${right}`) || right.endsWith(`/${left}`)
export function torrentPathNormalizer(): (path: string) => string {
  const normalized = new Map<string, string>()
  return path => {
    let value = normalized.get(path)
    if (value === undefined) {
      value = normalizeTorrentPath(path)
      normalized.set(path, value)
    }
    return value
  }
}
export const torrentHashes = (release: EstimatableRelease): string[] => [
  ...new Set(release.info_hashes.map(hash => hash.toLowerCase()).filter(hash => INFO_HASH_PATTERN.test(hash))),
]
/** `info_hashes` leaves out the torrents that hold none of the release's selected files. */
export const listedHashes = (release: {
  info_hashes?: string[]
  torrent_files?: readonly { hash: string }[]
}): string[] =>
  torrentHashes({
    info_hashes: [...(release.info_hashes || []), ...(release.torrent_files || []).map(torrent => torrent.hash)],
  })
export const isDownloadable = (release: Pick<EstimatableRelease, 'info_hashes'>): boolean =>
  torrentHashes(release).length > 0

export interface RecommendationRelease extends EstimatableRelease {
  kind: 'best' | 'alt'
  part?: string
  releaseGroup: string
  torrent_available: boolean
  dual_audio?: boolean
  target?: boolean
  episode_selection?: EpisodeSelection
  ownership?: Ownership
  excluded_by?: string
  excluded_kind?: ExclusionKind
}

/**
 * A release excluded for its episode numbering cannot be downloaded at all, not even on its own: Sonarr would
 * import its files onto the wrong episodes. No Usenet lookup or search is started for it either.
 */
export const releaseForbidden = (release: Pick<RecommendationRelease, 'excluded_kind'>): boolean =>
  release.excluded_kind === 'episode_order'

export interface RecommendationSeason<R extends RecommendationRelease = RecommendationRelease> {
  key: string
  status: string
  upgrade_available?: boolean
  excluded?: boolean
  precise_part_ownership?: boolean
  have?: string[]
  parts?: PartRecord[]
  releases: R[]
}

export const seasonIgnored = (season: Pick<RecommendationSeason, 'excluded'>): boolean =>
  seasonIgnoreKind(season) !== undefined

export const partIgnored = (
  season: Pick<RecommendationSeason, 'excluded'>,
  part: Pick<SeasonPart, 'ignored'> | undefined,
): boolean => seasonIgnored(season) || part?.ignored === true

export const anyPartIgnored = (season: RecommendationSeason): boolean =>
  seasonIgnored(season) || seasonParts(season).some(part => part.ignored)

export const releaseIgnored = (season: RecommendationSeason, release: Pick<RecommendationRelease, 'part'>): boolean =>
  partIgnored(season, seasonPart(season, release.part))

export const requiresWholeRelease = (release: Pick<RecommendationRelease, 'episode_selection'>): boolean =>
  release.episode_selection?.scope === 'inseparable'

export const selectedEpisodes = (selection: EpisodeSelection): number[] =>
  selection.wanted.length ? selection.wanted : selection.target

export function needsFileSelection(selection: EpisodeSelection): boolean {
  const selected = selectedEpisodes(selection)
  const covered = new Set(selection.covered)
  return selected.length > 0 && !sameEpisodes(new Set(selected), covered)
}

export function leadsSelection(release: Pick<RecommendationRelease, 'target' | 'episode_selection'>): boolean {
  const selection = release.episode_selection
  return Boolean(release.target && (!selection?.wanted.length || selection.target.includes(selection.wanted[0])))
}

export const releaseOffered = (
  release: Pick<RecommendationRelease, 'kind' | 'target' | 'excluded_by' | 'episode_selection'>,
): boolean =>
  !release.excluded_by &&
  (release.kind === 'best' || release.target === true) &&
  (!release.episode_selection || (release.episode_selection.wanted.length > 0 && !requiresWholeRelease(release)))

export function targetKey(release: Pick<RecommendationRelease, 'part' | 'episode_selection'>): string {
  const wanted = release.episode_selection?.wanted
  return wanted?.length ? JSON.stringify([release.part || '', wanted]) : release.part || ''
}

export type UnwantedReason = 'no_upgrade' | 'ignored' | 'not_offered' | 'ignored_part' | 'owned' | 'settled'

export function unwantedReason(season: RecommendationSeason, index: number): UnwantedReason | undefined {
  const release = season.releases[index]
  if (!upgradeAvailable(season)) return 'no_upgrade'
  if (seasonIgnored(season)) return 'ignored'
  if (!release || !releaseOffered(release)) return 'not_offered'
  const part = seasonPart(season, release.part)
  if (part?.ignored) return 'ignored_part'
  if (releaseOwned(release)) return 'owned'
  if (part?.settled) return 'settled'
  return undefined
}

/**
 * Options with a public torrent leave out those without one, but for a target that is the only one with dual audio (ADR
 * 0002).
 */
export function wantedParts<R extends RecommendationRelease>(
  season: RecommendationSeason<R>,
): { part: string; options: { index: number; release: R }[]; torrent_available: boolean }[] {
  if (!upgradeAvailable(season) || seasonIgnored(season)) return []
  const byKey = new Map(seasonParts(season).map(part => [part.key, part]))
  const parts = new Map<string, { index: number; release: R }[]>()
  season.releases.forEach((release, index) => {
    const part = byKey.get(release.part || '')
    if (!part || part.settled || releaseOwned(release)) return
    if (!releaseOffered(release) || part.ignored) return
    const key = targetKey(release)
    parts.set(key, [...(parts.get(key) || []), { index, release }])
  })
  return [...parts.values()]
    .map(offered => {
      const part = offered[0].release.part || ''
      const options = [...offered].sort(
        (left, right) => Number(leadsSelection(right.release)) - Number(leadsSelection(left.release)),
      )
      const available = options.filter(({ release }) => release.torrent_available && torrentHashes(release).length > 0)
      const [lead] = options
      const onlyDual =
        leadsSelection(lead.release) && lead.release.dual_audio && !available.some(option => option.release.dual_audio)
      const kept = available.length && onlyDual ? [lead, ...available] : available
      return { part, options: kept.length ? kept : options, torrent_available: available.length > 0 }
    })
    .sort((a, b) =>
      a.part === b.part
        ? (a.options[0].release.episode_selection?.wanted[0] ?? 0) -
          (b.options[0].release.episode_selection?.wanted[0] ?? 0)
        : 0,
    )
}

export const hasUnignoredUnavailablePart = (season: RecommendationSeason): boolean =>
  unavailableParts(season).some(part => !partIgnored(season, part))

export interface PlannedTorrent {
  hash: string
  category: string
  labels: string[]
  releases: EstimatableRelease[]
  /** Undefined means the whole torrent. Otherwise paths are scoped to this hash. */
  selectedFiles?: string[]
}

export function planTorrents(
  selections: readonly { release: EstimatableRelease; category: string; label?: string }[],
  normalize: (path: string) => string = torrentPathNormalizer(),
): PlannedTorrent[] {
  const plan = new Map<string, PlannedTorrent>()
  const scopes = new Map<string, Map<string, string>>()
  for (const { release, category, label } of selections) {
    const wanted = release.selected_files?.map(name => [normalize(name), name] as const)
    const catalogs = (wanted?.length ? release.torrent_files || [] : []).map(catalog => ({
      hash: catalog.hash.toLowerCase(),
      paths: namedFiles(catalog).map(file => normalize(file.name)),
      hasFiles: fileSummary(catalog).file_count > 0,
    }))
    const allPaths = wanted?.length ? new Set(catalogs.flatMap(catalog => catalog.paths)) : undefined
    const hashes = torrentHashes(release)
    const completeScope =
      allPaths &&
      hashes.every(hash => catalogs.some(catalog => catalog.hash === hash && catalog.hasFiles)) &&
      wanted?.every(([path]) => allPaths.has(path))
    for (const hash of hashes) {
      const ownPaths =
        completeScope && new Set(catalogs.filter(catalog => catalog.hash === hash).flatMap(catalog => catalog.paths))
      const selected = ownPaths ? wanted?.filter(([path]) => ownPaths.has(path)) : wanted
      if (release.selected_files?.length && !selected?.length) continue
      const existing = plan.get(hash)
      if (!existing) {
        const scope = selected?.length ? new Map(selected) : undefined
        plan.set(hash, {
          hash,
          category,
          labels: label ? [label] : [],
          releases: [release],
          ...(scope ? { selectedFiles: [...scope.values()] } : {}),
        })
        if (scope) scopes.set(hash, scope)
        continue
      }
      existing.releases.push(release)
      if (label && !existing.labels.includes(label)) existing.labels.push(label)
      const scope = scopes.get(hash)
      if (!selected?.length) {
        delete existing.selectedFiles
        scopes.delete(hash)
      } else if (scope) {
        for (const [path, name] of selected) scope.set(path, name)
        existing.selectedFiles = [...scope.values()]
      }
    }
  }
  return [...plan.values()]
}
