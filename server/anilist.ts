import { existsSync, readFileSync } from 'node:fs'
import { isRecord } from '../shared/guards.js'
import { errorMessage } from '../shared/errors.js'
import { ANILIST, fetchWithTimeout, scanRequests, sleep as httpSleep } from './http.js'
import { log } from './logging.js'
import { createSeriesIds, type SeriesIds } from './anime-ids.js'
import { ANIME_IDS_FILE, CACHE_FILE } from './paths.js'
import { writeJsonAtomic, writeJsonAtomicAsync } from './persistence.js'
import type { SeasonMatch } from './season-layout.js'
import type { ChainEntry, ChainPart, JsonObject } from './types.js'

export const ANILIST_CACHE_TTL = 24 * 60 * 60 * 1000
const NO_MATCH_TTL_MS = 3 * 24 * 60 * 60 * 1000
const METADATA_BATCH_SIZE = 50
const MAX_METADATA_PAGES = 10
const QUOTA_WINDOW_MS = 60_000
const QUOTA_PER_MINUTE = 30
const CACHE_FLUSH_DELAY_MS = 30_000
const INTERACTIVE_QUOTA_RESERVE = 10
/** AniList charges one quota unit per Page, even when several share one GraphQL request. */
const BATCH_PACING_MS = 2100
const SEARCH_CACHE_TTL_MS = 5 * 60_000
const SEARCH_CACHE_SIZE = 100

const MEDIA_FIELDS =
  'id format season seasonYear episodes title{romaji english native} coverImage{large} bannerImage relations{edges{relationType node{id type}}}'

function metadataQuery(pages: number[][]) {
  const variables: Record<string, number[]> = {}
  const fields = pages.map((ids, index) => {
    const key = `ids${index || ''}`
    variables[key] = ids
    const alias = index ? `Page${index}:` : ''
    return `${alias}Page(page:1,perPage:${METADATA_BATCH_SIZE}){media(id_in:$${key},type:ANIME){${MEDIA_FIELDS}}}`
  })
  const parameters = Object.keys(variables).map(key => `$${key}:[Int]`)
  return { query: `query(${parameters.join(',')}){${fields.join(' ')}}`, variables }
}

function readMetadata(data: JsonObject | null, pages: number[][]): JsonObject[] {
  return pages.flatMap((ids, index) => {
    const name = `Page${index || ''}`
    const records: JsonObject[] = data?.[name]?.media
    if (!Array.isArray(records)) throw new Error(`missing ${name}.media array`)
    if (records.some(record => !record || !ids.includes(record.id)))
      throw new Error('AniList returned invalid batch metadata')
    return records
  })
}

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

export type TitleKind = 'movie' | 'series'

export interface MovieIdentity {
  year?: number
  otherTitles?: string[]
}

interface TitleSearch extends MovieIdentity {
  title: string
  kind: TitleKind
}

export interface AniListTitleRequest extends TitleSearch {
  tvdbId?: number
  firstSeasonYear?: number
  mappingId?: number
  manualSeasons?: ReadonlyMap<number, number[]>
  requiredSeasons?: number[]
}

export interface AniListTitleResolution {
  chain: ChainEntry[]
  matches: Map<number, SeasonMatch>
  groupId: number | null
}

export interface ChainOptions extends MovieIdentity {
  kind?: TitleKind
  overrideId?: number
  requiredSeasons?: number[]
}

export interface AniListOptions {
  cacheFile?: string | null
  offlineMedia?: Readonly<Record<string, JsonObject>>
  seriesIds?: () => Promise<SeriesIds>
  fetch?: typeof fetchWithTimeout
  now?: () => number
  sleep?: (milliseconds: number) => Promise<void>
}

export interface AniList {
  warm(
    requests: readonly AniListTitleRequest[],
    onLookup?: (title: string, done: number, total: number) => void,
    waitForSources?: () => Promise<void>,
  ): Promise<void>
  resolveTitle(request: AniListTitleRequest): Promise<AniListTitleResolution>
  resolveChain(title: string, options?: ChainOptions): Promise<ChainEntry[]>
  search(query: string): Promise<AniListSearchResult[]>
  cachedTitles(ids: readonly number[]): string[]
  cacheInfo(): AniListCacheInfo
  flush(): boolean
  save(): Promise<boolean>
  clear(): number
  discard(): void
}

export type AniListScanner = Pick<AniList, 'warm' | 'resolveTitle' | 'save'>

type RequestLane = 'interactive' | 'paced'

interface PendingRequest {
  payload: JsonObject
  lane: RequestLane
  attempt: number
  pages?: number[][]
}

const REJOIN_QUEUE = Symbol('rejoin queue')
/** AniList answers a search without matches with an empty page, so a 404 can be an outage. */
const NOT_FOUND: JsonObject[] = []
class RetrySeparately extends Error {}

interface MetadataResponse {
  ids: number[]
  records: JsonObject[]
  fetchedAt: number
}

interface SourceAdapter {
  search(query: string, rawQuery: string, lane: RequestLane): Promise<JsonObject[]>
  batch(ids: number[]): Promise<MetadataResponse[]>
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

/** The time of `clock`, except that it stands still instead of going back when the system clock is set back. */
function neverBack(clock: () => number): () => number {
  let offset = 0
  let latest = -Infinity
  return () => {
    const time = clock()
    offset = Math.max(offset, latest - time)
    return (latest = time + offset)
  }
}

function createGraphQLSource(dependencies: Pick<AniListOptions, 'fetch' | 'now' | 'sleep'> = {}): SourceAdapter {
  const transport = dependencies.fetch || fetchWithTimeout
  const pause = dependencies.sleep || httpSleep
  const wallClock = dependencies.now || Date.now
  const now = neverBack(wallClock)
  let nextPacedStart = 0
  let remaining: number | null = null
  let windowEnd = 0
  let recentStarts: number[] = []
  let resetAt: number | null = null
  let blockedUntil = 0
  let tail = Promise.resolve()

  function availableQuota(current: number): number | null {
    if (current >= windowEnd) {
      remaining = null
      resetAt = null
    }
    return remaining
  }

  function hasHeadroom(): boolean {
    const current = now()
    return (availableQuota(current) ?? 0) > INTERACTIVE_QUOTA_RESERVE && current >= blockedUntil
  }

  function readQuota(response: Response) {
    const current = now()
    const reset = Number.parseInt(response.headers.get('X-RateLimit-Reset') ?? '', 10) * 1000
    const untilReset = reset - wallClock()
    if (untilReset <= 0 || (resetAt !== null && reset < resetAt)) return
    const previous = availableQuota(current)
    const newWindow = resetAt !== null && reset > resetAt
    if (Number.isFinite(reset) && reset !== resetAt) {
      resetAt = reset
      windowEnd = current + untilReset
    }
    const reported = Number.parseInt(response.headers.get('X-RateLimit-Remaining') ?? '', 10)
    if (Number.isFinite(reported)) {
      // Interactive searches can finish after a later request has already spent some of this window's quota.
      if (previous === null && resetAt === null) windowEnd = current + QUOTA_WINDOW_MS
      remaining = previous === null || newWindow ? reported : Math.min(previous, reported)
    }
  }

  function chargeQuota(cost: number) {
    const start = now()
    recentStarts = recentStarts.filter(time => start - time < QUOTA_WINDOW_MS)
    const quota = availableQuota(start)
    const budget = quota === null ? QUOTA_PER_MINUTE - recentStarts.length : quota - INTERACTIVE_QUOTA_RESERVE
    if (cost > 1 && cost > budget) throw new RetrySeparately()
    for (let i = 0; i < cost; i++) recentStarts.push(start)
    nextPacedStart = Math.max(nextPacedStart, start + cost * BATCH_PACING_MS)
    if (remaining !== null) remaining -= cost
  }

  function heldUntil(current: number): number {
    const quota = availableQuota(current)
    const exhausted = quota !== null && quota <= 0 ? windowEnd : 0
    return Math.max(blockedUntil, exhausted)
  }

  function delayBeforeStart(lane: RequestLane): number {
    const current = now()
    const blocked = heldUntil(current) - current
    const immediate = lane === 'interactive' && hasHeadroom()
    const paced = immediate ? 0 : nextPacedStart - current
    return Math.max(blocked, paced)
  }

  function backOff(response: Response, attempt: number): number {
    const current = now()
    const retryAfter = Number(response.headers.get('Retry-After') || 0)
    const untilReset = resetAt === null ? 0 : windowEnd - current
    let backoff = Math.min(3000 * 2 ** attempt, 60_000)
    if (retryAfter > 0) backoff = (retryAfter + 1) * 1000
    else if (untilReset > 0) backoff = untilReset
    blockedUntil = Math.max(blockedUntil, current + backoff)
    // The reset time is on AniList's clock, which can be far ahead of this machine's.
    if (retryAfter > 0) windowEnd = Math.min(windowEnd, current + backoff)
    return backoff
  }

  async function perform(pending: PendingRequest, queued: boolean): Promise<JsonObject[] | typeof REJOIN_QUEUE> {
    const { payload, lane, pages } = pending
    const cost = pages?.length ?? 1
    const label = pages ? 'batch ' : 'search '
    let lastError = 'unknown error'
    for (; pending.attempt < 6; pending.attempt++) {
      const attempt = pending.attempt
      scanRequests.getStore()?.throwIfAborted()
      if (!queued && !hasHeadroom()) return REJOIN_QUEUE
      if (cost > 1 && attempt > 0) throw new RetrySeparately()
      for (let wait = delayBeforeStart(lane); wait > 0;) {
        const wake = now() + wait
        await pause(wait)
        wait = heldUntil(now()) > wake ? delayBeforeStart(lane) : 0
      }
      scanRequests.getStore()?.throwIfAborted()
      chargeQuota(cost)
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
        const backoff = backOff(response, attempt)
        log('WARNING', `AniList ${label}rate limit (HTTP 429), backing off ${Math.round(backoff / 1000)}s`)
        continue
      }
      if (response.status === 404 && !pages) {
        log('WARNING', `AniList ${label}returned HTTP 404 (not found / non-anime ID), skipping`)
        return NOT_FOUND
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 160)
        scanRequests.getStore()?.throwIfAborted()
        lastError = `HTTP ${response.status}${detail ? `: ${detail}` : ''}`
        log('WARNING', `AniList ${label}request failed (${lastError}), retrying`)
        await pause(3000)
        continue
      }
      let errors: JsonObject[]
      try {
        const body = (await response.json()) as JsonObject
        errors = Array.isArray(body?.errors) ? body.errors : []
        if (!errors.length) return pages ? readMetadata(body?.data, pages) : (body?.data?.Page?.media ?? [])
      } catch (error) {
        scanRequests.getStore()?.throwIfAborted()
        lastError = errorMessage(error)
        log('WARNING', `AniList ${label}response was invalid, retrying: ${lastError}`)
        await pause(3000)
        continue
      }
      if (!pages && errors.every(error => error?.status === 404 || error?.message === 'Not Found.')) {
        log('WARNING', `AniList ${label}returned GraphQL 404 Not Found, skipping`)
        return NOT_FOUND
      }
      lastError = errors.map(error => error?.message || 'GraphQL error').join('; ')
      log('WARNING', `AniList ${label}GraphQL error, retrying: ${lastError}`)
      await pause(3000)
    }
    throw new Error(`AniList ${label}request failed after 6 attempts: ${lastError}`)
  }

  async function request(payload: JsonObject, lane: RequestLane, pages?: number[][]): Promise<JsonObject[]> {
    const pending: PendingRequest = { payload, lane, pages, attempt: 0 }
    if (lane === 'interactive' && hasHeadroom()) {
      const answer = await perform(pending, false)
      if (answer !== REJOIN_QUEUE) return answer
    }
    return inTurn(pending)
  }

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

  async function loadPages(pages: number[][]): Promise<MetadataResponse> {
    const records = await request(metadataQuery(pages), 'paced', pages)
    return { ids: pages.flat(), records, fetchedAt: wallClock() }
  }

  return {
    search: (title, query, lane) => request({ query, variables: { t: title } }, lane),
    async batch(ids) {
      const pages: number[][] = []
      for (let at = 0; at < ids.length; at += METADATA_BATCH_SIZE) pages.push(ids.slice(at, at + METADATA_BATCH_SIZE))
      try {
        return [await loadPages(pages)]
      } catch (error) {
        if (!(error instanceof RetrySeparately)) throw error
        const responses: MetadataResponse[] = []
        for (const page of pages) responses.push(await loadPages([page]))
        return responses
      }
    },
  }
}

function createOfflineSource(mediaMap: Readonly<Record<string, JsonObject>>, now: () => number): SourceAdapter {
  return {
    search: async () => [],
    async batch(ids) {
      const records = ids.flatMap(id => {
        const entry = mediaMap[String(id)]
        if (entry && entry.id !== id) throw new Error('AniList returned invalid batch metadata')
        return entry ? [entry] : []
      })
      return [{ ids, records, fetchedAt: now() }]
    },
  }
}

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

const MOVIE_MARK_RE = /\s*(?:\(Movie\)|\bMovie)\s*$/i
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

function candidateTitleKey(title?: string | null): string {
  return titleKey(
    String(title || '')
      .replace(/×/g, 'x')
      .replace(/\s*\(TV\)\s*$/i, ''),
  )
}

function candidateTitleKeys(title: unknown, kind: TitleKind): string[] {
  const text = String(title || '')
  const spellings = kind === 'movie' ? [text, text.replace(MOVIE_MARK_RE, '')] : [text]
  return spellings.map(candidateTitleKey).filter(Boolean)
}

function moviePreference(media: JsonObject): number {
  if (media.format === 'MOVIE') return 2
  return media.episodes === 1 ? 1 : 0
}

const mayBeMovie = (media: JsonObject): boolean => !SEASON_FORMATS.has(media.format) || media.episodes === 1

/** Symbols stay, as they can be all that tells two titles apart ("The Quintessential Quintuplets∽"). */
function writtenKey(title: unknown): string {
  return String(title || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/×/g, 'x')
    .replace(/[^\p{L}\p{N}\p{S}]+|~/gu, '')
}

function collapseRomanization(key: string): string {
  return key.replace(/uu/g, 'u').replace(/ou/g, 'o')
}

/** 0 where none of AniList's titles for the entry is the title searched for. */
export function titleFit(media: JsonObject, title: string, kind: TitleKind, otherTitles: string[] = []): number {
  const titles = media.title || {}
  const names = ['english', 'romaji', 'native'].map(language => titles[language])
  if (kind === 'movie') {
    const written = new Set(
      names.flatMap(name => [name, String(name || '').replace(MOVIE_MARK_RE, '')]).map(writtenKey),
    )
    written.delete('')
    if (written.has(writtenKey(title)) || written.has(writtenKey(stripTitleYear(title)))) return 5
    if (mayBeMovie(media) && otherTitles.some(other => written.has(writtenKey(other)))) return 4
  }
  const wanted = titleKey(title)
  const wantedStripped = titleKey(stripTitleYear(title))
  const wantedCollapsed = collapseRomanization(wantedStripped || wanted)
  return Math.max(
    0,
    ...names
      .flatMap(name => candidateTitleKeys(name, kind))
      .map(candidateKey => {
        if (candidateKey === wanted || candidateKey === wantedStripped) return 3
        return collapseRomanization(candidateKey) === wantedCollapsed ? 2 : 0
      }),
  )
}

export function pickAniListSearchResult(
  candidates: JsonObject[],
  title: string,
  kind: TitleKind = 'series',
  { year, otherTitles }: MovieIdentity = {},
): JsonObject | null {
  const wantedYear = extractTitleYear(title) ?? year
  const isMovie = kind === 'movie'
  const score = (media: JsonObject): number[] => {
    const yearsApart = wantedYear && media.seasonYear ? Math.abs(media.seasonYear - wantedYear) : null
    const fit = titleFit(media, title, kind, otherTitles)
    const ofItsTime = isMovie && wantedYear && fit > 0 && mayBeMovie(media) && (yearsApart ?? 0) <= 1
    return [
      ofItsTime ? 1 : 0,
      fit,
      isMovie ? moviePreference(media) : 0,
      yearsApart === 0 ? 1 : 0,
      isMovie && yearsApart === 1 ? 1 : 0,
      SEASON_FORMATS.has(media.format) ? 1 : 0,
      -(media.seasonYear || 9999),
      -(media.id || 0),
    ]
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
    ...(data.seasonYear ? { year: data.seasonYear } : {}),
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

const CHAIN_NODE_LIMIT = 50

interface SequelWalk {
  nodes: Map<number, JsonObject>
  seen: Set<number>
  next(): number[]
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
        const edges = data.relations?.edges
        if (!Array.isArray(edges)) continue
        for (const edge of edges) {
          const nextId = edge?.node?.id
          const nextType = edge?.node?.type
          if (
            edge?.relationType === 'SEQUEL' &&
            (!nextType || nextType === 'ANIME') &&
            Number.isSafeInteger(nextId) &&
            nextId > 0 &&
            !seen.has(nextId)
          ) {
            seen.add(nextId)
            queue.push(nextId)
          }
        }
      }
    },
  }
}

/** Earlier keys of a movie (`lookup:v3`, `movie-lookup:v1`) may hold the match of another title of the same name. */
function lookupKey({ title, kind, year }: TitleSearch): string {
  return kind === 'movie' ? `movie-lookup:v2:${year ?? ''}:${title}` : `lookup:v3:${title}`
}

function noMatchKey({ title, kind }: TitleSearch): string {
  return `no-match:v1:${kind}:${title}`
}

function chainIds(chain: readonly ChainEntry[]): number[] {
  return chain.flatMap(entry => entry.ids || [entry.id])
}

function chainCovers(cached: JsonObject, requiredSeason: number): boolean {
  return (
    Array.isArray(cached.chain) && requiredSeason <= Math.max(cached.checked_through_season || 0, cached.chain.length)
  )
}

function cachedSequelIds(baseId: number, cache: JsonObject): number[] {
  const walk = sequelWalk(baseId)
  const known: number[] = []
  for (let ids = walk.next(); ids.length; ids = walk.next()) {
    const records = new Map<number, JsonObject>()
    for (const id of ids) {
      const cached = cache[`media:v1:${id}`]
      if (!cached) continue
      known.push(id)
      if (cached.media?.id === id) records.set(id, cached.media)
    }
    walk.visit(ids, records)
  }
  return known
}

function freshCache(entry: unknown, now: number, cutoff = now, lifetime = ANILIST_CACHE_TTL): boolean {
  if (!isRecord(entry)) return false
  return typeof entry.fetched_at === 'number' && entry.fetched_at <= now && cutoff - entry.fetched_at < lifetime
}

function metadataFetchedAt(ids: number[], cache: JsonObject, now: number): number {
  return Math.min(now, ...ids.map(id => Number(cache[`media:v1:${id}`]?.fetched_at ?? now)))
}

function needsLookupRecheck(entry: JsonObject, cache: JsonObject): boolean {
  if (entry.format !== undefined) return false
  const format = cache[`media:v1:${entry.id}`]?.media?.format
  return typeof format === 'string' && !SEASON_FORMATS.has(format)
}

interface TitleLookup {
  search: TitleSearch
  seasons: number[]
  tvdbIds: number[]
  firstSeasonYear?: number
}

/** The list numbers some series' web short as season 1 and the series Sonarr has there as season 2. */
export function firstSeasonMedia(
  ids: readonly number[],
  mediaOf: (id: number) => JsonObject | null | undefined,
  year?: number,
): JsonObject | null | undefined {
  const unknown = 1
  const yearsApart = (media?: JsonObject | null) =>
    year && media?.seasonYear ? Math.abs(media.seasonYear - year) : unknown
  return ids.map(mediaOf).reduce((nearest, media) => (yearsApart(media) < yearsApart(nearest) ? media : nearest))
}

function lookupEntry(media: JsonObject): JsonObject {
  return {
    id: media.id,
    cover: media.coverImage?.large,
    banner: media.bannerImage,
    format: media.format ?? null,
  }
}

function warmTargets(requests: readonly AniListTitleRequest[]) {
  const ids: number[] = []
  const overrideIds: number[] = []
  const overrideSeasons = new Map<number, number[]>()
  const lookups = new Map<string, TitleLookup>()
  for (const request of requests) {
    const { tvdbId, firstSeasonYear, mappingId, manualSeasons, requiredSeasons = [] } = request
    for (const seasonIds of manualSeasons?.values() ?? []) ids.push(...seasonIds)
    if (!requiredSeasons.length) continue
    if (mappingId) {
      overrideIds.push(mappingId)
      overrideSeasons.set(mappingId, [...(overrideSeasons.get(mappingId) ?? []), ...requiredSeasons])
    } else {
      const key = lookupKey(request)
      const { seasons = [], tvdbIds = [], firstSeasonYear: known } = lookups.get(key) ?? {}
      lookups.set(key, {
        search: request,
        seasons: [...seasons, ...requiredSeasons],
        tvdbIds: tvdbId ? [...tvdbIds, tvdbId] : tvdbIds,
        firstSeasonYear: firstSeasonYear ?? known,
      })
    }
  }
  return { ids, overrideIds, overrideSeasons, lookups }
}

/**
 * The entry a title's card stands for. The title's own match is wrong when its only season has another, or when all of
 * them do from Season 1 on. Later seasons with other matches alone say nothing about it.
 */
export function titleGroupId(
  { mappingId, requiredSeasons = [] }: AniListTitleRequest,
  chain: readonly ChainEntry[],
  matches: ReadonlyMap<number, SeasonMatch>,
  lookupId?: number,
): number | null {
  const manualId = [...matches.values()].find(match => match.entry)?.entry?.id
  const replaced = !requiredSeasons.length && (matches.size === 1 || matches.has(1))
  const ownId = replaced ? (manualId ?? lookupId) : (lookupId ?? manualId)
  return chain[0]?.id ?? mappingId ?? ownId ?? null
}

export function createAniList(options: AniListOptions = {}): AniList {
  const now = options.now ?? Date.now
  const cacheFile = options.cacheFile !== undefined ? options.cacheFile : null
  const store = cacheFile ? createFileStore(cacheFile) : createMemoryStore()
  const source = options.offlineMedia
    ? createOfflineSource(options.offlineMedia, now)
    : createGraphQLSource({ fetch: options.fetch, now, sleep: options.sleep })
  const searches = new Map<string, { results: AniListSearchResult[]; at: number }>()
  const warmedLookups = new Map<string, JsonObject | null>()
  const warmedRefreshes = new Set<number>()
  const warmedAt = new WeakMap<AniListTitleRequest, number>()

  async function loadMedia(
    ids: number[],
    refreshIds: number[] = [],
    cutoff?: number,
  ): Promise<Map<number, JsonObject>> {
    const cache = store.data()
    const refresh = new Set(refreshIds)
    const unique = [...new Set(ids)].filter(id => Number.isSafeInteger(id) && id > 0)
    const currentNow = now()
    const missing = unique.filter(id => {
      const cached = cache[`media:v1:${id}`]
      return (
        refresh.has(id) ||
        !freshCache(cached, currentNow, cutoff) ||
        !(cached.media === null || cached.media?.id === id)
      )
    })
    const batchSize = METADATA_BATCH_SIZE * MAX_METADATA_PAGES
    for (let offset = 0; offset < missing.length; offset += batchSize) {
      scanRequests.getStore()?.throwIfAborted()
      const batchIds = missing.slice(offset, offset + batchSize)
      const responses = await source.batch(batchIds)
      scanRequests.getStore()?.throwIfAborted()
      for (const { ids, records, fetchedAt } of responses) {
        const byId = new Map(records.map(record => [record.id as number, record]))
        for (const id of ids) cache[`media:v1:${id}`] = { media: byId.get(id) ?? null, fetched_at: fetchedAt }
      }
      store.markDirty()
    }
    return new Map(
      unique.flatMap(id => {
        const media = cache[`media:v1:${id}`]?.media
        return media ? [[id, media] as [number, JsonObject]] : []
      }),
    )
  }

  const entryRemoved = (id: unknown): boolean => store.data()[`media:v1:${String(id)}`]?.media === null

  function settledLookup(key: string): JsonObject | undefined {
    const cache = store.data()
    const cached = cache[key]
    return cached && !needsLookupRecheck(cached, cache) ? cached : undefined
  }

  function knownUnmatched(search: TitleSearch): boolean {
    const cache = store.data()
    if (cache[lookupKey(search)]) return false
    const current = now()
    return freshCache(cache[noMatchKey(search)], current, current, NO_MATCH_TTL_MS)
  }

  async function idMatches(lookups: ReadonlyMap<string, TitleLookup>): Promise<Map<string, readonly number[]>> {
    const matches = new Map<string, readonly number[]>()
    if (!options.seriesIds || ![...lookups.values()].some(lookup => lookup.tvdbIds.length)) return matches
    const series = await options.seriesIds()
    for (const [key, { tvdbIds }] of lookups) {
      const [ids, ...others] = new Map(tvdbIds.map(tvdbId => [series.get(tvdbId)?.[0], series.get(tvdbId)])).values()
      if (ids && !others.length) matches.set(key, ids)
    }
    return matches
  }

  async function lookupTitle(search: TitleSearch): Promise<JsonObject | null> {
    const cacheKey = lookupKey(search)
    if (warmedLookups.has(cacheKey)) {
      const warmed = warmedLookups.get(cacheKey)!
      warmedLookups.delete(cacheKey)
      return warmed
    }
    const settled = settledLookup(cacheKey)
    if (settled) return settled
    if (knownUnmatched(search)) return null
    const cache = store.data()
    const cached = cache[cacheKey]
    let answered = true
    for (const candidate of searchCandidates(search.title)) {
      let results: JsonObject[]
      try {
        results = await source.search(candidate, LOOKUP_SEARCH_QUERY, 'paced')
      } catch (error) {
        if (cached && !scanRequests.getStore()?.aborted) return cached
        throw error
      }
      if (results === NOT_FOUND) answered = false
      // AniList's search can name an entry an earlier metadata answer left out, so only a new answer rules it out.
      const removed = results.map(result => Number(result.id)).filter(entryRemoved)
      if (removed.length) await loadMedia(removed, removed)
      const data = pickAniListSearchResult(
        results.filter(result => !entryRemoved(result.id)),
        search.title,
        search.kind,
        search,
      )
      if (data) {
        const entry = lookupEntry(data)
        cache[cacheKey] = entry
        store.markDirty()
        return entry
      }
    }
    if (cached) return cached
    if (answered) {
      cache[noMatchKey(search)] = { fetched_at: now() }
      store.markDirty()
    }
    return null
  }

  async function resolveSeason(ids: number[], cutoff?: number): Promise<ChainEntry | null> {
    const cache = store.data()
    const currentNow = now()
    const key = `season:v2:${ids.join(',')}`
    if (freshCache(cache[key], currentNow, cutoff)) return cache[key].entry as ChainEntry
    const records = await loadMedia(ids, [], cutoff)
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

  async function resolveChain(title: string, chainOptions: ChainOptions = {}, cutoff?: number): Promise<ChainEntry[]> {
    const cache = store.data()
    const base = chainOptions.overrideId
      ? { id: chainOptions.overrideId }
      : await lookupTitle({ ...chainOptions, title, kind: chainOptions.kind ?? 'series' })
    if (!base) return []
    const chainKey = `chain:v10:${base.id}`
    const currentNow = now()
    const cached = cache[chainKey]
    const requiredSeason = Math.max(0, ...(chainOptions.requiredSeasons || []))
    // A newly observed Sonarr season triggers one refresh even for a recent chain.
    // Remember that check so disconnected sequels do not force requests on every scan.
    const fresh = freshCache(cached, currentNow, cutoff)
    if (fresh && chainCovers(cached, requiredSeason)) return cached.chain as ChainEntry[]
    const knownIds = Array.isArray(cached?.chain) ? chainIds(cached.chain) : []
    const refreshIds = fresh ? [...new Set([base.id, ...knownIds])].filter(id => !warmedRefreshes.delete(id)) : []
    await loadMedia([base.id, ...knownIds], refreshIds, cutoff)
    const walk = sequelWalk(base.id)
    for (let ids = walk.next(); ids.length; ids = walk.next()) walk.visit(ids, await loadMedia(ids, [], cutoff))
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
    async warm(requests, onLookup, waitForSources) {
      const { ids, overrideIds, overrideSeasons, lookups } = warmTargets(requests)
      warmedLookups.clear()
      warmedRefreshes.clear()
      const cache = store.data()
      const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0
      const collected = [...ids]
      const started = now()
      const addChainIds = (id: unknown) => {
        if (!validId(id)) return
        collected.push(id)
        const cached = cache[`chain:v10:${id}`]
        if (Array.isArray(cached?.chain)) {
          collected.push(...chainIds(cached.chain))
          if (!freshCache(cached, started)) collected.push(...cachedSequelIds(id, cache))
        }
      }
      for (const id of overrideIds) addChainIds(id)
      for (const key of lookups.keys()) addChainIds(cache[key]?.id)
      const unsettled = () =>
        new Map([...lookups].filter(([key, { search }]) => !settledLookup(key) && !knownUnmatched(search)))
      const matchById = async (titles: ReadonlyMap<string, TitleLookup>) => {
        const matched = await idMatches(titles)
        for (const id of [...matched.values()].flat()) addChainIds(id)
        if (collected.length) await loadMedia(collected)
        for (const [key, ids] of matched) {
          const media = firstSeasonMedia(ids, id => cache[`media:v1:${id}`]?.media, titles.get(key)?.firstSeasonYear)
          if (!media || !SEASON_FORMATS.has(media.format)) continue
          cache[key] = lookupEntry(media)
          store.markDirty()
        }
      }
      await matchById(unsettled())
      const removedMatches = () => new Map([...lookups].filter(([key]) => cache[key] && entryRemoved(cache[key].id)))
      // A dropped match can end on another entry for good, so one incomplete answer must not drop it.
      const missing = [...removedMatches().keys()].map(key => Number(cache[key].id))
      if (missing.length) await loadMedia(missing, missing)
      const removed = removedMatches()
      if (removed.size) {
        for (const key of removed.keys()) delete cache[key]
        store.markDirty()
        await matchById(removed)
      }

      const roots = new Map<number, number>()
      const addRoot = (id: number, required: readonly number[] = []) =>
        roots.set(id, Math.max(roots.get(id) ?? 0, ...required))
      for (const id of overrideIds) if (validId(id)) addRoot(id, overrideSeasons.get(id))
      const searched = unsettled()
      let searches = 0
      for (const [key, { search, seasons }] of lookups) {
        if (searched.has(key)) onLookup?.(search.title, searches++, searched.size)
        const found = await lookupTitle(search)
        warmedLookups.set(key, found)
        if (validId(found?.id)) addRoot(found.id, seasons)
      }

      await waitForSources?.()
      const currentNow = now()
      const expired = collected.filter(id => !freshCache(cache[`media:v1:${id}`], currentNow))
      const refreshIds: number[] = []
      const walked = [...roots].filter(([id, requiredSeason]) => {
        const cached = cache[`chain:v10:${id}`]
        if (freshCache(cached, started) && !freshCache(cached, currentNow)) expired.push(...cachedSequelIds(id, cache))
        if (!freshCache(cached, currentNow) || !Array.isArray(cached.chain)) return true
        if (chainCovers(cached, requiredSeason)) return false
        refreshIds.push(id, ...chainIds(cached.chain))
        return true
      })
      if (expired.length || refreshIds.length) {
        await loadMedia([...expired, ...refreshIds], refreshIds, currentNow)
        for (const id of refreshIds) warmedRefreshes.add(id)
      }
      const walks = walked.map(([id]) => sequelWalk(id))
      for (;;) {
        const levels = walks.map(walk => walk.next())
        const wanted = levels.flat()
        if (!wanted.length) break
        const records = await loadMedia(wanted, [], currentNow)
        walks.forEach((walk, index) => walk.visit(levels[index], records))
      }
      for (const request of requests) warmedAt.set(request, currentNow)
    },

    async resolveTitle(request) {
      const { title, kind, year, otherTitles, mappingId, manualSeasons, requiredSeasons = [] } = request
      const cutoff = warmedAt.get(request)
      warmedAt.delete(request)
      const chain = requiredSeasons.length
        ? await resolveChain(title, { kind, year, otherTitles, overrideId: mappingId, requiredSeasons }, cutoff)
        : []
      const matches = new Map<number, SeasonMatch>()
      if (manualSeasons) {
        for (const [season, ids] of manualSeasons) {
          matches.set(season, { entry: await resolveSeason(ids, cutoff), ids })
        }
      }
      const lookup = store.data()[lookupKey(request)]
      const cachedLookupId = isRecord(lookup) && typeof lookup.id === 'number' ? lookup.id : undefined
      return { chain, matches, groupId: titleGroupId(request, chain, matches, cachedLookupId) }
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

export function anilistRuntime(): AniList {
  currentRuntime ??= createAniList({ cacheFile: CACHE_FILE, seriesIds: createSeriesIds({ file: ANIME_IDS_FILE }) })
  return currentRuntime
}

export function createAniListRuntime(options: AniListOptions = {}): AniList {
  currentRuntime?.discard()
  const cacheFile = options.cacheFile !== undefined ? options.cacheFile : options.offlineMedia ? null : CACHE_FILE
  currentRuntime = createAniList({ ...options, cacheFile })
  return currentRuntime
}
