import type { IncomingMessage, ServerResponse } from 'node:http'
import type { JsonObject } from './types.js'
import { acceptedEncoding, compress, COMPRESS_MIN_BYTES, type ContentEncoding } from './compression.js'
import { HttpError } from './http-error.js'
import { errorMessage } from '../shared/errors.js'
import { isRecord } from '../shared/guards.js'

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data: https:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
}

const MAX_BODY_BYTES = 1024 * 1024

export function clientAddress(request: IncomingMessage): string {
  return request.socket.remoteAddress || 'unknown'
}

/** Responses whose JSON is being compressed: their headers are not written yet, but they are answered. */
const compressing = new WeakSet<ServerResponse>()

/**
 * JSON responses are never cached unless a header says otherwise. Larger bodies are compressed for browsers
 * that accept it: scan results run to megabytes of repetitive text. The headers are written once the body
 * is ready, so every response carries its exact `Content-Length`.
 */
export function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
): void {
  // A response is answered once: a failure after this answer began must not start a second one.
  if (compressing.has(response)) return
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  sendJsonBody(response, status, body, encoding => compress(body, encoding, 'fast'), {
    'Cache-Control': 'no-store',
    ...headers,
  })
}

/**
 * Sends JSON already serialized, compressed by `encode` when it is 1 KiB or more and the browser accepts an
 * encoding, with the same once-only answer and exact `Content-Length` as `sendJson`. `encode` lets a caller hand
 * out a compressed copy it already holds instead of compressing the body again.
 */
export function sendJsonBody(
  response: ServerResponse,
  status: number,
  body: Buffer,
  encode: (encoding: ContentEncoding) => Promise<Buffer>,
  headers: Record<string, string>,
): void {
  if (compressing.has(response)) return
  const base = { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }
  const encoding = body.length >= COMPRESS_MIN_BYTES ? acceptedEncoding(response.req?.headers['accept-encoding']) : null
  if (!encoding) {
    response.writeHead(status, { ...base, 'Content-Length': body.length, ...headers })
    response.end(body)
    return
  }
  compressing.add(response)
  const send = (sent: Buffer, encoded: Record<string, string>) => {
    compressing.delete(response)
    if (response.destroyed || response.headersSent) return
    response.writeHead(status, {
      ...base,
      ...encoded,
      Vary: 'Accept-Encoding',
      'Content-Length': sent.length,
      ...headers,
    })
    response.end(sent)
  }
  encode(encoding).then(
    compressed => send(compressed, { 'Content-Encoding': encoding }),
    () => send(body, {}),
  )
}

/**
 * Whether an `If-None-Match` header names `tag`, compared weakly as revalidation allows: any tag in the list, or
 * `*`, matches.
 */
export function tagMatches(header: string | undefined, tag: string): boolean {
  if (!header) return false
  const bare = (value: string) => value.trim().replace(/^W\//, '')
  return header.split(',').some(candidate => candidate.trim() === '*' || bare(candidate) === bare(tag))
}

/** A bodiless success or redirect-free acknowledgement. */
export function sendEmpty(response: ServerResponse, status: number): void {
  response.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' })
  response.end()
}

/** The request body as a JSON object; an absent body reads as an empty object. */
export async function readJson(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new HttpError(400, 'Request body is too large')
    chunks.push(buffer)
  }
  if (!chunks.length) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    throw new HttpError(400, errorMessage(error))
  }
  if (!isRecord(parsed)) throw new HttpError(400, 'Request body must be a JSON object')
  return parsed
}
