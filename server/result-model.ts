import { isRecord, asRecord, strings } from '../shared/guards.js'
import {
  OWNERSHIPS,
  PART_OUTCOMES,
  type ExclusionKind,
  type EpisodeSelection,
  type Ownership,
  type PartOutcome,
  type PartRecord,
  type Release,
  type ResultItem,
} from '../shared/contracts.js'
import { needsFileSelection, torrentHashes } from '../shared/download-plan.js'
import { releaseOwned } from '../shared/release-ownership.js'
import { releaseComparison } from '../shared/releases.js'
import { linkSplitSeasons } from '../shared/split-season.js'
import { FILES_SOURCE_PATTERN } from '../shared/ids.js'
import { groupKey, isUnmatched, unnamedPartName } from '../shared/season-parts.js'
import { PREFERENCE_BLOCKED_REASON, PRIVATE_ONLY_REASON } from '../shared/settings.js'
import { scopeHashes } from './season-scope.js'
import { replacesCopy } from './part-pick.js'

const number = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
const ids = (value: unknown[]): number[] => value.filter((id): id is number => typeof id === 'number')
/** Only absolute web addresses become links; anything else would resolve against this app. */
const trackerUrl = (value: unknown): string | undefined =>
  typeof value === 'string' && /^https?:\/\//i.test(value) ? value : undefined
/** Private-tracker sources survive only whole: an ID of the right shape and files with exact sizes. */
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
        files: files.map(file => ({ name: String(file.name), length: Number(file.length) })),
      },
    ]
  })
  return sources.length ? sources : undefined
}
/** Bundled specials survive only whole: a special's episode number and its file, and its title when it has one. */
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
/** Season numbers, distinct and in order; anything else is dropped. */
const seasonList = (value: unknown): number[] =>
  Array.isArray(value)
    ? [...new Set(value.filter((season): season is number => Number.isSafeInteger(season) && season > 0))].sort(
        (left, right) => left - right,
      )
    : []

/** Missing episode data is a legacy whole-part choice. Never widen a saved partial choice with missing files. */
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
    selection.listed_size = number(value.listed_size)
    selection.listed_hashes = strings(value.listed_hashes)
  } else if (value.scope || !covered.length || needsFileSelection(selection)) {
    selection.scope = 'inseparable'
  }
  return selection
}
const EXCLUSION_KINDS: readonly ExclusionKind[] = ['preferences', 'unreachable_tracker', 'episode_order']
const positiveCount = (value: unknown): number | null =>
  Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null

/**
 * An exclusion's kind, and an episode-order exclusion's counts, only beside a reason. Results saved before kinds
 * existed, or with a kind this version does not know, keep the reason alone, as preference reasons are.
 */
function exclusionDetails(source: Record<string, unknown>): Pick<Release, 'excluded_kind' | 'episode_misfit'> {
  const kind = EXCLUSION_KINDS.find(known => known === source.excluded_kind)
  if (!text(source.excluded_by) || !kind) return {}
  if (kind !== 'episode_order') return { excluded_kind: kind }
  const misfit = asRecord(source.episode_misfit)
  const releaseEpisodes = positiveCount(misfit.release_episodes)
  const seriesEpisodes = positiveCount(misfit.series_episodes)
  // Without its counts, nothing could say why the release does not fit: it stays excluded, by an unnamed reason.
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

/** A listed release's ownership as saved; `none` is saved by leaving it out. */
const ownershipOf = (value: unknown): Pick<Release, 'ownership'> => {
  const ownership = OWNERSHIPS.find(known => known === value)
  return ownership && ownership !== 'none' ? { ownership } : {}
}

/** What results saved before the assessment decided ownership recorded of a listed release. */
interface LegacyRelease {
  /** The library's files are this release's files, byte for byte. */
  files_match: boolean
  /** Holding this release settles its part; absent means its kind decides. */
  satisfies?: boolean
}

/**
 * Results saved before the assessment decided ownership carry the facts it was read from in the browser: release
 * groups verified, mismatched and named by part, and per release whether its files match and whether it settles its
 * part. Each listed release is given its ownership from them, by the rule they were read by then, and the settled
 * parts are returned. A scan replaces them with the assessment's own.
 */
function legacyOwnership(
  item: Record<string, unknown>,
  releases: Release[],
  legacy: ReadonlyMap<Release, LegacyRelease>,
): string[] {
  const precise = item.precise_part_ownership === true
  const verified = dictionary(item.verified_by_part, strings)
  const mismatched = dictionary(item.mismatched_by_part, strings)
  const owned = dictionary(item.owned_by_part, strings)
  const have = dictionary(item.have_by_part, strings)
  const groups = strings(item.have)
  const matches = (release: Release) => legacy.get(release)?.files_match === true
  const ownership = (release: Release): Ownership => {
    const part = release.part || ''
    const wanted = groupKey(release.releaseGroup)
    const named = (listed: string[] | undefined) => Boolean(listed?.some(group => groupKey(group) === wanted))
    if (matches(release)) return 'verified'
    const sibling = releases.some(
      other => matches(other) && (other.part || '') === part && groupKey(other.releaseGroup) === wanted,
    )
    if (sibling) return 'sibling'
    if (named(verified[part])) return 'verified'
    if (named(mismatched[part])) return 'mismatched'
    if (named(precise ? owned[part] : groups)) return 'named'
    if (precise && named(have[part])) return 'partial'
    return 'none'
  }
  const reasons = releases.map(ownership)
  releases.forEach((release, index) => Object.assign(release, ownershipOf(reasons[index])))
  const settles = (release: Release) => legacy.get(release)?.satisfies ?? release.kind === 'best'
  return [
    ...new Set(releases.flatMap(release => (releaseOwned(release) && settles(release) ? [release.part || ''] : []))),
  ]
}

/** A part's local size as saved; anything but a size of zero or more is unknown. */
const partSize = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

/** A part outcome as saved; anything this version does not know reads as an entry listing no releases. */
const partOutcome = (value: unknown): PartOutcome => PART_OUTCOMES.find(known => known === value) ?? 'no_releases'

/** Part records as saved, each kept only with a label. Whether a part is ignored is applied on read. */
function savedParts(value: unknown[]): PartRecord[] {
  return value.flatMap(raw => {
    if (!isRecord(raw) || typeof raw.label !== 'string') return []
    const url = trackerUrl(raw.url)
    const notes = text(raw.notes)
    const size = partSize(raw.local_size)
    const uncovered = Array.isArray(raw.uncovered_episodes)
      ? raw.uncovered_episodes.filter((episode): episode is number => Number.isSafeInteger(episode) && episode > 0)
      : []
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
        ...(size === undefined ? {} : { local_size: size }),
        ...(notes ? { notes } : {}),
        ignored: false,
      },
    ]
  })
}

/** Why SeaDex offered a part nothing, in the reason text versions before part records saved for each outcome. */
export const LEGACY_REASONS: Record<Exclude<PartOutcome, 'listed'>, string> = {
  not_listed: 'Not listed on SeaDex',
  no_releases: 'No releases available on SeaDex',
  none_in_scope: 'No release candidates available',
  private_only: PRIVATE_ONLY_REASON,
  outside_preferences: PREFERENCE_BLOCKED_REASON,
}

/** The outcome each saved reason text stands for; any other text reads as an entry listing no releases. */
const LEGACY_OUTCOMES = new Map(
  Object.entries(LEGACY_REASONS).map(([outcome, reason]) => [reason, outcome as Exclude<PartOutcome, 'listed'>]),
)

/** The per-part fields of a result saved before seasons carried part records, keyed by part label. */
interface LegacyPartFields {
  have_by_part: Record<string, string[]>
  owned_by_part: Record<string, string[]>
  settled_parts: string[]
  local_size_by_part: Record<string, number | undefined>
  notes_by_part: Record<string, string>
  urls: { label: string; url: string }[]
  unavailable_parts: { label: string; reason: string }[]
  anilist_ids?: number[]
}

/** The per-part fields as saved, with the settled parts worked out where the save predates them. */
function legacyPartFields(item: Record<string, unknown>, settledParts: string[]): LegacyPartFields {
  return {
    // Results saved before groups were read per episode name the owners of each part alone.
    have_by_part: dictionary(
      Object.keys(asRecord(item.have_by_part)).length ? item.have_by_part : item.owned_by_part,
      strings,
    ),
    owned_by_part: dictionary(item.owned_by_part, strings),
    settled_parts: settledParts,
    local_size_by_part: dictionary(item.local_size_by_part, partSize),
    notes_by_part: dictionary(item.notes_by_part, value => text(value) || ''),
    urls: (Array.isArray(item.urls) ? item.urls : []).flatMap(raw => {
      const value = asRecord(raw)
      return typeof value.url === 'string' ? [{ label: text(value.label) || '', url: value.url }] : []
    }),
    unavailable_parts: (Array.isArray(item.unavailable_parts) ? item.unavailable_parts : []).map(raw => {
      const value = asRecord(raw)
      return { label: text(value.label) || '', reason: text(value.reason) || '' }
    }),
    ...(Array.isArray(item.anilist_ids) ? { anilist_ids: ids(item.anilist_ids) } : {}),
  }
}

/**
 * The part records of a result saved before seasons carried them, from its per-part fields keyed by label. Those
 * spell the unnamed part `''`, except among the SeaDex links (`seadex.moe`) and the unavailable parts (its season tag,
 * such as `S02`, or `Movie`). Parts are ordered by label as numbers, which is their layout order. The unnamed part is
 * the whole season, so it is sized as the season; a named part without a saved size stays unknown.
 */
function legacyParts(result: ResultItem, saved: LegacyPartFields): PartRecord[] {
  const unnamed = unnamedPartName(result)
  const keyOf = (label: string) => (label === 'seadex.moe' || label === 'Movie' || label === unnamed ? '' : label)
  const keys = new Set<string>([
    ...Object.keys(saved.local_size_by_part),
    ...Object.keys(saved.have_by_part),
    ...Object.keys(saved.owned_by_part),
    ...Object.keys(saved.notes_by_part),
    ...saved.settled_parts,
    ...result.releases.map(release => release.part || ''),
    ...saved.urls.map(link => keyOf(link.label)),
    ...saved.unavailable_parts.map(unavailable => keyOf(unavailable.label)),
  ])
  if (!keys.size) keys.add('')
  const labels = [...keys].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
  // Every layout part's entry was saved in layout order, so they go with the parts in order.
  const entries = saved.anilist_ids?.length === labels.length ? saved.anilist_ids : undefined
  return labels.map((label, index) => {
    const reason = saved.unavailable_parts.find(unavailable => keyOf(unavailable.label) === label)?.reason
    const url = saved.urls.find(link => keyOf(link.label) === label)?.url
    const notes = saved.notes_by_part[label]
    const size = label ? saved.local_size_by_part[label] : result.local_size
    return {
      label,
      anilist_id: entries ? entries[index] : labels.length === 1 && !label ? result.anilist_id : null,
      ...(url ? { url } : {}),
      outcome: reason === undefined ? 'listed' : (LEGACY_OUTCOMES.get(reason) ?? 'no_releases'),
      settled: saved.settled_parts.includes(label),
      holders: saved.owned_by_part[label] || [],
      partial_holders: saved.have_by_part[label] || [],
      ...(size === undefined ? {} : { local_size: size }),
      ...(notes && notes !== '-' ? { notes } : {}),
      ignored: false,
    }
  })
}

/**
 * Decodes saved results and finishes them (`finishResults`). Legacy compatibility is confined to decoding, before either
 * API or commands see them: every field is read as this version saves it, and older shapes are read into it. A split
 * season's whole releases are linked again from the seasons read, never taken from what was saved, so results saved
 * under older rules offer only what the current ones allow. The ignore flags and unseen release changes a read adds are
 * not kept, not even from a file saved when they were: the current results apply them as they stand on every read.
 */
export function normalizeResults(value: unknown): ResultItem[] {
  if (!Array.isArray(value)) return []
  return finishResults(decodeResults(value))
}

/**
 * Finishes results of the current shape, as a scan gives them or decoding reads them: links each split season's whole
 * releases from the seasons given. A scan's results go through this alone, since the assessment already gives every
 * field in the shape the results file saves; decoding would only repeat its work.
 */
export function finishResults(results: readonly ResultItem[]): ResultItem[] {
  return linkSplitSeasons(results)
}

/** Each saved result read into the current shape, field by field, older shapes included. */
function decodeResults(value: unknown[]): ResultItem[] {
  return value
    .filter(item => isRecord(item))
    .map(raw => {
      const item = asRecord(raw)
      const releases: Release[] = []
      const same = releaseComparison()
      const legacy = new Map<Release, LegacyRelease>()
      for (const rawRelease of Array.isArray(item.releases) ? item.releases : []) {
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
          ...bundledSpecials(source.bundled_specials),
          ...(source.target === true ? { target: true } : {}),
          ...ownershipOf(source.ownership),
          ...(text(source.excluded_by) ? { excluded_by: String(source.excluded_by) } : {}),
          ...exclusionDetails(source),
          ...(Array.isArray(source.torrent_files)
            ? {
                torrent_files: source.torrent_files.map(raw => {
                  const catalog = asRecord(raw)
                  return {
                    hash: text(catalog.hash) || '',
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
        legacy.set(release, {
          files_match: source.files_match === true,
          ...(typeof source.satisfies === 'boolean' ? { satisfies: source.satisfies } : {}),
        })
        // Episode selections are already deduplicated before narrowing. Two different encodes can
        // share the remaining files even though their original listings differ.
        if (selection) {
          releases.push(release)
          continue
        }
        // Older results could list one release once per tracker; a group's other releases stay listed.
        const index = releases.findIndex(
          previous => (previous.part || '') === (release.part || '') && same(previous, release, true),
        )
        if (index < 0) releases.push(release)
        else if (
          replacesCopy(release, releases[index], {
            copy: release.torrent_available,
            listed: releases[index].torrent_available,
          })
        )
          releases[index] = release
      }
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
        ...(typeof item.library_key === 'string' ? { library_key: item.library_key } : {}),
        ...(item.match_status === 'matched' || item.match_status === 'unmatched'
          ? { match_status: item.match_status }
          : {}),
        ...(typeof item.missing_episode_count === 'number'
          ? { missing_episode_count: item.missing_episode_count }
          : {}),
        upgrade_available: item.upgrade_available === true,
        precise_part_ownership: item.precise_part_ownership === true,
        mapping_override: item.mapping_override === true,
        season_mapping_override: item.season_mapping_override === true,
        ...(strings(item.search_titles).length
          ? { search_titles: strings(item.search_titles).filter(Boolean).slice(0, 10) }
          : {}),
      } satisfies ResultItem
      // An unmatched season says nothing about its parts, only which entries a manual season match named, saved as
      // `anilist_ids` before they had a field of their own.
      if (isUnmatched(result)) {
        const mapping = Array.isArray(item.season_mapping_ids) ? item.season_mapping_ids : item.anilist_ids
        return Array.isArray(mapping) ? { ...result, season_mapping_ids: ids(mapping) } : result
      }
      // Results saved before seasons carried part records have theirs worked out from the per-part fields, once, here.
      if (Array.isArray(item.parts)) return { ...result, parts: savedParts(item.parts) }
      const settledParts = Array.isArray(item.settled_parts)
        ? [...new Set(strings(item.settled_parts))]
        : legacyOwnership(item, releases, legacy)
      return { ...result, parts: legacyParts(result, legacyPartFields(item, settledParts)) }
    })
}
