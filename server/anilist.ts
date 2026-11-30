import { saveCache } from './results.js'
import { alSearch } from './anilist-client.js'
import { scanRequests } from './http.js'
import {
  freshCache,
  loadAniListMedia,
  metadataFetchedAt,
  METADATA_BATCH_SIZE,
  type MetadataDependencies,
} from './anilist-metadata.js'
export { alMedia, alSearch } from './anilist-client.js'
import type { JsonObject, ChainPart, ChainEntry } from './types.js'

export async function searchAniListTitles(title: string): Promise<JsonObject[]> {
  const query =
    'query($t:String){Page(perPage:12){media(search:$t,type:ANIME,sort:SEARCH_MATCH){id format seasonYear episodes title{romaji english native} coverImage{large extraLarge}}}}'
  const matches = await alSearch(query, { t: title.trim() })
  return matches.map(media => {
    const titles = media.title || {}
    const cover = media.coverImage || {}
    return {
      id: Number(media.id),
      title: titles.english || titles.romaji || titles.native || `AniList #${media.id}`,
      romaji: titles.romaji || null,
      year: media.seasonYear || null,
      format: media.format || null,
      episodes: media.episodes ?? null,
      cover: cover.extraLarge || cover.large || null,
    }
  })
}

const TITLE_YEAR_RE = /\s*\((19\d\d|20\d\d)\)\s*$/

export function extractTitleYear(title: string): number | null {
  const match = String(title || '').match(TITLE_YEAR_RE)
  return match ? Number(match[1]) : null
}

export function stripTitleYear(title: string): string {
  return String(title || '')
    .replace(TITLE_YEAR_RE, '')
    .trim()
}

export function normalizeTitle(title: string): string {
  if (!title) return ''
  return stripTitleYear(title)
    .replace(/×/g, 'x')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/[«»]/g, '')
    .replace(/\s*[:-]\s*(The\s+Movie|Movie|Theatrical)\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function searchCandidates(title: string): string[] {
  const normalized = normalizeTitle(title)
  const spaced = normalized.replace(/([a-z])\s*([Xx])\s*([A-Z])/g, '$1 $2 $3')
  const candidates = extractTitleYear(title) ? [normalized, spaced, title] : [title, normalized, spaced]
  const seen = new Set<string>()
  return candidates.filter(candidate => {
    const key = candidate?.toLowerCase()
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function titleKey(title?: string | null): string {
  return (title || '')
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^a-z0-9]+/g, '')
}

// AniList often disambiguates a TV series from its same-named OVA with "(TV)",
// and writes the title's "x" as a multiplication sign.
function candidateTitleKey(title?: string | null): string {
  return titleKey(
    String(title || '')
      .replace(/×/g, 'x')
      .replace(/\s*\(TV\)\s*$/i, ''),
  )
}

function collapseRomanization(key: string): string {
  return key.replace(/uu/g, 'u').replace(/ou/g, 'o')
}

export function pickAniListSearchResult(candidates: JsonObject[], title: string): JsonObject | null {
  const wanted = titleKey(title)
  const wantedStripped = titleKey(stripTitleYear(title))
  const wantedCollapsed = collapseRomanization(wantedStripped || wanted)
  const wantedYear = extractTitleYear(title)
  const score = (media: JsonObject): number[] => {
    const titles = media.title || {}
    const titleScore = Math.max(
      0,
      ...['english', 'romaji', 'native'].map(key => {
        const candidateKey = candidateTitleKey(titles[key])
        if (!candidateKey) return 0
        if (candidateKey === wanted || (wantedStripped && candidateKey === wantedStripped)) return 3
        return wantedCollapsed && collapseRomanization(candidateKey) === wantedCollapsed ? 2 : 0
      }),
    )
    const yearMatch = wantedYear ? (Number(media.seasonYear) === wantedYear ? 1 : 0) : 0
    const seasonFormat = ['TV', 'TV_SHORT', 'ONA'].includes(media.format)
    return [titleScore, yearMatch, seasonFormat ? 1 : 0, -(media.seasonYear || 9999), -(media.id || 0)]
  }
  const compare = (left: number[], right: number[]) => {
    for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return left[i] - right[i]
    return 0
  }
  return candidates.reduce<JsonObject | null>(
    (best, candidate) => (!best || compare(score(candidate), score(best)) > 0 ? candidate : best),
    null,
  )
}

const SEASON_FORMATS = new Set(['TV', 'TV_SHORT', 'ONA'])

/**
 * Lookups cached before the format was recorded may have picked a same-named OVA,
 * special, or movie over its TV series. Search those once more; series matches stay cached.
 */
function needsLookupRecheck(entry: JsonObject, cache: JsonObject): boolean {
  if (entry.format !== undefined) return false
  const format = cache[`media:v1:${entry.id}`]?.media?.format
  return typeof format === 'string' && !SEASON_FORMATS.has(format)
}

export async function anilistLookup(
  title: string,
  cache: JsonObject,
  search = alSearch,
  persist = saveCache,
): Promise<JsonObject | null> {
  const cacheKey = `lookup:v3:${title}`
  const cached = cache[cacheKey]
  if (cached && !needsLookupRecheck(cached, cache)) return cached
  const query =
    'query($t:String){Page(perPage:10){media(search:$t,type:ANIME,sort:SEARCH_MATCH){id format season seasonYear episodes title{romaji english native} coverImage{large extraLarge} bannerImage}}}'
  for (const candidate of searchCandidates(title)) {
    let results: JsonObject[]
    try {
      results = await search(query, { t: candidate })
    } catch (error) {
      // A failed recheck keeps the earlier match rather than failing the title.
      if (cached && !scanRequests.getStore()?.aborted) return cached
      throw error
    }
    const data = pickAniListSearchResult(results, title)
    if (data) {
      const cover = data.coverImage || {}
      const entry = {
        id: data.id,
        cover: cover.extraLarge || cover.large,
        banner: data.bannerImage,
        format: data.format ?? null,
      }
      cache[cacheKey] = entry
      persist(cache)
      return entry
    }
  }
  return cached ?? null
}

const SEASON_ORDER: JsonObject = { WINTER: 0, SPRING: 1, SUMMER: 2, FALL: 3 }
const COUR_PART_RE = /\b(?:part|cour)\s*(?:[-:]\s*)?(\d+|first|second|third|fourth|1st|2nd|3rd|4th)\b/i
const COUR_ORDINALS: JsonObject = { first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4 }

export function courPartNumber(media: JsonObject): number | null {
  const titles = media.title || {}
  for (const title of [titles.english, titles.romaji, titles.native]) {
    const value = String(title || '')
      .match(COUR_PART_RE)?.[1]
      ?.toLowerCase()
    if (value) return /^\d+$/.test(value) ? Number(value) : COUR_ORDINALS[value]
  }
  return null
}

function mediaPart(id: number, data: JsonObject, fallback: JsonObject = {}): ChainPart {
  const cover = data.coverImage || {}
  const titles = data.title || {}
  return {
    id,
    cover: cover.extraLarge || cover.large || fallback.cover,
    banner: data.bannerImage || fallback.banner,
    episodeCount: data.episodes ?? null,
    title: titles.english || titles.romaji,
    titles: [...new Set([titles.english, titles.romaji].filter((title): title is string => Boolean(title)))],
  }
}

export interface AniListDependencies extends MetadataDependencies {
  lookup?: typeof anilistLookup
}

function chainEntry(parts: ChainPart[], season = 1): ChainEntry {
  const first = parts[0]
  return {
    season,
    id: first.id,
    ids: parts.map(part => part.id),
    parts,
    cover: first.cover,
    banner: first.banner,
    episodeCount: parts.every(part => part.episodeCount !== null)
      ? parts.reduce((sum, part) => sum + (part.episodeCount ?? 0), 0)
      : null,
  }
}

/** Resolve only the explicitly selected entries, in episode order, without following sequels. */
export async function anilistSeason(
  ids: number[],
  cache: JsonObject,
  dependencies: AniListDependencies = {},
): Promise<ChainEntry | null> {
  const now = (dependencies.now || Date.now)()
  const key = `season:v2:${ids.join(',')}`
  if (freshCache(cache[key], now)) return cache[key].entry
  const records = await loadAniListMedia([...ids, ...(dependencies.prefetchIds || [])], cache, dependencies)
  const parts: ChainPart[] = []
  for (const id of ids) {
    const data = records.get(id)
    if (!data) return null
    parts.push(mediaPart(id, data))
  }
  if (!parts.length) return null
  const entry = chainEntry(parts)
  cache[key] = { entry, fetched_at: metadataFetchedAt(ids, cache, now) }
  ;(dependencies.persist || saveCache)(cache)
  return entry
}

export async function anilistChain(
  title: string,
  cache: JsonObject,
  dependencies: AniListDependencies = {},
  overrideId?: number,
  options: { requiredSeasons?: number[] } = {},
): Promise<ChainEntry[]> {
  const lookup = dependencies.lookup || anilistLookup
  const persist = dependencies.persist || saveCache
  const base = overrideId ? { id: overrideId } : await lookup(title, cache)
  if (!base) return []
  const chainKey = `chain:v9:${base.id}`
  const now = (dependencies.now || Date.now)()
  const cached = cache[chainKey]
  const requiredSeason = Math.max(0, ...(options.requiredSeasons || []))
  // A newly observed Sonarr season triggers one refresh even for a recent chain.
  // Remember that check so disconnected sequels do not force requests on every scan.
  if (
    freshCache(cached, now) &&
    Array.isArray(cached.chain) &&
    requiredSeason <= Math.max(cached.checked_through_season || 0, cached.chain.length)
  )
    return cached.chain
  const knownIds: number[] = (Array.isArray(cached?.chain) ? cached.chain : []).flatMap(
    (entry: ChainEntry) => entry.ids || [entry.id],
  )
  // Newly observed seasons must recheck relations even if raw metadata is fresh.
  const refreshIds = freshCache(cached, now) ? [base.id, ...knownIds] : []
  await loadAniListMedia([base.id, ...knownIds, ...(dependencies.prefetchIds || [])], cache, dependencies, refreshIds)
  const nodes = new Map<number, JsonObject>()
  const seen = new Set<number>([base.id])
  const queue = [base.id as number]
  while (queue.length && nodes.size < 50) {
    const ids = queue.splice(0, Math.min(METADATA_BATCH_SIZE, 50 - nodes.size))
    const records = await loadAniListMedia(ids, cache, dependencies)
    for (const id of ids) {
      const data = records.get(id)
      if (!data) continue
      nodes.set(id, data)
      for (const edge of data.relations?.edges || []) {
        const nextId = edge.node?.id
        const nextType = edge.node?.type
        if (edge.relationType === 'SEQUEL' && (!nextType || nextType === 'ANIME') && nextId && !seen.has(nextId)) {
          seen.add(nextId)
          queue.push(nextId)
        }
      }
    }
  }
  if (!nodes.has(base.id)) return []
  const discovery = new Map([...nodes.keys()].map((id, index) => [id, index]))
  const seasonIds = [...nodes.keys()].filter(id => id !== base.id && SEASON_FORMATS.has(nodes.get(id)?.format))
  seasonIds.sort((left, right) => {
    const a = nodes.get(left) || {}
    const b = nodes.get(right) || {}
    const aa = [discovery.get(left) || 0, a.seasonYear || 0, SEASON_ORDER[a.season] ?? 4, left]
    const bb = [discovery.get(right) || 0, b.seasonYear || 0, SEASON_ORDER[b.season] ?? 4, right]
    for (let index = 0; index < aa.length; index += 1) if (aa[index] !== bb[index]) return aa[index] - bb[index]
    return 0
  })
  const groups: number[][] = [[base.id]]
  const groupById = new Map<number, number[]>([[base.id, groups[0]]])
  for (const id of seasonIds) {
    const data = nodes.get(id)!
    let group: number[] | undefined
    if ((courPartNumber(data) || 0) >= 2) {
      const prequels = (data.relations?.edges || [])
        .filter((edge: JsonObject) => edge.relationType === 'PREQUEL')
        .map((edge: JsonObject) => edge.node?.id)
      group = prequels.map((prequel: number) => groupById.get(prequel)).find(Boolean) || groups.at(-1)
    }
    if (!group) {
      group = []
      groups.push(group)
    }
    group.push(id)
    groupById.set(id, group)
  }
  const chain = groups.map((ids, index) => {
    const parts = ids.map(id => mediaPart(id, nodes.get(id) || {}, id === base.id ? base : {}))
    return chainEntry(parts, index + 1)
  })
  cache[chainKey] = {
    chain,
    fetched_at: metadataFetchedAt([...seen], cache, now),
    checked_through_season: Math.max(requiredSeason, chain.length),
  }
  persist(cache)
  return chain
}
