import assert from 'node:assert/strict'
import { test } from 'node:test'
import { api, apiResource, fetchWithTimeout } from '../server/http.js'

function trackedResponse(status: number, body: string, headers?: HeadersInit) {
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body))
    },
    pull(controller) {
      controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  return { response: new Response(stream, { status, headers }), cancelled: () => cancelled }
}

async function withFetch<T>(respond: () => Response, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = async () => respond()
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

test('a failed API read cancels the unread error body so its keep-alive socket is reused', async () => {
  const failed = trackedResponse(500, 'Internal Server Error')
  await withFetch(
    () => failed.response,
    () => assert.rejects(api('http://sonarr.test/api/v3/series', 'key'), /HTTP 500/),
  )
  assert.equal(failed.cancelled(), true)
})

test('a failed API read is logged once', async t => {
  const logged: string[] = []
  t.mock.method(console, 'error', (line: unknown) => {
    logged.push(String(line))
  })
  await withFetch(
    () => new Response('', { status: 503 }),
    () => assert.rejects(api('http://sonarr.test/api/v3/series', 'key'), /HTTP 503/),
  )
  assert.equal(logged.length, 1)
  assert.match(logged[0], /http:\/\/sonarr\.test\/api\/v3\/series failed: HTTP 503/)
})

test('a failed API resource read other than a missing one cancels its unread body too', async () => {
  const failed = trackedResponse(503, 'Service Unavailable')
  await withFetch(
    () => failed.response,
    () => assert.rejects(apiResource('http://radarr.test/api/v3/movie/7', 'key'), /HTTP 503/),
  )
  assert.equal(failed.cancelled(), true)
})

test('a redirect the API read does not follow cancels its unread body', async () => {
  const redirected = trackedResponse(302, '', { Location: 'http://elsewhere.test/' })
  await withFetch(
    () => redirected.response,
    () => assert.rejects(api('http://sonarr.test/api/v3/series', 'key'), /HTTP 302/),
  )
  assert.equal(redirected.cancelled(), true)
})

test('callers that read an error body for their message still receive it', async () => {
  const failed = trackedResponse(400, 'Category does not exist')
  const message = await withFetch(
    () => failed.response,
    async () => {
      const response = await fetchWithTimeout('http://qbittorrent.test/api/v2/torrents/add')
      assert.equal(response.ok, false)
      return response.text()
    },
  )
  assert.equal(message, 'Category does not exist')
  assert.equal(failed.cancelled(), false)
})

test('an address with a secret in it is refused without repeating the secret', async t => {
  const logged: string[] = []
  t.mock.method(console, 'error', (line: unknown) => {
    logged.push(String(line))
  })
  for (const address of ['discord.com/api/webhooks/1/secret', 'http://owner:secret@sonarr.test/api'])
    for (const request of [fetchWithTimeout, api])
      await assert.rejects(request(address), (error: Error) => !error.message.includes('secret'))
  assert.equal(logged.length, 2)
  assert.doesNotMatch(logged.join(' '), /secret/)
  assert.match(logged[1], /http:\/\/sonarr\.test\/api failed/)
})
