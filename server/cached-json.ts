import { createHash } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { compress, type ContentEncoding } from './compression.js'
import { sendJsonBody, sendNotModified, tagMatches } from './http-response.js'
import { APP_VERSION } from './updates.js'

export interface CachedJson {
  send(response: ServerResponse, revision: string, read: () => unknown): void
}

interface RevisionBody {
  body: Buffer
  encoded: Map<ContentEncoding, Promise<Buffer>>
}

const weakTag = (revision: string): string =>
  `W/"${createHash('sha256').update(`${APP_VERSION}|${revision}`).digest('base64url').slice(0, 27)}"`

export function cachedJson(capacity = 1): CachedJson {
  const recent = new Map<string, RevisionBody>()
  return {
    send(response, revision, read) {
      const headers = { 'Cache-Control': 'private, no-cache', Vary: 'Accept-Encoding', ETag: weakTag(revision) }
      if (tagMatches(response.req?.headers['if-none-match'], headers.ETag)) return sendNotModified(response, headers)
      let latest = recent.get(revision)
      if (!latest) {
        latest = { body: Buffer.from(JSON.stringify(read()), 'utf8'), encoded: new Map() }
        recent.set(revision, latest)
        if (recent.size > capacity) recent.delete(recent.keys().next().value!)
      }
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
