// Every request goes to the configured Prowlarr origin with the API key in a header. Download links from search results
// are re-rooted on that origin and never passed to the browser.

import { createHash } from 'node:crypto'
import type { Config } from './types.js'
import type { UsenetFailureCode } from '../shared/usenet-contracts.js'
import type { ProwlarrCoverage } from '../shared/contracts.js'
import { isRecord } from '../shared/guards.js'
import { sendReadiness } from '../shared/send-routes.js'
import { elementText, listOf, newznabAttributeValues, safeByteSize, text, type NzbFile } from './newznab-xml.js'
import {
  decodeText,
  originRequest,
  readResponseCapped,
  safeText,
  statusFailure,
  transportFailure,
} from './indexer-http.js'
import type { RequestFailure } from './indexer-http.js'
import { errorDocumentFailure, readNzb, searchNewznab } from './usenet-provider-types.js'
import type { NewznabFailureScope, NewznabSource } from './usenet-provider-types.js'
import { usenetParts } from './usenet-runtime.js'
import { settleAll } from './concurrency.js'
import { untilCancelled } from './http.js'
import { connectionSha256 } from './fingerprint-memo.js'

export interface ProwlarrSettings {
  baseUrl: string
  apiKey: string
  signal?: AbortSignal
}

export interface ProwlarrIndexer {
  id: number
  name: string
  protocol: 'torrent' | 'usenet'
  privacy: string
  aliases: string[]
  tvSearchParams: string[]
  movieSearchParams: string[]
  disabledTill?: number
  queryLimitPerDay?: number
  grabLimitPerDay?: number
}

export interface ProwlarrRelease {
  guid: string
  indexer_id: number
  indexer: string
  title: string
  size: number | null
  protocol: 'torrent' | 'usenet'
  download_path: string
  links: string[]
  info_url?: string
}

export interface ProwlarrSearchResult extends ProwlarrRelease {
  files?: number
  grabs?: number
  posted_at?: number
  categories: number[]
}

export interface IndexerSearchParams {
  q: string
  minSize?: number
  maxSize?: number
}

/** Without the API key. `link` is Prowlarr's encrypted form of the indexer's own address, so it stays server-side. */
export interface ProwlarrDownloadRef {
  indexer_id: number
  link: string
  file: string
}

export type ProwlarrFailureScope = NewznabFailureScope

export class ProwlarrError extends Error {
  constructor(
    readonly code: UsenetFailureCode,
    message: string,
    readonly retryAfterMs?: number,
    readonly scope: ProwlarrFailureScope = 'prowlarr',
  ) {
    super(safeText(message))
  }
}

function prowlarrError(failure: RequestFailure & { scope?: ProwlarrFailureScope }): ProwlarrError {
  return new ProwlarrError(failure.code, failure.message, failure.retryAfterMs, failure.scope)
}

const API_TIMEOUT_MS = 20_000
const SEARCH_TIMEOUT_MS = 90_000
const INDEXER_SEARCH_TIMEOUT_MS = 45_000
const INDEXER_SEARCH_LIMIT = 100
const DOWNLOAD_TIMEOUT_MS = 60_000
const API_MAX_BYTES = 8 * 1024 * 1024
const INDEXER_TTL_MS = 5 * 60_000
const INDEXER_NAME_LIMIT = 60

export function prowlarrSettings(config: Config): ProwlarrSettings | null {
  return sendReadiness(config).prowlarr ? prowlarrConnection(config) : null
}

const prowlarrConnection = (config: Config): ProwlarrSettings => ({
  baseUrl: config.prowlarr_url,
  apiKey: config.prowlarr_key,
})

export function privateSearchSettings(config: Config): ProwlarrSettings | null {
  return sendReadiness(config).privateSearch ? prowlarrConnection(config) : null
}

export function prowlarrFingerprint(settings: ProwlarrSettings): string {
  return connectionSha256(`${settings.baseUrl}\u0000${settings.apiKey}`).slice(0, 24)
}

function failureFromStatus(response: Response): ProwlarrError {
  const detail = `Prowlarr returned HTTP ${response.status}`
  return prowlarrError(
    statusFailure(response, detail, {
      unauthorized: `${detail}. Check the Prowlarr API key.`,
      rate_limited: 'Prowlarr rate limited the request',
    }),
  )
}

function requestFailure(
  error: unknown,
  operation: string,
  scope: ProwlarrFailureScope = 'prowlarr',
  peer: 'Prowlarr' | 'Indexer' = 'Prowlarr',
): ProwlarrError {
  if (error instanceof ProwlarrError) return error
  const failure = transportFailure(error, {
    tooLarge: `${peer} ${operation} was too large`,
    timedOut: `${peer} ${operation} timed out`,
    cancelled: `${peer} ${operation} was cancelled`,
    unreachable: `Could not reach ${peer === 'Prowlarr' ? 'Prowlarr' : 'the indexer'} for the ${operation}`,
  })
  return prowlarrError({ ...failure, scope: failure.code === 'invalid_config' ? 'prowlarr' : scope })
}

async function request(
  settings: ProwlarrSettings,
  path: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  redirect: 'error' | 'manual' = 'error',
): Promise<Response> {
  return await originRequest(
    {
      baseUrl: settings.baseUrl,
      path,
      accept: 'application/json',
      headers: { 'X-Api-Key': settings.apiKey },
      timeoutMs,
      signal: settings.signal,
      redirect,
    },
    fetchImpl,
  )
}

async function getJson(
  settings: ProwlarrSettings,
  path: string,
  timeoutMs: number,
  operation: string,
  fetchImpl: typeof fetch,
) {
  try {
    const response = await request(settings, path, timeoutMs, fetchImpl)
    if (!response.ok) {
      await response.body?.cancel()
      throw failureFromStatus(response)
    }
    const body = decodeText(await readResponseCapped(response, API_MAX_BYTES))
    try {
      return JSON.parse(body) as unknown
    } catch {
      throw new ProwlarrError('invalid_response', `Prowlarr ${operation} was not JSON. Check the Prowlarr URL.`)
    }
  } catch (error) {
    throw requestFailure(error, operation)
  }
}

const alias = (value: unknown): string =>
  typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9]+/g, '') : ''

function capabilityParams(value: unknown): string[] {
  const names = listOf(value)
    .filter((name): name is string => typeof name === 'string')
    .map(name => name.trim().toLowerCase())
  return [...new Set(names.filter(Boolean))]
}

/**
 * `unit` is Prowlarr's `IndexerLimitsUnit` (Day = 0, Hour = 1), read from its source and not confirmed against a
 * running instance.
 */
function limitPerDay(limit: unknown, unit: unknown): number | undefined {
  const count = Math.floor(
    typeof limit === 'number' ? limit : typeof limit === 'string' && limit.trim() ? Number(limit) : Number.NaN,
  )
  if (!Number.isSafeInteger(count) || count <= 0) return undefined
  const hourly = unit === 1 || (typeof unit === 'string' && /^(?:1|hour)$/i.test(unit.trim()))
  return hourly ? count * 24 : count
}

function parseIndexer(value: unknown): ProwlarrIndexer | null {
  if (!isRecord(value) || value.enable === false) return null
  const id = Number(value.id)
  const protocol = value.protocol
  if (!Number.isSafeInteger(id) || id <= 0 || (protocol !== 'torrent' && protocol !== 'usenet')) return null
  const name = typeof value.name === 'string' ? value.name : `Indexer ${id}`
  const capabilities = isRecord(value.capabilities) ? value.capabilities : {}
  const status = isRecord(value.status) ? value.status : {}
  const disabledTill = typeof status.disabledTill === 'string' ? Date.parse(status.disabledTill) : Number.NaN
  const fields = new Map<string, unknown>()
  for (const field of listOf(value.fields))
    if (isRecord(field) && typeof field.name === 'string') fields.set(field.name, field.value)
  const unit = fields.get('baseSettings.limitsUnit')
  const queryLimit = limitPerDay(fields.get('baseSettings.queryLimit'), unit)
  const grabLimit = limitPerDay(fields.get('baseSettings.grabLimit'), unit)
  return {
    id,
    name,
    protocol,
    privacy: typeof value.privacy === 'string' ? value.privacy : 'public',
    aliases: [
      ...new Set(
        [value.name, value.definitionName, value.implementationName, value.implementation].map(alias).filter(Boolean),
      ),
    ],
    tvSearchParams: capabilityParams(capabilities.tvSearchParams),
    movieSearchParams: capabilityParams(capabilities.movieSearchParams),
    ...(Number.isFinite(disabledTill) ? { disabledTill } : {}),
    ...(queryLimit ? { queryLimitPerDay: queryLimit } : {}),
    ...(grabLimit ? { grabLimitPerDay: grabLimit } : {}),
  }
}

interface IndexerListRead {
  list: Promise<ProwlarrIndexer[]>
  waiting: number
  stop: AbortController
}

export class ProwlarrIndexerList {
  private readonly lists = new Map<string, { at: number; indexers: ProwlarrIndexer[] }>()
  private readonly refreshes = new Set<string>()
  private readonly reading = new Map<string, IndexerListRead>()
  private epoch = 0
  private readonly now: () => number
  private readonly fetch: typeof fetch

  constructor(options: { now: () => number; fetch: typeof fetch }) {
    this.now = options.now
    this.fetch = options.fetch
  }

  async read(
    settings: ProwlarrSettings,
    fresh = false,
    fetchImpl: typeof fetch = this.fetch,
  ): Promise<ProwlarrIndexer[]> {
    const key = prowlarrFingerprint(settings)
    const cached = this.lists.get(key)
    if (!fresh && cached && this.isRecent(cached.at)) return cached.indexers
    if (fetchImpl !== this.fetch) return await this.request(settings, key, fetchImpl)
    const { signal } = settings
    signal?.throwIfAborted()
    const read = this.reading.get(key) ?? this.startReading(settings, key)
    read.waiting++
    try {
      return await (signal ? untilCancelled(read.list, signal) : read.list)
    } finally {
      if (--read.waiting === 0) {
        this.stopReading(key, read)
        read.stop.abort()
      }
    }
  }

  private startReading(settings: ProwlarrSettings, key: string): IndexerListRead {
    const stop = new AbortController()
    const list = this.request({ ...settings, signal: stop.signal }, key, this.fetch).finally(() =>
      this.stopReading(key, read),
    )
    const read: IndexerListRead = { list, waiting: 0, stop }
    this.reading.set(key, read)
    return read
  }

  private stopReading(key: string, read: IndexerListRead): void {
    if (this.reading.get(key) === read) this.reading.delete(key)
  }

  private async request(settings: ProwlarrSettings, key: string, fetchImpl: typeof fetch): Promise<ProwlarrIndexer[]> {
    const epoch = this.epoch
    const body = await getJson(settings, '/api/v1/indexer', API_TIMEOUT_MS, 'indexer list', fetchImpl)
    if (!Array.isArray(body)) throw new ProwlarrError('invalid_response', 'Prowlarr indexer list was not a list')
    const indexers = body.map(parseIndexer).filter((indexer): indexer is ProwlarrIndexer => indexer !== null)
    if (epoch === this.epoch) this.lists.set(key, { at: this.now(), indexers })
    return indexers
  }

  known(settings: ProwlarrSettings): ProwlarrIndexer[] | undefined {
    const key = prowlarrFingerprint(settings)
    const cached = this.lists.get(key)
    if (!(cached && this.isRecent(cached.at)) && !this.refreshes.has(key)) {
      this.refreshes.add(key)
      void this.read(settings, true)
        .catch(() => undefined)
        .finally(() => this.refreshes.delete(key))
    }
    return cached?.indexers
  }

  /** A list read later than now was read before the system clock was set back. */
  private isRecent(at: number): boolean {
    const age = this.now() - at
    return age >= 0 && age < INDEXER_TTL_MS
  }

  forget(): void {
    this.epoch++
    this.lists.clear()
    this.reading.clear()
    this.refreshes.clear()
  }
}

export async function prowlarrIndexers(
  settings: ProwlarrSettings,
  fetchImpl?: typeof fetch,
  fresh = false,
): Promise<ProwlarrIndexer[]> {
  return await usenetParts().indexers.read(settings, fresh, fetchImpl)
}

export function knownProwlarrIndexers(settings: ProwlarrSettings): ProwlarrIndexer[] | undefined {
  return usenetParts().indexers.known(settings)
}

const TRACKER_ALIASES: Record<string, string[]> = {
  ab: ['animebytes'],
  animebytes: ['animebytes'],
  beyondhd: ['beyondhd', 'bhd'],
  bhd: ['beyondhd', 'bhd'],
  passthepopcorn: ['passthepopcorn', 'ptp'],
  broadcastthenet: ['broadcastthenet', 'btn'],
  hdbits: ['hdbits'],
  blutopia: ['blutopia'],
  aither: ['aither'],
}

export function trackerIndexers(indexers: ProwlarrIndexer[], tracker: string): ProwlarrIndexer[] {
  const wanted = TRACKER_ALIASES[alias(tracker)] ?? [alias(tracker)]
  if (!wanted[0]) return []
  return indexers.filter(
    indexer =>
      indexer.protocol === 'torrent' &&
      indexer.privacy !== 'public' &&
      indexer.aliases.some(name => wanted.some(target => name === target || name.startsWith(target))),
  )
}

export async function prowlarrCoverage(
  settings: ProwlarrSettings,
  trackers: string[],
  fetchImpl?: typeof fetch,
): Promise<ProwlarrCoverage> {
  const indexers = await prowlarrIndexers(settings, fetchImpl)
  return {
    trackers: [...new Set(trackers)].filter(tracker => trackerIndexers(indexers, tracker).length > 0),
    usenet: indexers.some(indexer => indexer.protocol === 'usenet'),
  }
}

function downloadPath(settings: ProwlarrSettings, value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null
  let link: URL
  let base: URL
  try {
    base = new URL(`${settings.baseUrl.replace(/\/+$/, '')}/`)
    link = new URL(value, base)
  } catch {
    return null
  }
  const prefix = base.pathname.replace(/\/+$/, '')
  if (prefix && !link.pathname.startsWith(`${prefix}/`)) return null
  return `${link.pathname.slice(prefix.length)}${link.search}`
}

const CREDENTIAL_PARAMS = /^(?:api_?key|apikey|key|passkey|token|auth|r|i)$/i

/** Download links and any address with a credential-like parameter or the Prowlarr key are left out. */
function infoUrl(settings: ProwlarrSettings, ...candidates: unknown[]): string | undefined {
  let prowlarr = ''
  try {
    prowlarr = new URL(settings.baseUrl).origin
  } catch {
    /* an invalid base URL never produces results */
  }
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue
    let url: URL
    try {
      url = new URL(candidate)
    } catch {
      continue
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue
    if (url.origin === prowlarr || /\/(?:download|getnzb|api)\b/i.test(url.pathname)) continue
    if (url.username || url.password || candidate.includes(settings.apiKey)) continue
    if ([...url.searchParams.keys()].some(name => CREDENTIAL_PARAMS.test(name))) continue
    return url.href
  }
  return undefined
}

function parseRelease(settings: ProwlarrSettings, value: unknown): ProwlarrRelease | null {
  if (!isRecord(value)) return null
  const protocol = value.protocol
  const indexerId = Number(value.indexerId)
  const path = downloadPath(settings, value.downloadUrl)
  if ((protocol !== 'torrent' && protocol !== 'usenet') || !Number.isSafeInteger(indexerId) || !path) return null
  const size = Number(value.size)
  return {
    guid: typeof value.guid === 'string' ? value.guid : path,
    indexer_id: indexerId,
    indexer: typeof value.indexer === 'string' ? value.indexer : '',
    title: typeof value.title === 'string' ? value.title : '',
    size: Number.isSafeInteger(size) && size > 0 ? size : null,
    protocol,
    download_path: path,
    links: [value.guid, value.infoUrl, value.commentUrl, value.downloadUrl].filter(
      (link): link is string => typeof link === 'string' && Boolean(link),
    ),
    ...(infoUrl(settings, value.infoUrl, value.commentUrl, value.guid)
      ? { info_url: infoUrl(settings, value.infoUrl, value.commentUrl, value.guid) }
      : {}),
  }
}

export async function searchProwlarr(
  settings: ProwlarrSettings,
  query: string,
  indexerIds: number[],
  fetchImpl: typeof fetch,
  categories: number[] = [],
): Promise<ProwlarrRelease[]> {
  if (!indexerIds.length) return []
  const params = new URLSearchParams({ query, type: 'search', limit: '100', offset: '0' })
  for (const id of indexerIds) params.append('indexerIds', String(id))
  for (const category of categories) params.append('categories', String(category))
  const body = await getJson(settings, `/api/v1/search?${params}`, SEARCH_TIMEOUT_MS, 'search', fetchImpl)
  if (!Array.isArray(body)) throw new ProwlarrError('invalid_response', 'Prowlarr search did not return a list')
  return body.map(item => parseRelease(settings, item)).filter((item): item is ProwlarrRelease => item !== null)
}

const DOWNLOAD_SOURCE: NewznabSource = { indexer: 'The indexer', viaProwlarr: true }

function indexerLabel(indexer: { id: number; name: string }): string {
  return safeText(indexer.name, INDEXER_NAME_LIMIT) || `Indexer ${indexer.id}`
}

function byteBound(value: number | undefined, round: (value: number) => number): number | undefined {
  const bytes = value === undefined ? Number.NaN : round(value)
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined
}

function knownSize(value: unknown): number | undefined {
  return safeByteSize(value) || undefined
}

function linkDigest(path: string): string {
  const at = path.indexOf('?')
  const query = new URLSearchParams(at < 0 ? '' : path.slice(at + 1))
  query.delete('apikey')
  return createHash('sha1')
    .update(`${at < 0 ? path : path.slice(0, at)}?${query}`)
    .digest('hex')
}

function parseSearchItem(
  settings: ProwlarrSettings,
  indexer: { id: number; name: string },
  value: unknown,
): ProwlarrSearchResult | null {
  if (!isRecord(value)) return null
  const enclosure = isRecord(value.enclosure) ? value.enclosure : {}
  const enclosureUrl = text(enclosure['@_url'])
  const link = elementText(value.link)
  const path = downloadPath(settings, enclosureUrl) ?? downloadPath(settings, link)
  if (!path?.startsWith('/')) return null
  const attributes = newznabAttributeValues(value)
  const attribute = (name: string) => attributes.get(name)?.[0]
  const guid = elementText(value.guid)
  const comments = elementText(value.comments)
  const info = infoUrl(settings, comments, guid)
  const files = safeByteSize(attribute('files'))
  const grabs = safeByteSize(attribute('grabs'))
  const posted = Date.parse(elementText(value.pubDate) ?? '')
  const categories = [...(attributes.get('category') ?? []), ...listOf(value.category).map(elementText)]
    .map(Number)
    .filter(category => Number.isSafeInteger(category) && category > 0)
  return {
    guid: guid ?? linkDigest(path),
    indexer_id: indexer.id,
    indexer: indexer.name,
    title: elementText(value.title) ?? '',
    size:
      knownSize(attribute('size')) ?? knownSize(elementText(value.size)) ?? knownSize(enclosure['@_length']) ?? null,
    protocol: 'usenet',
    download_path: path,
    links: [...new Set([guid, comments, link, enclosureUrl].filter((entry): entry is string => Boolean(entry)))],
    ...(info ? { info_url: info } : {}),
    ...(files !== undefined ? { files } : {}),
    ...(grabs !== undefined ? { grabs } : {}),
    ...(Number.isFinite(posted) ? { posted_at: posted } : {}),
    categories: [...new Set(categories)],
  }
}

/**
 * `/api/v1/search` answers with an empty list when an indexer fails or is at its limit; this endpoint says so. No
 * category is ever sent, because Prowlarr drops every result outside the requested ones.
 */
export async function searchIndexer(
  settings: ProwlarrSettings,
  indexer: { id: number; name: string },
  params: IndexerSearchParams,
  fetchImpl: typeof fetch,
): Promise<ProwlarrSearchResult[]> {
  const name = indexerLabel(indexer)
  // The ID becomes a path segment, so it is never anything but a number.
  if (!Number.isSafeInteger(indexer.id) || indexer.id <= 0)
    throw new ProwlarrError('invalid_config', 'The Prowlarr indexer has no usable ID', undefined, 'indexer')
  const query = new URLSearchParams({ t: 'search', q: params.q, limit: String(INDEXER_SEARCH_LIMIT), extended: '1' })
  const minSize = byteBound(params.minSize, Math.floor)
  const maxSize = byteBound(params.maxSize, Math.ceil)
  if (minSize) query.set('minsize', String(minSize))
  if (maxSize) query.set('maxsize', String(maxSize))
  const answer = await searchNewznab(
    {
      indexer: name,
      viaProwlarr: true,
      baseUrl: settings.baseUrl,
      path: `/${indexer.id}/api?${query}`,
      headers: { 'X-Api-Key': settings.apiKey },
      timeoutMs: INDEXER_SEARCH_TIMEOUT_MS,
      maxBytes: API_MAX_BYTES,
      signal: settings.signal,
    },
    fetchImpl,
  )
  if (answer.kind === 'failed') throw prowlarrError(answer.failure)
  return answer.items
    .map(item => parseSearchItem(settings, indexer, item))
    .filter((item): item is ProwlarrSearchResult => item !== null)
}

const DOWNLOAD_LINK = /^\/(\d+)\/download\?(.*)$/s

export function downloadRef(
  release: Pick<ProwlarrRelease, 'download_path' | 'indexer_id'>,
): ProwlarrDownloadRef | null {
  const match = DOWNLOAD_LINK.exec(release.download_path)
  if (!match || Number(match[1]) !== release.indexer_id) return null
  const query = new URLSearchParams(match[2])
  const link = query.get('link')
  if (!link) return null
  return { indexer_id: release.indexer_id, link, file: query.get('file') ?? '' }
}

export function downloadPathFromRef(settings: ProwlarrSettings, ref: ProwlarrDownloadRef): string {
  if (!Number.isSafeInteger(ref.indexer_id) || ref.indexer_id <= 0)
    throw new ProwlarrError('invalid_response', 'The stored download reference is not usable', undefined, 'indexer')
  const query = new URLSearchParams({ apikey: settings.apiKey, link: ref.link, file: ref.file })
  return `/${ref.indexer_id}/download?${query}`
}

const DOWNLOAD_REDIRECT_LIMIT = 3

function downloadStatusFailure(
  response: Response,
  protocol: ProwlarrRelease['protocol'],
  fromIndexer: boolean,
): ProwlarrError {
  if (!fromIndexer) {
    // For a torrent, Prowlarr answers 410 also when the release itself is gone.
    if (response.status === 410 && protocol === 'usenet')
      return new ProwlarrError('invalid_config', 'The indexer is turned off in Prowlarr', undefined, 'indexer')
    const failure = failureFromStatus(response)
    // Prowlarr refuses a download itself while the indexer is at the grab limit set in Prowlarr or
    // disabled after failures, so its rate limit is about that indexer and not about Prowlarr.
    if (failure.code !== 'rate_limited') return failure
    return new ProwlarrError(
      'rate_limited',
      'Prowlarr is not downloading from this indexer for now: it is at its grab limit or disabled after failures',
      failure.retryAfterMs,
      'indexer',
    )
  }
  const detail = `The indexer refused the download (HTTP ${response.status})`
  const failure = statusFailure(response, detail, {
    unauthorized: `${detail}. Check the indexer in Prowlarr.`,
    rate_limited: 'The indexer rate limited the download',
    server: `The indexer could not send the download (HTTP ${response.status})`,
  })
  return prowlarrError({ ...failure, scope: 'indexer' })
}

/**
 * Counts as a grab on the indexer, so callers fetch only the few candidates they will check. A redirect to the indexer
 * is followed to http(s) only, and never with the Prowlarr API key.
 */
async function download<T>(
  settings: ProwlarrSettings,
  release: Pick<ProwlarrRelease, 'download_path' | 'protocol'>,
  fetchImpl: typeof fetch,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  let redirected = false
  try {
    let response = await request(settings, release.download_path, DOWNLOAD_TIMEOUT_MS, fetchImpl, 'manual')
    for (let hop = 0; response.status >= 300 && response.status < 400; hop++) {
      await response.body?.cancel()
      const scope: ProwlarrFailureScope = redirected ? 'indexer' : 'prowlarr'
      const location = response.headers.get('location')
      let next: URL | null = null
      try {
        next = location ? new URL(location, response.url || settings.baseUrl) : null
      } catch {
        next = null
      }
      if (!next || (next.protocol !== 'https:' && next.protocol !== 'http:'))
        throw new ProwlarrError(
          'invalid_response',
          `${redirected ? 'The indexer' : 'Prowlarr'} redirected the download to something other than a file`,
          undefined,
          scope,
        )
      if (hop >= DOWNLOAD_REDIRECT_LIMIT)
        throw new ProwlarrError('invalid_response', 'The download redirected too many times', undefined, scope)
      redirected = true
      response = await fetchImpl(next.href, {
        method: 'GET',
        signal: AbortSignal.any([
          AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
          ...(settings.signal ? [settings.signal] : []),
        ]),
        redirect: 'manual',
      })
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw downloadStatusFailure(response, release.protocol, redirected)
    }
    return await read(response)
  } catch (error) {
    throw redirected ? requestFailure(error, 'download', 'indexer', 'Indexer') : requestFailure(error, 'download')
  }
}

export async function prowlarrDownload(
  settings: ProwlarrSettings,
  release: Pick<ProwlarrRelease, 'download_path'>,
  maxBytes: number,
  fetchImpl: typeof fetch,
): Promise<Uint8Array> {
  return await download(settings, { ...release, protocol: 'torrent' }, fetchImpl, async response => {
    const bytes = await readResponseCapped(response, maxBytes)
    // An indexer at its limit answers with HTTP 200 and a Newznab error document instead of the file,
    // whether Prowlarr fetched the body itself or redirected to the indexer.
    const reported = errorDocumentFailure(bytes, DOWNLOAD_SOURCE)
    if (reported) throw prowlarrError(reported)
    return bytes
  })
}

export async function prowlarrGrabNzb(
  settings: ProwlarrSettings,
  release: Pick<ProwlarrRelease, 'download_path'>,
  fetchImpl: typeof fetch,
): Promise<{ bytes: Uint8Array; files: NzbFile[] }> {
  return await download(settings, { ...release, protocol: 'usenet' }, fetchImpl, async response => {
    const nzb = await readNzb(response, DOWNLOAD_SOURCE)
    if (nzb.kind === 'failed') throw prowlarrError(nzb.failure)
    return { bytes: nzb.bytes, files: nzb.files }
  })
}

export async function testProwlarr(settings: ProwlarrSettings, fetchImpl: typeof fetch): Promise<string> {
  const [statusRead, indexersRead] = await settleAll([
    getJson(settings, '/api/v1/system/status', API_TIMEOUT_MS, 'status check', fetchImpl),
    prowlarrIndexers(settings, fetchImpl, true),
  ])
  const status = statusRead()
  if (!isRecord(status) || typeof status.version !== 'string')
    throw new ProwlarrError('invalid_response', 'The URL did not answer like Prowlarr. Check the URL and URL base.')
  const indexers = indexersRead()
  const usenet = indexers.filter(indexer => indexer.protocol === 'usenet').length
  const privateTorrent = indexers.filter(
    indexer => indexer.protocol === 'torrent' && indexer.privacy !== 'public',
  ).length
  const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`
  return `Connected to Prowlarr ${status.version} · ${plural(usenet, 'Usenet indexer')}, ${plural(privateTorrent, 'private torrent indexer')}`
}
