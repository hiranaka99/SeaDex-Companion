import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { cachedJson } from '../server/cached-json.js'
import { startServer, type ServerProcess } from './support/server-process.js'

let server: ServerProcess
let dataDir = ''
let session = ''

/** Saved results for one Sonarr title with the given seasons, as a finished scan writes them. */
function saveResults(seasons: number[]): void {
  writeFileSync(
    join(dataDir, 'last_results.json'),
    JSON.stringify({
      results: seasons.map(season => ({
        key: `Sonarr:10:${season}`,
        library_key: 'Sonarr:item10',
        arr: 'Sonarr',
        title: 'Anime',
        season,
        releases: [],
      })),
      last_run: '2026-12-01T12:00:00.000Z',
    }),
  )
}

const results = (headers: Record<string, string> = {}) =>
  fetch(`${server.baseUrl}/api/results`, { headers: { Cookie: session, ...headers } })

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'seadex-http-caching-'))
  server = await startServer({ DATA_DIR: dataDir })
  const setup = await fetch(`${server.baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'administrator', password: 'correct horse battery staple' }),
  })
  assert.equal(setup.status, 201)
  session = (setup.headers.get('set-cookie') || '').split(';', 1)[0]
})

after(async () => {
  await server?.stop()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('library results carry a weak ETag and are revalidated on every load', async () => {
  saveResults([1, 2])
  const response = await results()
  assert.equal(response.status, 200)
  assert.match(response.headers.get('etag') || '', /^W\/"[^"]+"$/)
  assert.equal(response.headers.get('cache-control'), 'private, no-cache')
  assert.equal(response.headers.get('vary'), 'Accept-Encoding')
  assert.deepEqual(
    (await response.json()).results.map((result: { season: number }) => result.season),
    [1, 2],
  )
})

test('a reload holding the current tag gets 304 with no body, and a stale tag gets the results', async () => {
  saveResults([1, 2, 3])
  const tag = (await results()).headers.get('etag')!
  const unchanged = await results({ 'If-None-Match': tag })
  assert.equal(unchanged.status, 304)
  assert.equal(unchanged.headers.get('etag'), tag)
  assert.equal(unchanged.headers.get('cache-control'), 'private, no-cache')
  assert.equal(unchanged.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((await unchanged.arrayBuffer()).byteLength, 0)
  assert.equal((await results({ 'If-None-Match': `W/"other", ${tag}` })).status, 304, 'Any tag in the list matches')

  const stale = await results({ 'If-None-Match': 'W/"stale"' })
  assert.equal(stale.status, 200)
  assert.equal(stale.headers.get('etag'), tag)
  assert.equal((await stale.json()).results.length, 3)
})

test('after a scan, a rule change or clearing data, the tag changes and the new results are sent', async () => {
  saveResults([1, 2])
  let tag = (await results()).headers.get('etag')!
  /** The results a browser holding the previous tag receives, which must be new ones under a new tag. */
  const changed = async () => {
    const response = await results({ 'If-None-Match': tag })
    assert.equal(response.status, 200)
    assert.notEqual(response.headers.get('etag'), tag)
    tag = response.headers.get('etag')!
    return (await response.json()).results as { season: number; excluded?: boolean }[]
  }

  saveResults([1, 2, 3, 4])
  assert.deepEqual(
    (await changed()).map(result => result.season),
    [1, 2, 3, 4],
    'A finished scan replaces the results file',
  )

  const ignore = await fetch(`${server.baseUrl}/api/exclusions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: session },
    body: JSON.stringify({ library_key: 'Sonarr:item10', season: 2, excluded: true }),
  })
  assert.equal(ignore.status, 200)
  assert.equal((await changed()).find(result => result.season === 2)?.excluded, true)

  const clear = await fetch(`${server.baseUrl}/api/scanned-data`, { method: 'DELETE', headers: { Cookie: session } })
  assert.equal(clear.status, 200)
  assert.deepEqual(await changed(), [])
})

test('a request without a valid session is refused before its tag is compared', async () => {
  saveResults([1])
  const tag = (await results()).headers.get('etag')!
  for (const cookie of ['', 'seadex_session=forged']) {
    const response = await fetch(`${server.baseUrl}/api/results`, {
      headers: { 'If-None-Match': tag, ...(cookie ? { Cookie: cookie } : {}) },
    })
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('etag'), null)
  }
})

/** A response as it arrives on the wire: its status, headers and the body bytes, still compressed. */
function rawGet(url: string, acceptEncoding: string) {
  return new Promise<{ headers: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
    const request = httpRequest(url, { headers: { 'Accept-Encoding': acceptEncoding } }, response => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.once('end', () => resolve({ headers: response.headers, body: Buffer.concat(chunks) }))
      response.once('error', reject)
    })
    request.once('error', reject)
    request.end()
  })
}

test('concurrent requests at one revision share one serialized and compressed copy', async () => {
  let revision = 'first'
  let reads = 0
  const value = { results: Array.from({ length: 300 }, (_, index) => ({ key: `Sonarr:${index}:1`, title: 'Anime' })) }
  const cached = cachedJson()
  const local = createServer((_request, response) =>
    cached.send(response, revision, () => {
      reads += 1
      return value
    }),
  )
  local.listen(0, '127.0.0.1')
  await once(local, 'listening')
  const address = local.address()
  assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  const decoders = { br: brotliDecompressSync, gzip: gunzipSync }
  try {
    const answers = await Promise.all(
      (['br', 'gzip', 'identity'] as const).flatMap(encoding =>
        Array.from({ length: 4 }, () => rawGet(origin, encoding).then(answer => ({ encoding, ...answer }))),
      ),
    )
    assert.equal(reads, 1, 'The value is read and serialized once for the revision')
    for (const { encoding, headers, body } of answers) {
      assert.equal(headers['content-length'], String(body.length))
      assert.equal(headers['transfer-encoding'], undefined)
      const sameEncoding = answers.filter(answer => answer.encoding === encoding)
      assert.ok(
        sameEncoding.every(answer => answer.body.equals(body)),
        'Every request gets the same bytes',
      )
      if (encoding === 'identity') assert.deepEqual(JSON.parse(body.toString('utf8')), value)
      else {
        assert.equal(headers['content-encoding'], encoding)
        assert.deepEqual(JSON.parse(decoders[encoding](body).toString('utf8')), value)
      }
    }

    revision = 'second'
    await rawGet(origin, 'br')
    assert.equal(reads, 2, 'A new revision is read again')
  } finally {
    local.close()
    await once(local, 'close')
  }
})
