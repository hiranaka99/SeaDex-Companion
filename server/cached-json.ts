import { createHash } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { compress, type ContentEncoding } from './compression.js'
import { sendJsonBody, sendNotModified, tagMatches } from './http-response.js'

/** A hot JSON read, answered from what it reads at one revision of its data. */
export interface CachedJson {
  /**
   * Answers with `read()`'s value at `revision`, a string that changes whenever that value may have changed. A
   * browser already holding that revision gets `304 Not Modified` without `read` being called. The caller checks
   * the session first: whoever reaches this is allowed the body.
   */
  send(response: ServerResponse, revision: string, read: () => unknown): void
}

/** One revision's answer: the serialized body, and each compressed copy once a browser asked for it. */
interface RevisionBody {
  revision: string
  body: Buffer
  encoded: Map<ContentEncoding, Promise<Buffer>>
}

const weakTag = (revision: string): string =>
  `W/"${createHash('sha256').update(revision).digest('base64url').slice(0, 27)}"`

/**
 * A cached JSON response. It keeps the latest revision's body, serialized once, and compresses it per encoding on
 * first request; requests for that revision, concurrent or later, share those buffers. Answers carry a weak `ETag`
 * from the revision, `Cache-Control: private, no-cache` and `Vary: Accept-Encoding`, so a reload revalidates.
 */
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
            // A failed compression is tried again by the next request rather than remembered.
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
