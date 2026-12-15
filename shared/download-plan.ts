import { INFO_HASH_PATTERN } from './ids.js'
import type { EstimatableRelease } from './download-estimate.js'
import type { EpisodeSelection, ExclusionKind, Ownership, PartRecord } from './contracts.js'
import { fileSummary, namedFiles } from './file-summaries.js'
import { sameEpisodes } from './releases.js'
import { releaseOwned } from './release-ownership.js'
import { seasonIgnoreKind, seasonPart, seasonParts, type SeasonPart } from './season-parts.js'
import { upgradeAvailable } from './season-status.js'

export type { Ownership }

export const normalizeTorrentPath = (path: string): string =>
  path
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase()
/**
 * Normalizes torrent paths the way `normalizeTorrentPath` does, each distinct path once for as long as the returned
 * function is kept: planning and estimation meet the same file names again while they merge scopes.
 */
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
/** The release has a torrent anyone can fetch: a public info hash, which a private-tracker release lacks. */
export const isDownloadable = (release: Pick<EstimatableRelease, 'info_hashes'>): boolean =>
  torrentHashes(release).length > 0

export interface RecommendationRelease extends EstimatableRelease {
  kind: 'best' | 'alt'
  part?: string
  releaseGroup: string
  torrent_available: boolean
  dual_audio?: boolean
  /** The download target the saved preferences pick for the part. */
  target?: boolean
  episode_selection?: EpisodeSelection
  /** Why the library holds this release, or does not; absent means `none`. */
  ownership?: Ownership
  /** Set when this release is never offered for download. */
  excluded_by?: string
  /** What kind of reason `excluded_by` gives; absent on results saved before kinds existed. */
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
  /** The season's parts in layout order, as the season-parts reader reads them. */
  parts?: PartRecord[]
  releases: R[]
}

/** Whether the user ignored this whole season (an ignored part leaves the season not Ignored). */
export const seasonIgnored = (season: Pick<RecommendationSeason, 'excluded'>): boolean =>
  seasonIgnoreKind(season) !== undefined

/**
 * Whether the user ignored this part of the season, as the season-parts reader gives it: on its own, or with its whole
 * season, which ignores every part.
 */
export const partIgnored = (
  season: Pick<RecommendationSeason, 'excluded'>,
  part: Pick<SeasonPart, 'ignored'> | undefined,
): boolean => seasonIgnored(season) || part?.ignored === true

/** Whether the user ignored this release's season, or its part of the season. */
export const releaseIgnored = (season: RecommendationSeason, release: Pick<RecommendationRelease, 'part'>): boolean =>
  partIgnored(season, seasonPart(season, release.part))

/** A video spanning unwanted episodes, or a selection without an exact file list, needs an explicit whole send. */
export const requiresWholeRelease = (release: Pick<RecommendationRelease, 'episode_selection'>): boolean =>
  release.episode_selection?.scope === 'inseparable'

/** Episodes selected for this row, including manual re-downloads of settled targets. */
export const selectedEpisodes = (selection: EpisodeSelection): number[] =>
  selection.wanted.length ? selection.wanted : selection.target

/** Whether the selected episodes differ from the episodes of this listing. */
export function needsFileSelection(selection: EpisodeSelection): boolean {
  const selected = selectedEpisodes(selection)
  const covered = new Set(selection.covered)
  return selected.length > 0 && !sameEpisodes(new Set(selected), covered)
}

/** A best release may be an option for another target once its own episodes are settled. */
export function leadsSelection(release: Pick<RecommendationRelease, 'target' | 'episode_selection'>): boolean {
  const selection = release.episode_selection
  return Boolean(release.target && (!selection?.wanted.length || selection.target.includes(selection.wanted[0])))
}

/** Whether bulk download may offer this release for the wanted episodes of a target. */
export const releaseOffered = (
  release: Pick<RecommendationRelease, 'kind' | 'target' | 'excluded_by' | 'episode_selection'>,
): boolean =>
  !release.excluded_by &&
  (release.kind === 'best' || release.target === true) &&
  (!release.episode_selection || (release.episode_selection.wanted.length > 0 && !requiresWholeRelease(release)))

/** Options for the same episodes compete for one choice. Old results have one choice per part. */
export function targetKey(release: Pick<RecommendationRelease, 'part' | 'episode_selection'>): string {
  const wanted = release.episode_selection?.wanted
  return wanted?.length ? JSON.stringify([release.part || '', wanted]) : release.part || ''
}

/** Why a release is not a wanted option of its season. */
export type UnwantedReason =
  /** The season has no upgrade available. */
  | 'no_upgrade'
  /** The user ignored the whole season. */
  | 'ignored'
  /** Neither SeaDex's best release nor the preferred target, or excluded by the release preferences. */
  | 'not_offered'
  /** The user ignored the release's part. */
  | 'ignored_part'
  /** The library holds this release. */
  | 'owned'
  /** The library's releases already settle this part. */
  | 'settled'

/** Why this release is not one of the season's wanted options, or undefined when it is one. */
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
 * The wanted parts of a season, each with the releases that may fetch it: what Bulk download fetches and what
 * notifications and upgrade tags announce. One eligibility policy for review, preflight validation, and
 * submission. A part stays wanted when nothing can fetch it yet; `torrent_available` says whether a torrent can.
 * Options with a public torrent leave out those without one, but for a target that is the only one with dual audio:
 * dropping it would offer only what a person who prefers dual audio did not ask for (ADR 0002).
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
      // The preferred target leads, so it is the default choice wherever several releases are offered.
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

export interface PlannedTorrent {
  hash: string
  category: string
  labels: string[]
  releases: EstimatableRelease[]
  /** Undefined means the whole torrent. Otherwise paths are scoped to this hash. */
  selectedFiles?: string[]
}

/**
 * Deduplicate hashes and union file scopes once. Any whole-torrent selection wins. Each file path is normalized once,
 * by `normalize` when the caller already holds a normalizer for the same files.
 */
export function planTorrents(
  selections: readonly { release: EstimatableRelease; category: string; label?: string }[],
  normalize: (path: string) => string = torrentPathNormalizer(),
): PlannedTorrent[] {
  const plan = new Map<string, PlannedTorrent>()
  // Each planned torrent's selected files by normalized path, the latest spelling kept, while scopes are merged.
  const scopes = new Map<string, Map<string, string>>()
  for (const { release, category, label } of selections) {
    // A library release's catalog names only the season scope's files; its summary counts every file it has.
    const catalogs = (release.torrent_files || []).map(catalog => ({
      hash: catalog.hash.toLowerCase(),
      paths: namedFiles(catalog).map(file => normalize(file.name)),
      hasFiles: fileSummary(catalog).file_count > 0,
    }))
    const allPaths = new Set(catalogs.flatMap(catalog => catalog.paths))
    const wanted = release.selected_files?.map(name => [normalize(name), name] as const)
    const hashes = torrentHashes(release)
    const completeScope =
      hashes.every(hash => catalogs.some(catalog => catalog.hash === hash && catalog.hasFiles)) &&
      wanted?.every(([path]) => allPaths.has(path))
    for (const hash of hashes) {
      const ownPaths = new Set(catalogs.filter(catalog => catalog.hash === hash).flatMap(catalog => catalog.paths))
      const selected = wanted?.filter(([path]) => !completeScope || ownPaths.has(path))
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
