import { createHash } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { compress, type ContentEncoding } from './compression.js'
import { sendJsonBody, sendNotModified, tagMatches } from './http-response.js'

export interface CachedJson {
  send(response: ServerResponse, revision: string, read: () => unknown): void
}

interface RevisionBody {
  revision: string
  body: Buffer
  encoded: Map<ContentEncoding, Promise<Buffer>>
}

const weakTag = (revision: string): string =>
  `W/"${createHash('sha256').update(revision).digest('base64url').slice(0, 27)}"`

export function cachedJson(): CachedJson {
  let latest: RevisionBody | null = null
  return {
    send(response, revision, read) {
      const headers = { 'Cache-Control': 'private, no-cache', Vary: 'Accept-Encoding', ETag: weakTag(revision) }
      if (tagMatches(response.req?.headers['if-none-match'], headers.ETag)) return sendNotModified(response, headers)
      if (latest?.revision !== revision)
        latest = { revision, body: Buffer.from(JSON.stringify(read()), 'utf8'), encoded: new Map() }
      const { body, encoded } = latest
      sendJsonBody(
        response,
        200,
        body,
        encoding => {
          let compressed = encoded.get(encoding)
          if (!compressed) {
            const pending = compress(body, encoding, 'fast')
            encoded.set(encoding, pending)
            pending.catch(() => encoded.delete(encoding))
            compressed = pending
          }
          return compressed
        },
        headers,
      )
    },
  }
}
