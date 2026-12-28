import { isRecord } from '../shared/guards.js'
import type { UsenetFailureCode } from '../shared/usenet-contracts.js'
import { detectXmlError, findNewznabError, listOf, parseNewznabXml, readNzbDocument } from './newznab-xml.js'
import type { NzbDocument, NzbFile } from './newznab-xml.js'
import {
  LOOKUP_MAX_BYTES,
  LOOKUP_TIMEOUT_MS,
  ResponseTooLargeError,
  decodeText,
  httpStatusFailure,
  originRequest,
  readResponseCapped,
  readStreamCapped,
  safeText,
  statusFailure,
  statusFailureCode,
  transportFailure,
} from './indexer-http.js'
import type { RequestFailure, TransportWords } from './indexer-http.js'

export const NZB_TIMEOUT_MS = 30_000
export const NZB_MAX_BYTES = 16 * 1024 * 1024

export interface UsenetSourceFile {
  name: string
  size: number
}

export interface UsenetMatch {
  entry_id: string
  title?: string
  total_bytes?: number
  file_count?: number
  files?: UsenetSourceFile[]
  files_complete: boolean
}

export type ProviderLookup =
  | { kind: 'match'; match: UsenetMatch }
  | { kind: 'processing' }
  | { kind: 'no_match' }
  | { kind: 'failed'; code: UsenetFailureCode; message: string; retry_after_ms?: number }

export interface ProviderSettings {
  baseUrl: string
  apiKey?: string
  signal?: AbortSignal
}

export function failedLookup(code: UsenetFailureCode, message: string, retryAfter?: number): ProviderLookup {
  return { kind: 'failed', code, message: safeText(message), ...(retryAfter ? { retry_after_ms: retryAfter } : {}) }
}

/**
 * Transparently inflate a file-compressed NZB exactly once. `fetch` has already
 * applied Content-Encoding, so gzip magic in the body means the file itself is
 * compressed; decompressing again would corrupt it.
 */
async function gunzipOnce(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (!(bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)) return bytes
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
  const gzip = new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>
  return await readStreamCapped(source.pipeThrough(gzip), maxBytes)
}

export interface NewznabSource {
  indexer: string
  viaProwlarr?: boolean
}

export type NewznabFailureScope = 'indexer' | 'prowlarr'

export interface NewznabFailure {
  code: UsenetFailureCode
  message: string
  retryAfterMs?: number
  scope: NewznabFailureScope
  /** The indexer no longer has the entry asked for. */
  gone?: true
}

export interface NewznabSearchRequest extends NewznabSource {
  baseUrl: string
  path: string
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal
}

export type NewznabSearch = { kind: 'items'; items: unknown[] } | { kind: 'failed'; failure: NewznabFailure }

function feedItems(document: unknown): unknown[] | undefined {
  if (!isRecord(document) || !isRecord(document.rss) || !('channel' in document.rss)) return undefined
  const channel = document.rss.channel
  if (channel === '') return []
  return isRecord(channel) ? listOf(channel.item) : undefined
}

export async function searchNewznab(request: NewznabSearchRequest, fetchImpl: typeof fetch): Promise<NewznabSearch> {
  const failed = (failure: NewznabFailure): NewznabSearch => ({ kind: 'failed', failure })
  let response: Response
  try {
    response = await originRequest(
      {
        baseUrl: request.baseUrl,
        path: request.path,
        accept: 'application/rss+xml, application/xml',
        headers: request.headers,
        timeoutMs: request.timeoutMs ?? LOOKUP_TIMEOUT_MS,
        signal: request.signal,
      },
      fetchImpl,
    )
  } catch (error) {
    return failed(searchTransportFailure(error, request))
  }
  const refused = refusingStatus(response, request)
  if (refused) {
    await response.body?.cancel().catch(() => undefined)
    return failed(refused)
  }
  let body: string
  try {
    body = decodeText(await readResponseCapped(response, request.maxBytes ?? LOOKUP_MAX_BYTES))
  } catch (error) {
    return failed(searchTransportFailure(error, request))
  }
  let document: unknown
  try {
    document = parseNewznabXml(body)
  } catch {
    document = undefined
  }
  const reported = findNewznabError(document)
  if (reported) return failed(newznabErrorFailure(reported, request))
  if (!response.ok) {
    const answerer = request.viaProwlarr ? 'Prowlarr' : request.indexer
    const detail = `${answerer} returned HTTP ${response.status} for the search of ${request.indexer}`
    return failed({ ...statusFailure(response, detail), scope: 'indexer' })
  }
  const items = feedItems(document)
  if (!items)
    return failed({
      code: 'invalid_response',
      message: request.viaProwlarr
        ? `Prowlarr did not answer the search of ${request.indexer} with Newznab RSS. Check the Prowlarr URL.`
        : `${request.indexer} did not answer the search with Newznab RSS`,
      scope: 'indexer',
    })
  return { kind: 'items', items }
}

function searchTransportFailure(error: unknown, request: NewznabSearchRequest): NewznabFailure {
  const { indexer } = request
  const failure = transportFailure(
    error,
    {
      tooLarge: `The answer to the search of ${indexer} exceeded the byte limit`,
      timedOut: `The search of ${indexer} timed out`,
      cancelled: `The search of ${indexer} was cancelled`,
      unreachable: request.viaProwlarr
        ? `Could not reach Prowlarr for the search of ${indexer}`
        : `Could not reach ${indexer} for the search`,
    },
    request.signal,
  )
  return { ...failure, scope: failure.code === 'invalid_config' && request.viaProwlarr ? 'prowlarr' : 'indexer' }
}

function refusingStatus(response: Response, source: NewznabSource): NewznabFailure | null {
  if (response.ok) return null
  if (response.status === 410 && source.viaProwlarr)
    return { code: 'invalid_config', message: `${source.indexer} is turned off in Prowlarr`, scope: 'indexer' }
  const code = statusFailureCode(response.status)
  if (code !== 'unauthorized' && code !== 'rate_limited') return null
  if (!source.viaProwlarr) return { ...httpStatusFailure(response, source.indexer, { keyed: true })!, scope: 'indexer' }
  const failure = statusFailure(response, `Prowlarr returned HTTP ${response.status}`, {
    unauthorized: `Prowlarr returned HTTP ${response.status}. Check the Prowlarr API key.`,
    // Prowlarr answers 429 itself, without asking the indexer, while the indexer is at the query limit set
    // in Prowlarr or disabled after failures. `Retry-After` says when it will ask again.
    rate_limited: `Prowlarr is not searching ${source.indexer} for now: it is at its query limit or disabled after failures`,
  })
  return { ...failure, scope: code === 'unauthorized' ? 'prowlarr' : 'indexer' }
}

const NEWZNAB_DOWNLOAD_LIMIT = 501

/** Only the code is read: the description can echo the request address, key included. */
function newznabErrorFailure(code: number, source: NewznabSource): NewznabFailure {
  const failure = (failed: UsenetFailureCode, message: string): NewznabFailure => ({
    code: failed,
    message,
    scope: 'indexer',
  })
  const { indexer } = source
  switch (code) {
    case 100:
      return source.viaProwlarr
        ? failure('unauthorized', `${indexer} refused its API key (code 100). Check the indexer in Prowlarr.`)
        : failure('unauthorized', 'Invalid API key or IP mismatch — check the key and pinned API IP')
    case 500:
      return failure(
        'rate_limited',
        `${indexer} API limit reached (code 500) — retry later or check the account allowance`,
      )
    case NEWZNAB_DOWNLOAD_LIMIT:
      return failure('rate_limited', `${indexer} reported that its download limit is reached (code ${code})`)
    case 200:
    case 201:
    case 202:
      return failure('invalid_response', `${indexer} rejected the request parameters (code ${code})`)
    case 300:
      return { ...failure('server', `${indexer} refused the resource (code 300)`), gone: true }
    default:
      return failure('server', `${indexer} reported an error (code ${code})`)
  }
}

export function errorDocumentFailure(bytes: Uint8Array, source: NewznabSource): NewznabFailure | null {
  const reported = detectXmlError(bytes)
  return reported ? newznabErrorFailure(reported, source) : null
}

export type NzbRead = { kind: 'nzb'; bytes: Uint8Array; files: NzbFile[] } | { kind: 'failed'; failure: NewznabFailure }

export async function readNzb(response: Response, source: NewznabSource): Promise<NzbRead> {
  const failed = (message: string): NzbRead => ({
    kind: 'failed',
    failure: { code: 'invalid_response', message: safeText(message), scope: 'indexer' },
  })
  const tooLarge = () => failed(`${source.indexer} sent an NZB over the size limit`)
  const invalid = (detail: string) => failed(`${source.indexer} did not send a valid NZB: ${detail}`)
  let bytes: Uint8Array
  try {
    bytes = await readResponseCapped(response, NZB_MAX_BYTES)
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return tooLarge()
    throw error
  }
  try {
    bytes = await gunzipOnce(bytes, NZB_MAX_BYTES)
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return tooLarge()
    return invalid('compressed NZB response could not be decompressed')
  }
  let document: NzbDocument
  try {
    document = readNzbDocument(bytes)
  } catch (error) {
    return invalid(error instanceof Error ? error.message : 'NZB response was not valid')
  }
  if (document.kind === 'error') return { kind: 'failed', failure: newznabErrorFailure(document.code, source) }
  return { kind: 'nzb', bytes, files: document.files }
}

export class ProviderNzbError extends Error {
  constructor(
    readonly failure: RequestFailure & { gone?: boolean },
    options?: ErrorOptions,
  ) {
    super(failure.message, options)
  }
}

const NZB_FETCH: TransportWords = {
  timedOut: 'NZB fetch timed out',
  cancelled: 'NZB fetch cancelled',
  unreachable: 'provider NZB fetch failed',
}

export async function fetchProviderNzb(
  settings: ProviderSettings,
  path: string,
  provider: string,
  fetchImpl: typeof fetch,
): Promise<Uint8Array> {
  let response: Response
  try {
    response = await originRequest(
      {
        baseUrl: settings.baseUrl,
        path,
        accept: 'application/octet-stream',
        timeoutMs: NZB_TIMEOUT_MS,
        signal: settings.signal,
      },
      fetchImpl,
    )
  } catch (error) {
    throw new ProviderNzbError(transportFailure(error, NZB_FETCH, settings.signal), { cause: error })
  }
  const status = httpStatusFailure(response, provider, { keyed: Boolean(settings.apiKey) })
  if (status) throw new ProviderNzbError({ ...status, gone: response.status === 404 || response.status === 410 })
  let read: NzbRead
  try {
    read = await readNzb(response, { indexer: provider })
  } catch (error) {
    throw new ProviderNzbError(transportFailure(error, NZB_FETCH, settings.signal), { cause: error })
  }
  if (read.kind === 'failed') throw new ProviderNzbError(read.failure)
  return read.bytes
}
