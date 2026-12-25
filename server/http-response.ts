import type { IncomingMessage, ServerResponse } from 'node:http'
import type { JsonObject } from './types.js'
import { acceptedEncoding, compress, COMPRESS_MIN_BYTES, type ContentEncoding } from './compression.js'
import { HttpError } from './http-error.js'
import { SECURITY_HEADERS } from './security-headers.js'
import { errorMessage } from '../shared/errors.js'
import { isRecord } from '../shared/guards.js'

const MAX_BODY_BYTES = 1024 * 1024
/** For a session route whose request grows with the library. */
export const LIBRARY_BODY_BYTES = 16 * 1024 * 1024

export function clientAddress(request: IncomingMessage): string {
  return request.socket.remoteAddress || 'unknown'
}

const compressing = new WeakSet<ServerResponse>()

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

export function tagMatches(header: string | undefined, tag: string): boolean {
  if (!header) return false
  const bare = (value: string) => value.trim().replace(/^W\//, '')
  return header.split(',').some(candidate => candidate.trim() === '*' || bare(candidate) === bare(tag))
}

export function sendNotModified(response: ServerResponse, headers: Record<string, string>): void {
  response.writeHead(304, { ...SECURITY_HEADERS, ...headers })
  response.end()
}

export function sendEmpty(response: ServerResponse, status: number): void {
  response.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' })
  response.end()
}

export async function readJson(request: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<JsonObject> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new HttpError(400, 'Request body is too large')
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
