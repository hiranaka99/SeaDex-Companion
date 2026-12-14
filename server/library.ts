import { errorMessage } from '../shared/errors.js'
import { api, apiResource } from './http.js'
import { arrBaseUrl, arrApiUrl, withSonarrApi } from './arr-urls.js'
import { log } from './logging.js'
import {
  configuredArrInstances,
  findArrInstance,
  instanceFields,
  instanceOf,
  parseLibraryKey,
  type ArrInstance,
  type InstanceSettings,
} from '../shared/arr-instances.js'
import { scopeIsEmpty } from '../shared/settings.js'
import type { Config, JsonObject, ScanScope, LocalFile, LocalItem, LocalSeason, SonarrEpisode } from './types.js'
import { addToList, getOrCreate } from '../shared/maps.js'

/** A title the library scope leaves out, kept so its status tags can still be cleared. */
export interface OutOfScopeItem {
  instance: string
  id: number
  tags: number[]
}
interface InstanceLibrary {
  items: LocalItem[]
  outOfScope: OutOfScopeItem[]
  /** The tags read to apply the library scope, when it names any. */
  tags?: InstanceTags
}

/**
 * Runs `read` against the API root of an instance; Sonarr advertises its current API version, which is asked for
 * again after a read fails with HTTP 404.
 */
export async function withArrApi<T>(
  instance: Pick<ArrInstance, 'kind' | 'url' | 'key'>,
  read: (base: string) => Promise<T>,
): Promise<T> {
  return instance.kind === 'sonarr' ? withSonarrApi(instance.url, instance.key, read) : read(arrApiUrl(instance.url))
}

export function scopeIds(scope: ScanScope, instance: Pick<ArrInstance, 'id'>): number[] | undefined {
  if (instance.id === 'sonarr') return scope.sonarrIds
  if (instance.id === 'radarr') return scope.radarrIds
  return scope.instances?.[instance.id]
}

/**
 * The scan scope of the one library item a library key such as `Sonarr:item10` or `Sonarr@4k:item10` names,
 * or null when the key is malformed or names no Sonarr or Radarr instance of its kind.
 */
export function libraryKeyScope(config: InstanceSettings, libraryKey: string): ScanScope | null {
  const parsed = parseLibraryKey(libraryKey)
  const instance = parsed && findArrInstance(config, parsed.instanceId)
  if (!parsed || instance?.arr !== parsed.arr) return null
  if (instance.id === 'sonarr') return { sonarrIds: [parsed.itemId] }
  if (instance.id === 'radarr') return { radarrIds: [parsed.itemId] }
  return { instances: { [instance.id]: [parsed.itemId] } }
}

export function isScopedScan(scope: ScanScope): boolean {
  return Boolean(scope.sonarrIds || scope.radarrIds || scope.instances)
}

const normalizeFolder = (value: unknown): string =>
  String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
const tagIds = (item: JsonObject): number[] =>
  Array.isArray(item.tags) ? item.tags.map(Number).filter(Number.isInteger) : []

/** The tags of one instance, as tag IDs by their trimmed, lowercase label. */
export type InstanceTags = Map<string, number>

/** Reads every tag of one instance. */
export async function readTags(instance: Pick<ArrInstance, 'kind' | 'key'>, base: string): Promise<InstanceTags> {
  const tags = (await api(`${base}/tag`, instance.key, {}, instance.kind === 'sonarr')) as JsonObject[]
  return new Map(
    (Array.isArray(tags) ? tags : []).map(tag => [
      String(tag.label || '')
        .trim()
        .toLowerCase(),
      Number(tag.id),
    ]),
  )
}

/** Reads the tags of one instance when its library scope names any, and warns of a label the instance lacks. */
async function scopeTags(instance: ArrInstance, base: string): Promise<InstanceTags | undefined> {
  const labels = [...instance.scope.include_tags, ...instance.scope.exclude_tags]
  if (!labels.length) return undefined
  const tags = await readTags(instance, base)
  const unknown = labels.filter(label => !tags.has(label))
  if (unknown.length)
    log(
      'WARNING',
      `${instance.name} has no tag named ${unknown.map(label => `"${label}"`).join(', ')}; the library scope cannot match it`,
    )
  return tags
}

/** Builds the saved library scope of one instance as a predicate over its series or movies, given its tags. */
function scopeFilter(instance: ArrInstance, tags: InstanceTags | undefined): (item: JsonObject) => boolean {
  const scope = instance.scope
  if (scopeIsEmpty(scope)) return () => true
  const resolve = (labels: string[]) =>
    new Set(labels.map(label => tags?.get(label)).filter((id): id is number => id !== undefined))
  const include = resolve(scope.include_tags)
  const exclude = resolve(scope.exclude_tags)
  const roots = scope.root_folders.map(normalizeFolder).filter(Boolean)
  return item => {
    if (instance.kind === 'sonarr' && scope.anime_only && String(item.seriesType || '').toLowerCase() !== 'anime')
      return false
    const tags = tagIds(item)
    if (scope.include_tags.length && !tags.some(tag => include.has(tag))) return false
    if (tags.some(tag => exclude.has(tag))) return false
    if (roots.length) {
      const root = normalizeFolder(item.rootFolderPath)
      const path = normalizeFolder(item.path)
      if (!roots.some(folder => root === folder || path === folder || path.startsWith(`${folder}/`))) return false
    }
    return true
  }
}

function logScope(instance: ArrInstance, total: number, kept: number): void {
  if (!scopeIsEmpty(instance.scope))
    log(
      'INFO',
      `${instance.name} library scope: ${kept} of ${total} ${instance.kind === 'sonarr' ? 'series' : 'movies'} in scope`,
    )
}

/**
 * Series whose episodes are requested from one Sonarr at the same time. Each costs one request, its episode files
 * inline, so as many requests are in flight as when four series took two requests each.
 */
const SERIES_CONCURRENCY = 8

/** The most titles of one instance a scoped scan reads one by one; a scan naming more reads the whole catalog. */
export const DIRECT_READ_LIMIT = 10

interface TitleRead {
  /** The series or movies read, before the library scope is applied. */
  titles: JsonObject[]
  /** Whether the whole catalog was read, rather than only the titles the scan names. */
  whole: boolean
}

/**
 * Reads the series or movies of one instance that a scan needs. A scoped scan naming at most `DIRECT_READ_LIMIT`
 * titles reads each by its ID (`/series/:id`, `/movie/:id`), and a title the instance no longer has (HTTP 404) is
 * left out, as the whole catalog would leave it out. Any other scan reads the whole catalog.
 */
async function readTitles(instance: ArrInstance, base: string, ids?: number[]): Promise<TitleRead> {
  const path = `${base}/${instance.kind === 'sonarr' ? 'series' : 'movie'}`
  const followRedirects = instance.kind === 'sonarr'
  const named = [...new Set(ids)].filter(id => Number.isSafeInteger(id) && id > 0)
  if (ids?.length && named.length <= DIRECT_READ_LIMIT) {
    const titles = await mapLimited(named, SERIES_CONCURRENCY, id =>
      apiResource(`${path}/${id}`, instance.key, {}, followRedirects),
    )
    return { titles: titles.filter((title): title is JsonObject => Boolean(title)), whole: false }
  }
  return { titles: (await api(path, instance.key, {}, followRedirects)) as JsonObject[], whole: true }
}

/**
 * Runs `work` over the items with at most `limit` in flight and returns the results in input order.
 * The first failure is thrown and no further item is started.
 */
async function mapLimited<Item, Result>(
  items: Item[],
  limit: number,
  work: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results = Array.from<Result>({ length: items.length })
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++
      try {
        results[index] = await work(items[index])
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

async function sonarrItems(instance: ArrInstance, base: string, ids?: number[]): Promise<InstanceLibrary> {
  const items: LocalItem[] = [],
    outOfScope: OutOfScopeItem[] = [],
    now = Date.now()
  const [{ titles: series, whole }, tags] = await Promise.all([
    readTitles(instance, base, ids),
    scopeTags(instance, base),
  ])
  const inScope = scopeFilter(instance, tags)
  let kept = 0
  const wanted: JsonObject[] = []
  for (const show of series) {
    if (!inScope(show)) {
      outOfScope.push({ instance: instance.id, id: Number(show.id), tags: tagIds(show) })
      continue
    }
    kept += 1
    if (ids?.length && !ids.includes(Number(show.id))) continue
    wanted.push(show)
  }
  const loaded = await mapLimited(wanted, SERIES_CONCURRENCY, async (show): Promise<LocalItem | null> => {
    const episodes = (await api(
      `${base}/episode?seriesId=${show.id}&includeEpisodeFile=true`,
      instance.key,
      {},
      true,
    )) as JsonObject[]
    // Sonarr answers with each episode's file inline; only a series where some file is left out asks for them all.
    const episodeFiles = episodes.some(episode => Number(episode.episodeFileId) > 0 && !episode.episodeFile)
      ? ((await api(`${base}/episodefile?seriesId=${show.id}`, instance.key, {}, true)) as JsonObject[])
      : []
    const fileGroups = new Map<number, string>()
    const fileSizes = new Map<number, number>()
    for (const file of episodeFiles) {
      const group = String(file.releaseGroup || '').trim()
      if (file.id && group) fileGroups.set(Number(file.id), group)
      if (file.id) fileSizes.set(Number(file.id), Number(file.size || 0))
    }
    const groupsBySeasonEpisode = new Map<number, Map<string, Set<number>>>()
    const episodeNumbersBySeason = new Map<number, Set<number>>()
    const fileEpisodes = new Map<number, { season: number; episode: number }[]>()
    // A season is shown when any episode has aired or any episode file exists;
    // announced seasons with neither signal (TVDB usually leaves air dates
    // empty until a schedule is set) are assumed unreleased and hidden.
    const seasonAired = new Map<number, boolean>()
    const seasonHasFile = new Set<number>()
    // Aired episodes without a file, by season.
    const missingBySeason = new Map<number, number>()
    for (const episode of episodes) {
      const season = Number(episode.seasonNumber || 0)
      const fileId = Number(episode.episodeFileId || episode.episodeFile?.id || 0)
      if (Number.isInteger(season) && season > 0) {
        // `airDate` is a calendar date in the network's time zone; `airDateUtc` is when the episode aired.
        const airDate = Date.parse(String(episode.airDateUtc || episode.airDate || ''))
        if (Number.isFinite(airDate)) seasonAired.set(season, (seasonAired.get(season) ?? false) || airDate <= now)
        if (airDate <= now && !fileId) missingBySeason.set(season, (missingBySeason.get(season) ?? 0) + 1)
      }
      const number = Number(episode.episodeNumber || 0)
      if (!Number.isInteger(season) || season <= 0 || !Number.isInteger(number) || number <= 0) continue
      getOrCreate(episodeNumbersBySeason, season, () => new Set()).add(number)
      if (fileId > 0) seasonHasFile.add(season)
      const group = String(episode.episodeFile?.releaseGroup || fileGroups.get(fileId) || '').trim()
      if (fileId && group && !fileGroups.has(fileId)) fileGroups.set(fileId, group)
      if (fileId && !fileSizes.has(fileId) && episode.episodeFile?.size)
        fileSizes.set(fileId, Number(episode.episodeFile.size))
      if (fileId) addToList(fileEpisodes, fileId, { season, episode: number })
      if (!group) continue
      const groups = getOrCreate(groupsBySeasonEpisode, season, () => new Map<string, Set<number>>())
      getOrCreate(groups, group, () => new Set()).add(number)
    }
    const sizesBySeasonEpisode = new Map<number, Map<number, number>>()
    const filesBySeason = new Map<number, LocalFile[]>()
    for (const [fileId, linkedEpisodes] of fileEpisodes) {
      const size = fileSizes.get(fileId) || 0
      if (!size || !linkedEpisodes.length) continue
      const share = size / linkedEpisodes.length
      for (const linked of linkedEpisodes) {
        const sizes = sizesBySeasonEpisode.get(linked.season) || new Map<number, number>()
        sizes.set(linked.episode, (sizes.get(linked.episode) || 0) + share)
        sizesBySeasonEpisode.set(linked.season, sizes)
      }
      // The exact file size is the release fingerprint; a file is listed under each season it spans.
      for (const season of new Set(linkedEpisodes.map(linked => linked.season))) {
        const numbers = linkedEpisodes
          .filter(linked => linked.season === season)
          .map(linked => linked.episode)
          .sort((left, right) => left - right)
        const file = { size, episodes: numbers, group: fileGroups.get(fileId) || '' }
        addToList(filesBySeason, season, file)
      }
    }
    const seasons: Record<number, LocalSeason> = {}
    for (const season of show.seasons || []) {
      const number = season.seasonNumber || 0
      if (number === 0) continue
      if (seasonAired.get(Number(number)) !== true && !seasonHasFile.has(Number(number))) continue
      const stats = season.statistics || {}
      const groups = stats.releaseGroups || []
      const episodeGroups = groupsBySeasonEpisode.get(Number(number))
      const episodeSizes = sizesBySeasonEpisode.get(Number(number))
      const episodeNumbers = [...(episodeNumbersBySeason.get(Number(number)) || [])].sort((left, right) => left - right)
      seasons[number] = {
        groups,
        size: stats.sizeOnDisk || 0,
        episode_numbers: episodeNumbers,
        episode_count: episodeNumbers.length || Number(stats.episodeCount || stats.totalEpisodeCount || 0) || null,
        missing_episode_count: missingBySeason.get(Number(number)) ?? 0,
        groups_by_episode: episodeGroups
          ? Object.fromEntries(
              [...episodeGroups].map(([group, numbers]) => [group, [...numbers].sort((left, right) => left - right)]),
            )
          : {},
        sizes_by_episode: episodeSizes ? Object.fromEntries(episodeSizes) : {},
        monitored: season.monitored === true,
        // Sonarr's total counts every episode it lists for the season, unaired ones included.
        every_episode_has_file:
          count(stats.totalEpisodeCount) > 0 && count(stats.episodeFileCount) >= count(stats.totalEpisodeCount),
        ...(filesBySeason.has(Number(number))
          ? {
              files: filesBySeason
                .get(Number(number))!
                .sort((left, right) => (left.episodes[0] ?? 0) - (right.episodes[0] ?? 0)),
            }
          : {}),
      }
    }
    if (!Object.keys(seasons).length) return null
    const alternates = alternateTitles(show)
    const order = episodeOrder(base, show)
    return {
      arr: 'Sonarr',
      ...instanceFields(instance),
      id: show.id,
      title: show.title,
      slug: show.titleSlug,
      ...(Array.isArray(show.tags) ? { tags: tagIds(show) } : {}),
      ...(alternates.length ? { alternate_titles: alternates } : {}),
      ...(order ? { episode_order: order } : {}),
      episodes: seriesEpisodes(episodes),
      seasons,
    }
  })
  for (const item of loaded) if (item) items.push(item)
  if (whole) logScope(instance, series.length, kept)
  return { items, outOfScope, tags }
}

/** A positive whole number read from Sonarr, or 0. */
const count = (value: unknown): number => {
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : 0
}

/**
 * Every episode of a series as Sonarr lists it under the series' episode order, sorted by season and episode.
 * Every episode keeps its air date and Sonarr's absolute number, and specials their title. Takes the episode resources
 * of Sonarr's `/episode` answer; replays of saved SeaDex entries build their library item through it too.
 */
export function seriesEpisodes(episodes: JsonObject[]): SonarrEpisode[] {
  const read = episodes.flatMap((episode): SonarrEpisode[] => {
    const season = Number(episode.seasonNumber ?? -1)
    const number = count(episode.episodeNumber)
    if (!Number.isSafeInteger(season) || season < 0 || !number) return []
    const airDate = typeof episode.airDate === 'string' ? episode.airDate.trim().slice(0, 40) : ''
    const aired = airDate ? { air_date: airDate } : {}
    const absolute = count(episode.absoluteEpisodeNumber)
    const numbered = absolute ? { absolute } : {}
    if (season > 0) return [{ season, episode: number, ...numbered, ...aired }]
    const title = typeof episode.title === 'string' ? episode.title.trim().slice(0, 200) : ''
    return [{ season, episode: number, ...numbered, ...(title ? { title } : {}), ...aired }]
  })
  read.sort((left, right) => left.season - right.season || left.episode - right.episode)
  // A series Sonarr does not number throughout, as under an episode order without absolute numbers, is counted in
  // order. Its specials then keep no absolute number: Sonarr's would not be read against the regular episodes' places.
  const regular = read.filter(episode => episode.season > 0)
  if (regular.some(episode => !episode.absolute)) {
    regular.forEach((episode, index) => (episode.absolute = index + 1))
    for (const special of read) if (special.season === 0) delete special.absolute
  }
  return read
}

/** Sonarr's scene titles for a series, as its own indexer searches use them. */
function alternateTitles(show: JsonObject): { title: string; season: number | null }[] {
  if (!Array.isArray(show.alternateTitles)) return []
  return show.alternateTitles.flatMap((entry: JsonObject) => {
    const title = typeof entry?.title === 'string' ? entry.title.trim() : ''
    if (!title) return []
    // Sonarr marks a title that applies to all seasons with -1 or leaves the season out.
    const raw = entry.sceneSeasonNumber ?? entry.seasonNumber
    const season = typeof raw === 'number' && raw >= 0 ? raw : null
    return [{ title: title.slice(0, 200), season }]
  })
}

/**
 * The series' episode order, as the v5 API's `seasonType` names it (`official` for aired order, `dvd`…). Sonarr 4,
 * which only has the v3 API, cannot follow another order, so a series read through v3 has no known order.
 */
function episodeOrder(base: string, show: JsonObject): string | undefined {
  if (!base.endsWith('/api/v5')) return undefined
  const order = typeof show.seasonType === 'string' ? show.seasonType.trim() : ''
  return order ? order.slice(0, 40) : undefined
}

async function radarrItems(instance: ArrInstance, base: string, ids?: number[]): Promise<InstanceLibrary> {
  const items: LocalItem[] = [],
    outOfScope: OutOfScopeItem[] = [],
    now = Date.now()
  const [{ titles: movies, whole }, tags] = await Promise.all([
    readTitles(instance, base, ids),
    scopeTags(instance, base),
  ])
  const inScope = scopeFilter(instance, tags)
  let kept = 0
  for (const movie of movies) {
    if (!inScope(movie)) {
      outOfScope.push({ instance: instance.id, id: Number(movie.id), tags: tagIds(movie) })
      continue
    }
    kept += 1
    if (ids?.length && !ids.includes(Number(movie.id))) continue
    const stats = movie.statistics || {}
    // Direct-to-video movies may never have a cinema date. Older Radarr
    // versions expose ownership on the movie/file instead of statistics.
    const size = Number(stats.sizeOnDisk || movie.sizeOnDisk || movie.movieFile?.size || 0)
    const hasFile = size > 0 || movie.hasFile === true || Number(movie.movieFileId || movie.movieFile?.id || 0) > 0
    const released = [movie.inCinemas, movie.digitalRelease, movie.physicalRelease, movie.releaseDate].some(value => {
      const date = Date.parse(String(value || ''))
      return Number.isFinite(date) && date <= now
    })
    if (!released && !hasFile) continue
    const fileGroup = String(movie.movieFile?.releaseGroup || '').trim()
    const groups =
      Array.isArray(stats.releaseGroups) && stats.releaseGroups.length
        ? stats.releaseGroups
        : fileGroup
          ? [fileGroup]
          : []
    const fileSize = Number(movie.movieFile?.size || 0) || size
    items.push({
      arr: 'Radarr',
      ...instanceFields(instance),
      id: movie.id,
      title: movie.title,
      slug: movie.titleSlug,
      ...(Array.isArray(movie.tags) ? { tags: tagIds(movie) } : {}),
      seasons: {
        0: {
          groups,
          size,
          monitored: movie.monitored === true,
          ...(fileSize > 0
            ? { files: [{ size: fileSize, episodes: [], group: fileGroup || String(groups[0] || '') }] }
            : {}),
        },
      },
    })
  }
  if (whole) logScope(instance, movies.length, kept)
  return { items, outOfScope, tags }
}

const loadInstance = (instance: ArrInstance, ids?: number[]) =>
  withArrApi(instance, base =>
    instance.kind === 'sonarr' ? sonarrItems(instance, base, ids) : radarrItems(instance, base, ids),
  )

export async function localItems(config: Config, scope: ScanScope = {}): Promise<LocalItem[]> {
  return (
    await Promise.all(configuredArrInstances(config).map(instance => loadInstance(instance, scopeIds(scope, instance))))
  ).flatMap(library => library.items)
}

export function arrItemUrl(
  config: InstanceSettings,
  item: { arr: string; instance?: string; id?: number; slug?: string },
): string | null {
  const base = arrBaseUrl(instanceOf(config, item)?.url)
  if (!base) return null
  const path = item.arr === 'Sonarr' ? 'series' : 'movie'
  return `${base}/${path}/${item.slug || item.id}`
}

export interface LibraryLoad {
  items: LocalItem[]
  sourceErrors: Record<string, string>
  outOfScope: OutOfScopeItem[]
  /** The tags each loaded instance read for its library scope, by instance ID; an instance whose scope names none has none. */
  tags: Record<string, InstanceTags>
}

export async function loadLocalLibrary(config: Config, scope: ScanScope = {}): Promise<LibraryLoad> {
  const scoped = isScopedScan(scope)
  const sources = configuredArrInstances(config).filter(instance => !scoped || scopeIds(scope, instance)?.length)
  const outcomes = await Promise.allSettled(sources.map(instance => loadInstance(instance, scopeIds(scope, instance))))
  const items: LocalItem[] = [],
    outOfScope: OutOfScopeItem[] = [],
    sourceErrors: Record<string, string> = {},
    tags: Record<string, InstanceTags> = {}
  outcomes.forEach((outcome, index) => {
    if (outcome.status === 'fulfilled') {
      items.push(...outcome.value.items)
      outOfScope.push(...outcome.value.outOfScope)
      if (outcome.value.tags) tags[sources[index].id] = outcome.value.tags
    } else {
      if (outcome.reason instanceof DOMException && outcome.reason.name === 'AbortError') throw outcome.reason
      sourceErrors[sources[index].name] = errorMessage(outcome.reason)
    }
  })
  if (sources.length && Object.keys(sourceErrors).length === sources.length)
    throw new Error(
      Object.entries(sourceErrors)
        .map(([source, message]) => `${source}: ${message}`)
        .join('; '),
    )
  return { items, sourceErrors, outOfScope, tags }
}
