import { errorMessage } from '../shared/errors.js'
import { isRecord } from '../shared/guards.js'
import { addToList } from '../shared/maps.js'
import { fetchWithTimeout, httpStatus, scanRequests } from './http.js'
import { log } from './logging.js'
import { readJson, writeJsonAtomicAsync } from './persistence.js'

const LIST_URL = 'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json'
const LIST_TIMEOUT_MS = 20_000
const LIST_FRESH_MS = 7 * 24 * 60 * 60_000

/**
 * By TVDB ID, the AniList entries season 1 may start from, the list's own answer first. Shared between callers, who must
 * not modify it.
 */
export type SeriesIds = ReadonlyMap<number, readonly number[]>

interface SavedIds {
  fetchedAt: number
  ids: SeriesIds
}

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0

export function firstSeasonIds(list: unknown): SeriesIds {
  const firstSeason = { TV: new Map<number, number[]>(), ONA: new Map<number, number[]>() }
  const laterSeries = new Map<number, number[]>()
  for (const entry of Array.isArray(list) ? list : []) {
    if (!isRecord(entry) || !isId(entry.tvdb_id) || !isId(entry.anilist_id)) continue
    if (entry.type !== 'TV' && entry.type !== 'ONA') continue
    if (!isRecord(entry.season) || !isId(entry.season.tvdb)) continue
    if (isRecord(entry.episode_offset) && Number(entry.episode_offset.tvdb) > 0) continue
    if (entry.season.tvdb === 1) addToList(firstSeason[entry.type], entry.tvdb_id, entry.anilist_id)
    else if (entry.type === 'TV') addToList(laterSeries, entry.tvdb_id, entry.anilist_id)
  }
  const ids = new Map<number, readonly number[]>()
  for (const [tvdbId, found] of firstSeason.ONA)
    if (new Set(found).size === 1) ids.set(tvdbId, [found[0], ...(laterSeries.get(tvdbId) ?? [])])
  for (const [tvdbId, found] of firstSeason.TV) {
    if (new Set(found).size === 1) ids.set(tvdbId, [found[0]])
    else ids.delete(tvdbId)
  }
  return ids
}

function readSaved(file: string): SavedIds | undefined {
  const saved = readJson<unknown>(file, null)
  if (!isRecord(saved) || typeof saved.fetched_at !== 'number' || !Array.isArray(saved.ids)) return undefined
  const ids = saved.ids.filter(
    (pair): pair is [number, number[]] =>
      Array.isArray(pair) && isId(pair[0]) && Array.isArray(pair[1]) && pair[1].length > 0 && pair[1].every(isId),
  )
  return ids.length ? { fetchedAt: saved.fetched_at, ids: new Map(ids) } : undefined
}

export function createSeriesIds(options: {
  file: string
  fetch?: typeof fetchWithTimeout
  now?: () => number
}): () => Promise<SeriesIds> {
  const { file, fetch: transport = fetchWithTimeout, now = Date.now } = options
  let kept: SavedIds | undefined

  async function download(): Promise<SeriesIds> {
    const response = await transport(LIST_URL, {}, LIST_TIMEOUT_MS)
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(httpStatus(response))
    }
    const ids = firstSeasonIds(await response.json())
    if (!ids.size) throw new Error('the list names no series')
    return ids
  }

  return async function seriesIds() {
    kept ??= readSaved(file)
    const age = kept ? now() - kept.fetchedAt : -1
    if (kept && age >= 0 && age < LIST_FRESH_MS) return kept.ids
    try {
      kept = { fetchedAt: now(), ids: await download() }
    } catch (error) {
      scanRequests.getStore()?.throwIfAborted()
      log(
        'WARNING',
        `The list of anime IDs could not be loaded (${errorMessage(error)}). ${kept ? 'Using the saved list.' : 'New titles are searched on AniList one by one.'}`,
      )
      return kept?.ids ?? new Map<number, readonly number[]>()
    }
    try {
      await writeJsonAtomicAsync(file, { fetched_at: kept.fetchedAt, ids: [...kept.ids] })
    } catch (error) {
      log('WARNING', `The list of anime IDs could not be saved: ${errorMessage(error)}`)
    }
    return kept.ids
  }
}
