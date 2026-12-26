import { isRecord, asRecord, strings } from '../shared/guards.js'
import {
  OWNERSHIPS,
  PART_OUTCOMES,
  type EpisodeCuts,
  type ExclusionKind,
  type EpisodeSelection,
  type SeaDexPartListing,
  type PartOutcome,
  type PartRecord,
  type Release,
  type ResultItem,
  type SeaDexCopy,
  type SeaDexRelease,
} from '../shared/contracts.js'
import { needsFileSelection, torrentHashes } from '../shared/download-plan.js'
import { fileSummary, totalBytes, type AnyFiles } from '../shared/file-summaries.js'
import { linkSplitSeasons } from '../shared/split-season.js'
import { FILES_SOURCE_PATTERN } from '../shared/ids.js'
import { isUnmatched } from '../shared/season-parts.js'
import { scopeHashes } from './season-scope.js'

const number = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
const ids = (value: unknown[]): number[] => value.filter((id): id is number => typeof id === 'number')
const trackerUrl = (value: unknown): string | undefined =>
  typeof value === 'string' && /^https?:\/\//i.test(value) ? value : undefined
function privateSources(value: unknown): Release['private_sources'] {
  if (!Array.isArray(value)) return undefined
  const sources = value.flatMap(raw => {
    const source = asRecord(raw)
    const id = typeof source.id === 'string' ? source.id.toLowerCase() : ''
    const files = (Array.isArray(source.files) ? source.files : []).map(entry => asRecord(entry))
    if (!FILES_SOURCE_PATTERN.test(id) || !files.length) return []
    if (!files.every(file => typeof file.name === 'string' && file.name && Number.isSafeInteger(file.length))) return []
    return [
      {
        id,
        ...(trackerUrl(source.page) ? { page: trackerUrl(source.page) } : {}),
        ...(seasonList(source.episodes).length ? { episodes: seasonList(source.episodes) } : {}),
        files: files.map(file => ({ name: String(file.name), length: Number(file.length) })),
      },
    ]
  })
  return sources.length ? sources : undefined
}
function bundledSpecials(value: unknown): Pick<Release, 'bundled_specials'> {
  if (!Array.isArray(value)) return {}
  const specials = value.flatMap(raw => {
    const special = asRecord(raw)
    const episode = positiveCount(special.episode)
    const file = text(special.file)
    if (episode === null || !file) return []
    return [{ episode, ...(text(special.title) ? { title: String(special.title) } : {}), file }]
  })
  return specials.length ? { bundled_specials: specials } : {}
}
const seasonList = (value: unknown): number[] =>
  Array.isArray(value)
    ? [...new Set(value.filter((season): season is number => Number.isSafeInteger(season) && season > 0))].sort(
        (left, right) => left - right,
      )
    : []

function savedCuts(value: unknown, selected: string[]): Pick<Release, 'cuts'> {
  const cuts = (Array.isArray(value) ? value : []).flatMap((raw): EpisodeCuts[] => {
    const source = asRecord(raw)
    const episodes = seasonList(source.episodes)
    const listed = (Array.isArray(source.cuts) ? source.cuts : []).map(asRecord)
    const files = listed.flatMap(cut => {
      const [file, label, size] = [text(cut.file), text(cut.label), partSize(cut.size)]
      return file && label && size !== undefined ? [{ file, label, size }] : []
    })
    const complete = files.length > 1 && files.length === listed.length
    return episodes.length && complete && selected.includes(files[0].file) ? [{ episodes, cuts: files }] : []
  })
  return cuts.length ? { cuts } : {}
}

function savedSelection(value: unknown, release: Release): EpisodeSelection | undefined {
  if (!isRecord(value)) return undefined
  const covered = seasonList(value.covered)
  const valid = new Set(covered)
  const held = seasonList(value.held).filter(episode => valid.has(episode))
  const target = seasonList(value.target)
  const wanted = seasonList(value.wanted)
  const local = partSize(value.local_size)
  const selection: EpisodeSelection = {
    covered,
    held,
    target,
    wanted,
    ...(local === undefined ? {} : { local_size: local }),
  }
  if (value.scope === 'narrowed' && release.selected_files?.length) {
    selection.scope = 'narrowed'
  } else if (value.scope || !covered.length || needsFileSelection(selection)) {
    selection.scope = 'inseparable'
  }
  return selection
}
const EXCLUSION_KINDS: readonly ExclusionKind[] = ['preferences', 'unreachable_tracker', 'episode_order']
const positiveCount = (value: unknown): number | null =>
  Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null

function exclusionDetails(source: Record<string, unknown>): Pick<Release, 'excluded_kind' | 'episode_misfit'> {
  const kind = EXCLUSION_KINDS.find(known => known === source.excluded_kind)
  if (!text(source.excluded_by) || !kind) return {}
  if (kind !== 'episode_order') return { excluded_kind: kind }
  const misfit = asRecord(source.episode_misfit)
  const releaseEpisodes = positiveCount(misfit.release_episodes)
  const seriesEpisodes = positiveCount(misfit.series_episodes)
  if (releaseEpisodes === null || seriesEpisodes === null) return { excluded_kind: kind }
  return {
    excluded_kind: kind,
    episode_misfit: {
      release_episodes: releaseEpisodes,
      series_episodes: seriesEpisodes,
      ...(text(misfit.episode_order) ? { episode_order: String(misfit.episode_order).slice(0, 40) } : {}),
    },
  }
}
const dictionary = <T>(value: unknown, parse: (value: unknown) => T): Record<string, T> =>
  Object.fromEntries(Object.entries(asRecord(value)).map(([key, entry]) => [key, parse(entry)]))

const ownershipOf = (value: unknown): Pick<Release, 'ownership'> => {
  const ownership = OWNERSHIPS.find(known => known === value)
  return ownership && ownership !== 'none' ? { ownership } : {}
}

const mismatchedSizes = (value: unknown): Pick<Release, 'mismatched_sizes'> => {
  const sizes = Object.entries(asRecord(value)).filter((entry): entry is [string, number] => Number(entry[1]) > 0)
  return sizes.length ? { mismatched_sizes: Object.fromEntries(sizes) } : {}
}

const listedBytes = (lists: readonly AnyFiles[] | undefined): number | undefined =>
  lists?.length && lists.every(list => fileSummary(list).file_count > 0) ? (totalBytes(lists) ?? undefined) : undefined

/** Results saved by 3.6.2 or earlier have no `listed_size`. */
function legacyListedSize(release: Release, rawSelection: unknown): number {
  const narrowed = release.episode_selection?.scope === 'narrowed'
  return (
    listedBytes(release.torrent_files) ??
    listedBytes(release.private_sources) ??
    (narrowed ? partSize(asRecord(rawSelection).listed_size) : undefined) ??
    release.size
  )
}

const partSize = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

const partOutcome = (value: unknown): PartOutcome => PART_OUTCOMES.find(known => known === value) ?? 'no_releases'

const savedTerms = (release: Record<string, unknown>): SeaDexCopy => ({
  tracker: text(release.tracker) || '',
  best: release.best === true,
  dual_audio: release.dual_audio === true,
  size: number(release.size),
  torrents: torrentHashes({ info_hashes: strings(release.torrents) }),
})

function savedSeaDexListing(value: unknown): SeaDexPartListing | undefined {
  if (!isRecord(value) || !Array.isArray(value.releases)) return undefined
  const notes = text(value.notes)
  return {
    releases: value.releases.map((raw): SeaDexRelease => {
      const release = asRecord(raw)
      const copies = Array.isArray(release.copies) ? release.copies.filter(isRecord).map(savedTerms) : []
      return {
        ...savedTerms(release),
        group: text(release.group) || '',
        quality: text(release.quality) || '',
        tags: strings(release.tags),
        ...(copies.length ? { copies } : {}),
      }
    }),
    ...(notes ? { notes } : {}),
  }
}

const episodeNumbers = (value: unknown): number[] =>
  Array.isArray(value) ? value.filter((episode): episode is number => Number.isSafeInteger(episode) && episode > 0) : []

function savedParts(value: unknown[]): PartRecord[] {
  return value.flatMap(raw => {
    if (!isRecord(raw) || typeof raw.label !== 'string') return []
    const url = trackerUrl(raw.url)
    const notes = text(raw.notes)
    const size = partSize(raw.local_size)
    const listing = savedSeaDexListing(raw.seadex_listing)
    const uncovered = episodeNumbers(raw.uncovered_episodes)
    const inSonarr = episodeNumbers(raw.sonarr_episodes)
    return [
      {
        label: raw.label,
        anilist_id: Number.isSafeInteger(raw.anilist_id) ? Number(raw.anilist_id) : null,
        ...(url ? { url } : {}),
        outcome: partOutcome(raw.outcome),
        settled: raw.settled === true,
        holders: strings(raw.holders),
        partial_holders: strings(raw.partial_holders),
        ...(uncovered.length ? { uncovered_episodes: uncovered } : {}),
        ...(inSonarr.length ? { sonarr_episodes: inSonarr } : {}),
        ...(size === undefined ? {} : { local_size: size }),
        ...(notes ? { notes } : {}),
        ...(listing ? { seadex_listing: listing } : {}),
        ignored: false,
      },
    ]
  })
}

/** A split season's whole releases are linked again rather than taken from what was saved. */
export function normalizeResults(value: unknown): ResultItem[] {
  if (!Array.isArray(value)) return []
  return finishResults(decodeResults(value))
}

export function finishResults(results: readonly ResultItem[]): ResultItem[] {
  return linkSplitSeasons(results)
}

function decodeResults(value: unknown[]): ResultItem[] {
  return value
    .filter(item => isRecord(item))
    .map(raw => {
      const item = asRecord(raw)
      const releases = (Array.isArray(item.releases) ? item.releases : []).map((rawRelease): Release => {
        const source = asRecord(rawRelease)
        const hashes = strings(source.info_hashes)
        const release: Release = {
          kind: source.kind === 'alt' ? 'alt' : 'best',
          releaseGroup: text(source.releaseGroup) || '',
          tracker: text(source.tracker) || '',
          quality: text(source.quality) || '',
          tags: strings(source.tags),
          dual_audio: source.dual_audio === true,
          size: number(source.size),
          info_hashes: hashes,
          torrent_available: torrentHashes({ info_hashes: hashes }).length > 0,
          ...(text(source.part) ? { part: String(source.part) } : {}),
          ...(text(source.url) ? { url: String(source.url) } : {}),
          ...(trackerUrl(source.tracker_url) ? { tracker_url: trackerUrl(source.tracker_url) } : {}),
          ...(strings(source.selected_files).length ? { selected_files: strings(source.selected_files) } : {}),
          ...savedCuts(source.cuts, strings(source.selected_files)),
          ...bundledSpecials(source.bundled_specials),
          ...(source.target === true ? { target: true } : {}),
          ...ownershipOf(source.ownership),
          ...mismatchedSizes(source.mismatched_sizes),
          ...(text(source.excluded_by) ? { excluded_by: String(source.excluded_by) } : {}),
          ...exclusionDetails(source),
          ...(Array.isArray(source.torrent_files)
            ? {
                torrent_files: source.torrent_files.map(raw => {
                  const catalog = asRecord(raw)
                  return {
                    hash: text(catalog.hash) || '',
                    ...(seasonList(catalog.episodes).length ? { episodes: seasonList(catalog.episodes) } : {}),
                    files: (Array.isArray(catalog.files) ? catalog.files : []).map(raw => {
                      const file = asRecord(raw)
                      return { name: text(file.name) || '', length: typeof file.length === 'number' ? file.length : -1 }
                    }),
                  }
                }),
              }
            : {}),
        }
        const selection = savedSelection(source.episode_selection, release)
        if (selection) release.episode_selection = selection
        release.info_hashes = scopeHashes(release)
        release.torrent_available = release.info_hashes.length > 0
        const sources = release.torrent_available ? undefined : privateSources(source.private_sources)
        if (sources) release.private_sources = sources
        release.listed_size = partSize(source.listed_size) ?? legacyListedSize(release, source.episode_selection)
        return release
      })
      const status =
        item.status === 'best' || item.status === 'partial' || item.status === 'upgrade' || item.status === 'uncovered'
          ? item.status
          : 'missing'
      const result = {
        key: text(item.key) || '',
        group_id: typeof item.group_id === 'number' ? item.group_id : null,
        arr: text(item.arr) || '',
        ...(text(item.instance)
          ? {
              instance: String(item.instance),
              ...(text(item.instance_name) ? { instance_name: String(item.instance_name) } : {}),
            }
          : {}),
        title: text(item.title) || '',
        season: typeof item.season === 'number' ? item.season : null,
        ...(seasonList(item.split_seasons).length > 1 ? { split_seasons: seasonList(item.split_seasons) } : {}),
        ...(item.later_part_announced === true ? { later_part_announced: true } : {}),
        status,
        have: strings(item.have),
        local_size: number(item.local_size),
        best_group: text(item.best_group),
        best_size: number(item.best_size),
        releases,
        url: text(item.url),
        notes: text(item.notes),
        image: text(item.image),
        banner: text(item.banner),
        anilist_id: typeof item.anilist_id === 'number' ? item.anilist_id : null,
        arr_url: text(item.arr_url),
        library_key: text(item.library_key) || '',
        ...(item.match_status === 'matched' || item.match_status === 'unmatched'
          ? { match_status: item.match_status }
          : {}),
        ...(typeof item.missing_episode_count === 'number'
          ? { missing_episode_count: item.missing_episode_count }
          : {}),
        upgrade_available: item.upgrade_available === true,
        precise_part_ownership: item.precise_part_ownership === true,
        ...(isRecord(item.held_episodes) ? { held_episodes: dictionary(item.held_episodes, seasonList) } : {}),
        mapping_override: item.mapping_override === true,
        season_mapping_override: item.season_mapping_override === true,
        ...(strings(item.search_titles).length
          ? { search_titles: strings(item.search_titles).filter(Boolean).slice(0, 10) }
          : {}),
      } satisfies ResultItem
      if (isUnmatched(result)) {
        const mapping = item.season_mapping_ids
        return Array.isArray(mapping) ? { ...result, season_mapping_ids: ids(mapping) } : result
      }
      return { ...result, parts: savedParts(Array.isArray(item.parts) ? item.parts : []) }
    })
}
