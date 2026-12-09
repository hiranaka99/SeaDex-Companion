import { existsSync, readFileSync } from 'node:fs'
import { isRecord } from '../shared/guards.js'
import { errorMessage } from '../shared/errors.js'
import { ANILIST, fetchWithTimeout, scanRequests, sleep as httpSleep } from './http.js'
import { log } from './logging.js'
import { CACHE_FILE } from './paths.js'
import { writeJsonAtomic, writeJsonAtomicAsync } from './persistence.js'
import type { SeasonMatch } from './season-layout.js'
import type { ChainEntry, ChainPart, JsonObject } from './types.js'

export const ANILIST_CACHE_TTL = 24 * 60 * 60 * 1000
/** AniList returns at most 50 entries per page; a full page halves the paced requests of a metadata refresh. */
const METADATA_BATCH_SIZE = 50
/** How long new AniList metadata may wait in memory before it is written. */
const CACHE_FLUSH_DELAY_MS = 30_000
/** Requests of AniList's quota an interactive search leaves to batches before it waits its turn like one. */
const INTERACTIVE_QUOTA_RESERVE = 10
/** Batch requests start at least this far apart, which keeps them inside AniList's 30 requests a minute. */
const BATCH_PACING_MS = 2100
/** How long a manual-match search answer is reused before AniList is asked again. */
const SEARCH_CACHE_TTL_MS = 5 * 60_000
/** How many manual-match searches are remembered; the least recently used is forgotten first. */
const SEARCH_CACHE_SIZE = 100

const MEDIA_FIELDS =
  'id format season seasonYear episodes title{romaji english native} coverImage{large} bannerImage relations{edges{relationType node{id type}}}'
const BATCH_QUERY = `query($ids:[Int]){Page(page:1,perPage:${METADATA_BATCH_SIZE}){media(id_in:$ids,type:ANIME){${MEDIA_FIELDS}}}}`
const LOOKUP_SEARCH_QUERY =
  'query($t:String){Page(perPage:10){media(search:$t,type:ANIME,sort:SEARCH_MATCH){id format season seasonYear episodes title{romaji english native} coverImage{large} bannerImage}}}'
const INTERACTIVE_SEARCH_QUERY =
  'query($t:String){Page(perPage:12){media(search:$t,type:ANIME,sort:SEARCH_MATCH){id format seasonYear episodes title{romaji english native} coverImage{medium}}}}'

export interface AniListSearchResult {
  id: number
  title: string
  romaji: string | null
  year: number | null
  format: string | null
  episodes: number | null
  cover: string | null
}

export interface AniListCacheInfo {
  entries: number
  valid: boolean
}

/**
 * What one library title asks of AniList. A scan builds one per title and gives the same requests to `warm` and
 * then, one at a time, to `resolveTitle`, so what warming loads is what resolving looks for.
 */
export interface AniListTitleRequest {
  /** The library's title: looked up when no `mappingId` overrides it. */
  title: string
  /** A manual title override: the AniList entry that starts the title's sequel chain. */
  mappingId?: number
  /** Seasons matched by hand to AniList entries in episode order: their metadata is loaded, sequels not followed. */
  manualSeasons?: ReadonlyMap<number, number[]>
  /** The seasons matched automatically, which the title's chain must reach. No chain is resolved without them. */
  requiredSeasons?: number[]
}

export interface AniListTitleResolution {
  chain: ChainEntry[]
  matches: Map<number, SeasonMatch>
  groupId: number | null
}

export interface AniListOptions {
  /** Cache JSON file path, or `null` for pure in-memory operation. */
  cacheFile?: string | null
  /** Pre-downloaded raw media map for offline execution (implies `cacheFile: null` unless specified). */
  offlineMedia?: Readonly<Record<string, JsonObject>>
  /** HTTP transport adapter for AniList GraphQL queries. */
  fetch?: typeof fetchWithTimeout
  /** Clock returning epoch milliseconds for TTL and request pacing. */
  now?: () => number
  /** Delay adapter for request pacing and rate-limit backoff. */
  sleep?: (milliseconds: number) => Promise<void>
}

export interface AniList {
  /**
   * Loads a scan's AniList metadata before its titles are resolved, so that resolving the same requests needs no
   * paced request: manual IDs and cached lookup and chain IDs first, then each title's lookup, then the sequels of
   * every chain that needs traversing, level by level across all titles, in 50-entry pages. A recent chain that
   * misses a newly required season has its relations refreshed in those pages too, as `resolveTitle` would.
   * `onLookup` hears of each title about to be searched, with how many of the searches are done and how many
   * there are.
   */
  warm(
    requests: readonly AniListTitleRequest[],
    onLookup?: (title: string, done: number, total: number) => void,
  ): Promise<void>
  /** Resolves one title's automatic chain, manual season matches, and canonical groupId fallback. */
  resolveTitle(request: AniListTitleRequest): Promise<AniListTitleResolution>
  /** Resolves one title's automatic sequel chain. */
  resolveChain(title: string, options?: { overrideId?: number; requiredSeasons?: number[] }): Promise<ChainEntry[]>
  /**
   * Interactive title search for the manual-match dialog. A repeat within 5 minutes is answered from the
   * search cache; otherwise it starts at once while AniList's reported quota has room, and otherwise, or
   * after a 429, waits its turn in the 2.1-second serialized queue.
   */
  search(query: string): Promise<AniListSearchResult[]>
  /** Synchronous in-memory romaji and English titles for the requested IDs. */
  cachedTitles(ids: readonly number[]): string[]
  /** Entry count and validity of the cache (detects corrupt disk JSON before first read). */
  cacheInfo(): AniListCacheInfo
  /**
   * Cancels pending flush timer and atomically writes dirty metadata before returning, as a graceful shutdown
   * needs; returns whether anything was written.
   */
  flush(): boolean
  /**
   * Cancels pending flush timer and atomically writes dirty metadata off the event loop, as the debounce and a
   * scan's end do; resolves with whether anything was written. A failed write rejects and keeps the metadata dirty.
   */
  save(): Promise<boolean>
  /** Cancels pending timer, clears in-memory cache, writes `{}` when disk-backed; returns cleared count. */
  clear(): number
  /** Cancels pending timer without writing (used when a runtime is replaced). */
  discard(): void
}

/** Narrow scan-facing interface accepted by `ScanDependencies.anilist`. */
export type AniListScanner = Pick<AniList, 'warm' | 'resolveTitle' | 'save'>

// ---------------------------------------------------------------------------
// Internal source adapters (GraphQL over fetch vs offline snapshot map)
// ---------------------------------------------------------------------------

/**
 * Which lane a request takes: `interactive` searches from the manual-match dialog start at once while
 * AniList's quota allows; `paced` requests (scan title lookups, metadata and relation fetches) stay paced and
 * serialized.
 */
type RequestLane = 'interactive' | 'paced'

/** One GraphQL request on its way: what it asks, how its answer reads, its lane, and the attempts it has made. */
interface PendingRequest {
  payload: JsonObject
  /** A `search` answers a not-found with no entries; a `batch` must answer with a page of media. */
  kind: 'search' | 'batch'
  lane: RequestLane
  attempt: number
}

/** What a request that skipped the queue answers when it must wait its turn after all. */
const REJOIN_QUEUE = Symbol('rejoin queue')

interface SourceAdapter {
  search(query: string, rawQuery: string, lane: RequestLane): Promise<JsonObject[]>
  batch(ids: number[]): Promise<JsonObject[]>
}

function waitForTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return previous
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) {
      abort()
      return
    }
    signal.addEventListener('abort', abort, { once: true })
    void previous.then(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    })
  })
}

function createGraphQLSource(dependencies: Pick<AniListOptions, 'fetch' | 'now' | 'sleep'> = {}): SourceAdapter {
  const transport = dependencies.fetch || fetchWithTimeout
  const pause = dependencies.sleep || httpSleep
  const now = dependencies.now || Date.now
  /** When the last request started: pacing counts from there, not from when it finished. */
  let lastStarted: number | null = null
  /** AniList's last reported `X-RateLimit-Remaining`, less the requests started since; `null` when unknown. */
  let remaining: number | null = null
  /** When AniList's quota refills, from `X-RateLimit-Reset`; `null` when unknown. */
  let resetAt: number | null = null
  /** No request starts before this time, after AniList rate-limited one. */
  let blockedUntil = 0
  let tail = Promise.resolve()

  /** Whether an interactive search may skip the batch pacing now. */
  function hasHeadroom(): boolean {
    return remaining !== null && remaining > INTERACTIVE_QUOTA_RESERVE && now() >= blockedUntil
  }

  function readQuota(response: Response) {
    const reported = Number.parseInt(response.headers.get('X-RateLimit-Remaining') ?? '', 10)
    if (Number.isFinite(reported)) remaining = reported
    const reset = Number.parseInt(response.headers.get('X-RateLimit-Reset') ?? '', 10)
    if (Number.isFinite(reset)) resetAt = reset * 1000
  }

  /** How long the next request waits: out a rate limit or an exhausted quota, then out the pacing unless it may skip it. */
  function delayBeforeStart(lane: RequestLane): number {
    const current = now()
    if (resetAt !== null && current >= resetAt) {
      // The quota has refilled since AniList last reported it.
      remaining = null
      resetAt = null
    }
    const exhausted = remaining !== null && remaining <= 0 && resetAt !== null ? resetAt : 0
    const blocked = Math.max(blockedUntil, exhausted) - current
    const immediate = lane === 'interactive' && hasHeadroom()
    const paced = immediate || lastStarted === null ? 0 : BATCH_PACING_MS - (current - lastStarted)
    return Math.max(blocked, paced)
  }

  /** How long to back off after a 429: AniList's `Retry-After`, else its reset time, else exponentially. */
  function rateLimitBackoff(response: Response, attempt: number): number {
    const retryAfter = Number(response.headers.get('Retry-After') || 0)
    if (retryAfter > 0) return (retryAfter + 1) * 1000
    const untilReset = resetAt === null ? 0 : resetAt - now()
    if (untilReset > 0) return untilReset
    return Math.min(3000 * 2 ** attempt, 60_000)
  }

  /**
   * Sends one request, retrying it up to six attempts in all. A request that skipped the queue (`queued` false)
   * keeps skipping it only while the quota has room: once it would have to wait, as after a 429, it answers
   * `REJOIN_QUEUE` so its next attempt waits its turn behind the paced queue instead of beside its head.
   */
  async function perform(pending: PendingRequest, queued: boolean): Promise<JsonObject[] | typeof REJOIN_QUEUE> {
    const { payload, kind, lane } = pending
    const label = `${kind} `
    let lastError = 'unknown error'
    for (; pending.attempt < 6; pending.attempt++) {
      const attempt = pending.attempt
      scanRequests.getStore()?.throwIfAborted()
      if (!queued && !hasHeadroom()) return REJOIN_QUEUE
      for (let wait = delayBeforeStart(lane); wait > 0;) {
        const heldUntil = blockedUntil
        await pause(wait)
        // A 429 another request met during the wait holds this one back too.
        wait = blockedUntil > heldUntil ? delayBeforeStart(lane) : 0
      }
      lastStarted = now()
      if (remaining !== null) remaining--
      let response: Response
      try {
        response = await transport(
          ANILIST,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
          30_000,
        )
      } catch (error) {
        scanRequests.getStore()?.throwIfAborted()
        lastError = errorMessage(error)
        log('WARNING', `AniList ${label}network error, retrying: ${lastError}`)
        await pause(3000)
        continue
      }
      readQuota(response)
      if (response.status === 429) {
        lastError = 'HTTP 429 (rate limited)'
        const backoff = rateLimitBackoff(response, attempt)
        // Every request, in either lane, waits the backoff out.
        blockedUntil = Math.max(blockedUntil, now() + backoff)
        log('WARNING', `AniList ${label}rate limit (HTTP 429), backing off ${Math.round(backoff / 1000)}s`)
        continue
      }
      if (response.status === 404 && kind === 'search') {
        log('WARNING', `AniList ${label}returned HTTP 404 (not found / non-anime ID), skipping`)
        return []
      }
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 160)
        lastError = `HTTP ${response.status}${detail ? `: ${detail}` : ''}`
        log('WARNING', `AniList ${label}request failed (${lastError}), retrying`)
        await pause(3000)
        continue
      }
      let body: JsonObject
      try {
        body = (await response.json()) as JsonObject
        if (kind === 'batch' && !body?.errors?.length && !Array.isArray(body?.data?.Page?.media))
          throw new Error('missing Page.media array')
      } catch (error) {
        lastError = `invalid JSON: ${errorMessage(error)}`
        log('WARNING', `AniList ${label}response was invalid, retrying: ${lastError}`)
        await pause(3000)
        continue
      }
      if (Array.isArray(body?.errors) && body.errors.length) {
        if (
          kind === 'search' &&
          body.errors.every((error: JsonObject) => error?.status === 404 || error?.message === 'Not Found.')
        ) {
          log('WARNING', `AniList ${label}returned GraphQL 404 Not Found, skipping`)
          return []
        }
        lastError = body.errors.map((error: JsonObject) => error?.message || 'GraphQL error').join('; ')
        log('WARNING', `AniList ${label}GraphQL error, retrying: ${lastError}`)
        await pause(3000)
        continue
      }
      return (body?.data?.Page?.media as JsonObject[] | undefined) || []
    }
    throw new Error(`AniList ${label}request failed after 6 attempts: ${lastError}`)
  }

  async function request(payload: JsonObject, kind: PendingRequest['kind'], lane: RequestLane): Promise<JsonObject[]> {
    const pending: PendingRequest = { payload, kind, lane, attempt: 0 }
    // An interactive search with quota to spare skips the queue; everything else waits its turn.
    if (lane === 'interactive' && hasHeadroom()) {
      const answer = await perform(pending, false)
      if (answer !== REJOIN_QUEUE) return answer
    }
    return inTurn(pending)
  }

  /** Performs the request once every request queued before it is done. */
  function inTurn(pending: PendingRequest): Promise<JsonObject[]> {
    const previous = tail
    let unlock!: () => void
    const current = new Promise<void>(resolve => {
      unlock = resolve
    })
    tail = previous.then(() => current)
    return (async () => {
      try {
        // Queued searches and scans share one rate limit. Cancelled queued scans leave
        // promptly without allowing later queued requests to overtake the queue.
        await waitForTurn(previous, scanRequests.getStore())
        return (await perform(pending, true)) as JsonObject[]
      } finally {
        unlock()
      }
    })()
  }

  return {
    search: (title, query, lane) => request({ query, variables: { t: title } }, 'search', lane),
    batch: ids => request({ query: BATCH_QUERY, variables: { ids } }, 'batch', 'paced'),
  }
}

function createOfflineSource(mediaMap: Readonly<Record<string, JsonObject>>): SourceAdapter {
  return {
    search: async () => [],
    batch: async ids =>
      ids.flatMap(id => {
        const entry = mediaMap[String(id)]
        return entry ? [entry] : []
      }),
  }
}

// ---------------------------------------------------------------------------
// Internal cache stores (lazy JSON file with debounced flush vs memory-only)
// ---------------------------------------------------------------------------

interface CacheStore {
  data(): JsonObject
  markDirty(): void
  info(): AniListCacheInfo
  flush(): boolean
  save(): Promise<boolean>
  clear(): number
  discard(): void
}

function createFileStore(filePath: string): CacheStore {
  let entries: JsonObject | null = null
  let valid = true
  let dirty = false
  let flushTimer: NodeJS.Timeout | undefined

  function ensureLoaded(): JsonObject {
    if (entries) return entries
    if (!existsSync(filePath)) {
      entries = {}
      valid = true
      return entries
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
      if (isRecord(parsed)) {
        entries = parsed
        valid = true
      } else {
        entries = {}
        valid = false
      }
    } catch {
      entries = {}
      valid = false
    }
    return entries
  }

  function clearTimer(): void {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }

  function flush(): boolean {
    clearTimer()
    if (!dirty || !entries) return false
    writeJsonAtomic(filePath, entries)
    dirty = false
    valid = true
    return true
  }

  async function save(): Promise<boolean> {
    clearTimer()
    if (!dirty || !entries) return false
    dirty = false
    try {
      // The entries as they stand when the write's turn comes; a clear or shutdown flush made meanwhile wins.
      const written = (await writeJsonAtomicAsync(filePath, () => entries ?? undefined)) !== null
      if (written) valid = true
      return written
    } catch (error) {
      dirty = true
      throw error
    }
  }

  return {
    data: ensureLoaded,
    markDirty() {
      dirty = true
      flushTimer ??= setTimeout(() => {
        save().catch((error: unknown) => log('WARNING', `AniList cache could not be saved: ${errorMessage(error)}`))
      }, CACHE_FLUSH_DELAY_MS)
      flushTimer.unref?.()
    },
    info() {
      const current = ensureLoaded()
      return { entries: Object.keys(current).length, valid }
    },
    flush,
    save,
    clear() {
      const cleared = Object.keys(ensureLoaded()).length
      clearTimer()
      entries = {}
      dirty = false
      valid = true
      writeJsonAtomic(filePath, {}, true)
      return cleared
    },
    discard() {
      clearTimer()
      dirty = false
    },
  }
}

function createMemoryStore(): CacheStore {
  let entries: JsonObject = {}
  return {
    data: () => entries,
    markDirty() {},
    info: () => ({ entries: Object.keys(entries).length, valid: true }),
    flush: () => false,
    save: () => Promise.resolve(false),
    clear() {
      const cleared = Object.keys(entries).length
      entries = {}
      return cleared
    },
    discard() {},
  }
}

// ---------------------------------------------------------------------------
// Title normalization, scoring, and chain assembly
// ---------------------------------------------------------------------------

const TITLE_YEAR_RE = /\s*\((19\d\d|20\d\d)\)\s*$/
const SEASON_FORMATS = new Set(['TV', 'TV_SHORT', 'ONA'])
const SEASON_ORDER: Record<string, number> = { WINTER: 0, SPRING: 1, SUMMER: 2, FALL: 3 }
const COUR_PART_RE = /\b(?:part|cour)\s*(?:[-:]\s*)?(\d+|first|second|third|fourth|1st|2nd|3rd|4th)\b/i
const COUR_ORDINALS: Record<string, number> = {
  first: 1,
  '1st': 1,
  second: 2,
  '2nd': 2,
  third: 3,
  '3rd': 3,
  fourth: 4,
  '4th': 4,
}

function extractTitleYear(title: string): number | null {
  const match = String(title || '').match(TITLE_YEAR_RE)
  return match ? Number(match[1]) : null
}

function stripTitleYear(title: string): string {
  return String(title || '')
    .replace(TITLE_YEAR_RE, '')
    .trim()
}

function normalizeTitle(title: string): string {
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

function searchCandidates(title: string): string[] {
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

function titleKey(title?: string | null): string {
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

function courPartNumber(media: JsonObject): number | null {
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
    cover: cover.large || fallback.cover,
    banner: data.bannerImage || fallback.banner,
    episodeCount: data.episodes ?? null,
    title: titles.english || titles.romaji,
    titles: [...new Set([titles.english, titles.romaji].filter((title): title is string => Boolean(title)))],
  }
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

/** The most AniList entries one chain traversal visits. */
const CHAIN_NODE_LIMIT = 50

/** One chain's breadth-first walk along `SEQUEL` relations from its first entry. */
interface SequelWalk {
  /** The entries found so far, in discovery order. */
  nodes: Map<number, JsonObject>
  /** Every ID queued so far, found or not. */
  seen: Set<number>
  /** The IDs to load next, or none once the walk is done. */
  next(): number[]
  /** Records the loaded entries of the IDs `next` gave and queues their sequels. */
  visit(ids: number[], records: ReadonlyMap<number, JsonObject>): void
}

function sequelWalk(baseId: number): SequelWalk {
  const nodes = new Map<number, JsonObject>()
  const seen = new Set<number>([baseId])
  const queue = [baseId]
  return {
    nodes,
    seen,
    next: () =>
      queue.length && nodes.size < CHAIN_NODE_LIMIT
        ? queue.splice(0, Math.min(METADATA_BATCH_SIZE, CHAIN_NODE_LIMIT - nodes.size))
        : [],
    visit(ids, records) {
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
    },
  }
}

/** Whether a cached chain was checked through the latest Sonarr season a title needs. */
function chainCovers(cached: JsonObject, requiredSeason: number): boolean {
  return (
    Array.isArray(cached.chain) && requiredSeason <= Math.max(cached.checked_through_season || 0, cached.chain.length)
  )
}

function freshCache(entry: unknown, now: number): boolean {
  if (!isRecord(entry)) return false
  return typeof entry.fetched_at === 'number' && entry.fetched_at <= now && now - entry.fetched_at < ANILIST_CACHE_TTL
}

function metadataFetchedAt(ids: number[], cache: JsonObject, now: number): number {
  return Math.min(now, ...ids.map(id => Number(cache[`media:v1:${id}`]?.fetched_at ?? now)))
}

/**
 * Lookups cached before the format was recorded may have picked a same-named OVA,
 * special, or movie over its TV series. Search those once more; series matches stay cached.
 */
function needsLookupRecheck(entry: JsonObject, cache: JsonObject): boolean {
  if (entry.format !== undefined) return false
  const format = cache[`media:v1:${entry.id}`]?.media?.format
  return typeof format === 'string' && !SEASON_FORMATS.has(format)
}

// ---------------------------------------------------------------------------
// AniList module construction and active runtime management
// ---------------------------------------------------------------------------

/**
 * What warming loads for a scan's title requests: every manual season's IDs, each overriding entry and each title to
 * look up (both start a chain), and the seasons each chain must reach, keyed by its override or title as
 * `resolveTitle` keys the same request.
 */
function warmTargets(requests: readonly AniListTitleRequest[]) {
  const ids: number[] = []
  const overrideIds: number[] = []
  const titles: string[] = []
  const overrideSeasons = new Map<number, number[]>()
  const titleSeasons = new Map<string, number[]>()
  for (const { title, mappingId, manualSeasons, requiredSeasons = [] } of requests) {
    for (const seasonIds of manualSeasons?.values() ?? []) ids.push(...seasonIds)
    if (!requiredSeasons.length) continue
    if (mappingId) {
      overrideIds.push(mappingId)
      overrideSeasons.set(mappingId, [...(overrideSeasons.get(mappingId) ?? []), ...requiredSeasons])
    } else {
      titles.push(title)
      titleSeasons.set(title, [...(titleSeasons.get(title) ?? []), ...requiredSeasons])
    }
  }
  return { ids, overrideIds, titleList: [...new Set(titles)], overrideSeasons, titleSeasons }
}

/** Creates an isolated AniList instance (memory-only unless `cacheFile` is provided). */
export function createAniList(options: AniListOptions = {}): AniList {
  const now = options.now ?? Date.now
  const cacheFile = options.cacheFile !== undefined ? options.cacheFile : null
  const store = cacheFile ? createFileStore(cacheFile) : createMemoryStore()
  const source = options.offlineMedia
    ? createOfflineSource(options.offlineMedia)
    : createGraphQLSource({ fetch: options.fetch, now, sleep: options.sleep })
  const searches = new Map<string, { results: AniListSearchResult[]; at: number }>()
  /** Title lookups the last `warm` made, each kept until the title's resolution takes it. */
  const warmedLookups = new Map<string, JsonObject | null>()
  /** Media the last `warm` refreshed for a newly required season, each kept until a chain's resolution takes it. */
  const warmedRefreshes = new Set<number>()

  async function loadMedia(ids: number[], refreshIds: number[] = []): Promise<Map<number, JsonObject>> {
    const cache = store.data()
    const refresh = new Set(refreshIds)
    const unique = [...new Set(ids)].filter(id => Number.isSafeInteger(id) && id > 0)
    const currentNow = now()
    const missing = unique.filter(id => {
      const cached = cache[`media:v1:${id}`]
      return refresh.has(id) || !freshCache(cached, currentNow) || !(cached.media === null || cached.media?.id === id)
    })
    for (let offset = 0; offset < missing.length; offset += METADATA_BATCH_SIZE) {
      scanRequests.getStore()?.throwIfAborted()
      const batchIds = missing.slice(offset, offset + METADATA_BATCH_SIZE)
      const records = await source.batch(batchIds)
      scanRequests.getStore()?.throwIfAborted()
      if (!Array.isArray(records) || records.some(record => !record || !batchIds.includes(record.id)))
        throw new Error('AniList returned invalid batch metadata')
      const byId = new Map(records.map(record => [record.id as number, record]))
      const fetchedAt = now()
      for (const id of batchIds) cache[`media:v1:${id}`] = { media: byId.get(id) ?? null, fetched_at: fetchedAt }
      store.markDirty()
    }
    return new Map(
      unique.flatMap(id => {
        const media = cache[`media:v1:${id}`]?.media
        return media ? [[id, media] as [number, JsonObject]] : []
      }),
    )
  }

  /** A title's saved lookup, unless it must be searched again. */
  function settledLookup(title: string): JsonObject | undefined {
    const cache = store.data()
    const cached = cache[`lookup:v3:${title}`]
    return cached && !needsLookupRecheck(cached, cache) ? cached : undefined
  }

  async function lookupTitle(title: string): Promise<JsonObject | null> {
    // The answer warming just found is used once, so a title it found no match for is not searched twice.
    if (warmedLookups.has(title)) {
      const warmed = warmedLookups.get(title)!
      warmedLookups.delete(title)
      return warmed
    }
    const settled = settledLookup(title)
    if (settled) return settled
    const cache = store.data()
    const cacheKey = `lookup:v3:${title}`
    const cached = cache[cacheKey]
    for (const candidate of searchCandidates(title)) {
      let results: JsonObject[]
      try {
        results = await source.search(candidate, LOOKUP_SEARCH_QUERY, 'paced')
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
          cover: cover.large,
          banner: data.bannerImage,
          format: data.format ?? null,
        }
        cache[cacheKey] = entry
        store.markDirty()
        return entry
      }
    }
    return cached ?? null
  }

  async function resolveSeason(ids: number[]): Promise<ChainEntry | null> {
    const cache = store.data()
    const currentNow = now()
    const key = `season:v2:${ids.join(',')}`
    if (freshCache(cache[key], currentNow)) return cache[key].entry as ChainEntry
    const records = await loadMedia(ids)
    const parts: ChainPart[] = []
    for (const id of ids) {
      const data = records.get(id)
      if (!data) return null
      parts.push(mediaPart(id, data))
    }
    if (!parts.length) return null
    const entry = chainEntry(parts)
    cache[key] = { entry, fetched_at: metadataFetchedAt(ids, cache, currentNow) }
    store.markDirty()
    return entry
  }

  async function resolveChain(
    title: string,
    chainOptions: { overrideId?: number; requiredSeasons?: number[] } = {},
  ): Promise<ChainEntry[]> {
    const cache = store.data()
    const base = chainOptions.overrideId ? { id: chainOptions.overrideId } : await lookupTitle(title)
    if (!base) return []
    const chainKey = `chain:v9:${base.id}`
    const currentNow = now()
    const cached = cache[chainKey]
    const requiredSeason = Math.max(0, ...(chainOptions.requiredSeasons || []))
    // A newly observed Sonarr season triggers one refresh even for a recent chain.
    // Remember that check so disconnected sequels do not force requests on every scan.
    if (freshCache(cached, currentNow) && chainCovers(cached, requiredSeason)) return cached.chain as ChainEntry[]
    const knownIds: number[] = (Array.isArray(cached?.chain) ? cached.chain : []).flatMap(
      (entry: ChainEntry) => entry.ids || [entry.id],
    )
    // Newly observed seasons must recheck relations even if raw metadata is fresh, unless warming just did.
    const refreshIds = freshCache(cached, currentNow)
      ? [...new Set([base.id, ...knownIds])].filter(id => !warmedRefreshes.delete(id))
      : []
    await loadMedia([base.id, ...knownIds], refreshIds)
    const walk = sequelWalk(base.id)
    for (let ids = walk.next(); ids.length; ids = walk.next()) walk.visit(ids, await loadMedia(ids))
    const { nodes, seen } = walk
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
      fetched_at: metadataFetchedAt([...seen], cache, currentNow),
      checked_through_season: Math.max(requiredSeason, chain.length),
    }
    store.markDirty()
    return chain
  }

  return {
    async warm(requests, onLookup) {
      const { ids, overrideIds, titleList, overrideSeasons, titleSeasons } = warmTargets(requests)
      warmedLookups.clear()
      warmedRefreshes.clear()
      const cache = store.data()
      const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0
      const collected: number[] = []
      const addChainIds = (id: unknown) => {
        if (!validId(id)) return
        collected.push(id)
        const cachedChain = cache[`chain:v9:${id}`]?.chain
        if (Array.isArray(cachedChain)) {
          for (const entry of cachedChain as ChainEntry[]) collected.push(...(entry.ids || [entry.id]))
        }
      }
      for (const id of [...ids, ...overrideIds]) addChainIds(id)
      for (const title of titleList) addChainIds(cache[`lookup:v3:${title}`]?.id)
      // Saved matches load first, so a lookup sees the format that decides whether it is searched again.
      if (collected.length) await loadMedia(collected)

      /** Each chain's root with the latest Sonarr season its titles need it to reach. */
      const roots = new Map<number, number>()
      const addRoot = (id: number, required: readonly number[] = []) =>
        roots.set(id, Math.max(roots.get(id) ?? 0, ...required))
      for (const id of overrideIds) if (validId(id)) addRoot(id, overrideSeasons.get(id))
      const searched = titleList.filter(title => !settledLookup(title))
      let lookups = 0
      for (const title of titleList) {
        if (searched.includes(title)) onLookup?.(title, lookups++, searched.length)
        const found = await lookupTitle(title)
        warmedLookups.set(title, found)
        if (validId(found?.id)) addRoot(found.id, titleSeasons.get(title))
      }

      // A fresh chain is reused as it is unless it misses a required season: then its relations are refreshed here,
      // together with every other such chain's, and `resolveChain` finds them refreshed.
      const currentNow = now()
      const refreshIds: number[] = []
      const walked = [...roots].filter(([id, requiredSeason]) => {
        const cached = cache[`chain:v9:${id}`]
        if (!freshCache(cached, currentNow) || !Array.isArray(cached.chain)) return true
        if (chainCovers(cached, requiredSeason)) return false
        refreshIds.push(id, ...(cached.chain as ChainEntry[]).flatMap(entry => entry.ids || [entry.id]))
        return true
      })
      if (refreshIds.length) {
        await loadMedia(refreshIds, refreshIds)
        for (const id of refreshIds) warmedRefreshes.add(id)
      }
      const walks = walked.map(([id]) => sequelWalk(id))
      // Each level's new sequels, from every title at once, share the 50-entry pages.
      for (;;) {
        const levels = walks.map(walk => walk.next())
        const wanted = levels.flat()
        if (!wanted.length) break
        const records = await loadMedia(wanted)
        walks.forEach((walk, index) => walk.visit(levels[index], records))
      }
    },

    async resolveTitle({ title, mappingId, manualSeasons, requiredSeasons = [] }) {
      const chain = requiredSeasons.length ? await resolveChain(title, { overrideId: mappingId, requiredSeasons }) : []
      const matches = new Map<number, SeasonMatch>()
      if (manualSeasons) {
        for (const [season, ids] of manualSeasons) {
          matches.set(season, { entry: await resolveSeason(ids), ids })
        }
      }
      const lookup = store.data()[`lookup:v3:${title}`]
      const cachedLookupId = isRecord(lookup) && typeof lookup.id === 'number' ? lookup.id : undefined
      const firstManualId = [...matches.values()].find(match => match.entry)?.entry?.id
      const groupId = chain[0]?.id ?? mappingId ?? cachedLookupId ?? firstManualId ?? null
      return { chain, matches, groupId }
    },

    resolveChain,

    async search(query) {
      const trimmed = query.trim()
      if (!trimmed) return []
      const cached = searches.get(trimmed)
      searches.delete(trimmed)
      if (cached && now() - cached.at <= SEARCH_CACHE_TTL_MS) {
        searches.set(trimmed, cached)
        return cached.results
      }
      const matches = await source.search(trimmed, INTERACTIVE_SEARCH_QUERY, 'interactive')
      const results = matches.map(media => {
        const titles = media.title || {}
        const cover = media.coverImage || {}
        return {
          id: Number(media.id),
          title: titles.english || titles.romaji || titles.native || `AniList #${media.id}`,
          romaji: titles.romaji || null,
          year: media.seasonYear || null,
          format: media.format || null,
          episodes: media.episodes ?? null,
          cover: cover.medium || null,
        }
      })
      searches.set(trimmed, { results, at: now() })
      if (searches.size > SEARCH_CACHE_SIZE) searches.delete(searches.keys().next().value!)
      return results
    },

    cachedTitles(ids) {
      const cache = store.data()
      return ids.flatMap(id => {
        const entry = cache[`media:v1:${id}`]
        const media = isRecord(entry) && isRecord(entry.media) ? entry.media : undefined
        const titles = media && isRecord(media.title) ? media.title : {}
        return [titles.romaji, titles.english].filter(
          (title): title is string => typeof title === 'string' && Boolean(title),
        )
      })
    },

    cacheInfo: () => store.info(),
    flush: () => store.flush(),
    save: () => store.save(),
    clear: () => store.clear(),
    discard: () => store.discard(),
  }
}

let currentRuntime: AniList | undefined

/** The AniList runtime in use: the default disk-backed runtime, or the one created last. */
export function anilistRuntime(): AniList {
  currentRuntime ??= createAniList({ cacheFile: CACHE_FILE })
  return currentRuntime
}

/** Replaces the active AniList runtime, discarding any pending flush timer on the old one. */
export function createAniListRuntime(options: AniListOptions = {}): AniList {
  currentRuntime?.discard()
  const cacheFile = options.cacheFile !== undefined ? options.cacheFile : options.offlineMedia ? null : CACHE_FILE
  currentRuntime = createAniList({ ...options, cacheFile })
  return currentRuntime
}
