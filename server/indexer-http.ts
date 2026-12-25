// Credential-bearing requests never leave the configured origin, and nothing here logs or returns credentials.

import { isRecord } from '../shared/guards.js'
import type { UsenetFailureCode } from '../shared/usenet-contracts.js'

export const LOOKUP_TIMEOUT_MS = 15_000
export const LOOKUP_MAX_BYTES = 512 * 1024

const SAFE_MESSAGE_LIMIT = 200
const decoder = new TextDecoder('utf-8')

export class OriginConfigError extends Error {}
export class ResponseTooLargeError extends Error {
  constructor() {
    super('provider response exceeded the byte limit')
  }
}

export interface RequestFailure {
  code: UsenetFailureCode
  message: string
  retryAfterMs?: number
}

const RETRY_AFTER_LIMIT_MS = 60 * 60_000

export function retryAfterMs(response: Response, now = Date.now()): number | undefined {
  const value = response.headers.get('retry-after')?.trim()
  if (!value) return undefined
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  if (!Number.isFinite(delay) || delay <= 0) return undefined
  return Math.min(delay, RETRY_AFTER_LIMIT_MS)
}

export function safeText(value: string, limit = SAFE_MESSAGE_LIMIT): string {
  const collapsed = value
    // oxlint-disable-next-line no-control-regex -- control characters are what this strips
    .replace(/[\u0000-\u001f\u007f<>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (collapsed.length <= limit) return collapsed
  return `${collapsed.slice(0, limit - 1)}…`
}

export function decodeText(bytes: Uint8Array): string {
  return decoder.decode(bytes)
}

export function originEndpoint(baseUrl: string, path: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  let base: URL
  try {
    base = new URL(`${trimmed}/`)
  } catch {
    throw new OriginConfigError('provider base URL is not a valid URL')
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:')
    throw new OriginConfigError('provider base URL must use http or https')
  // Our own path segments are appended to the configured endpoint, so a base URL
  // served from a subdirectory still works and no segment can escape the origin.
  let url: URL
  try {
    url = new URL(`${trimmed}${path}`)
  } catch {
    throw new OriginConfigError('provider request URL is not valid')
  }
  if (url.origin !== base.origin) throw new OriginConfigError('provider request would leave the configured origin')
  return url.toString()
}

export interface OriginRequest {
  baseUrl: string
  path: string
  accept: string
  headers?: Record<string, string>
  timeoutMs: number
  signal?: AbortSignal
  redirect?: 'error' | 'manual'
}

/** Redirects are refused unless the caller follows them itself, so an API key can never follow a cross-origin hop. */
export async function originRequest(request: OriginRequest, fetchImpl: typeof fetch): Promise<Response> {
  const url = originEndpoint(request.baseUrl, request.path)
  const signals: AbortSignal[] = [AbortSignal.timeout(request.timeoutMs)]
  if (request.signal) signals.push(request.signal)
  return await fetchImpl(url, {
    method: 'GET',
    headers: { accept: request.accept, ...request.headers },
    signal: AbortSignal.any(signals),
    redirect: request.redirect ?? 'error',
  })
}

export interface TransportWords {
  tooLarge?: string
  timedOut: string
  cancelled: string
  unreachable: string
}

export function transportFailure(error: unknown, words: TransportWords, signal?: AbortSignal): RequestFailure {
  if (error instanceof OriginConfigError) return { code: 'invalid_config', message: safeText(error.message) }
  if (error instanceof ResponseTooLargeError)
    return { code: 'invalid_response', message: safeText(words.tooLarge ?? error.message) }
  const name = isRecord(error) && typeof error.name === 'string' ? error.name : ''
  if (name === 'TimeoutError') return { code: 'timeout', message: words.timedOut }
  if (name === 'AbortError' || signal?.aborted) return { code: 'network', message: words.cancelled }
  return { code: 'network', message: words.unreachable }
}

export type StatusFailureCode = 'unauthorized' | 'rate_limited' | 'server' | 'invalid_response'

export function statusFailureCode(status: number): StatusFailureCode {
  if (status === 401 || status === 403) return 'unauthorized'
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'server'
  return 'invalid_response'
}

export function statusFailure(
  response: Response,
  detail: string,
  messages: Partial<Record<StatusFailureCode, string>> = {},
): RequestFailure {
  const code = statusFailureCode(response.status)
  const retryAfter = code === 'rate_limited' || code === 'server' ? retryAfterMs(response) : undefined
  return { code, message: messages[code] ?? detail, ...(retryAfter ? { retryAfterMs: retryAfter } : {}) }
}

export function httpStatusFailure(
  response: Response,
  indexer: string,
  { keyed }: { keyed: boolean },
): RequestFailure | null {
  if (response.ok) return null
  const detail = `${indexer} returned HTTP ${response.status}`
  return statusFailure(response, detail, {
    ...(keyed ? { unauthorized: `${detail} — check the API key and pinned API IP` } : {}),
    rate_limited: `${indexer} rate limited the request`,
  })
}

export async function readStreamCapped(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      // Enforced while reading so a response without Content-Length cannot buffer first.
      if (total > maxBytes) throw new ResponseTooLargeError()
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel(error instanceof Error ? error : undefined).catch(() => undefined)
    throw error
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* the cancel above already released it */
    }
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

export async function readResponseCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isSafeInteger(declared) && declared > maxBytes) throw new ResponseTooLargeError()
  if (!response.body) return new Uint8Array(0)
  return await readStreamCapped(response.body, maxBytes)
}
