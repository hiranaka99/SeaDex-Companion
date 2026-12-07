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

test('a tag from before a restart is never revalidated, even when the saved results look the same', async () => {
  // A scan's snapshot never reaches disk, so after a restart the same file can stand for other results.
  saveResults([1, 2])
  const restart = async () => {
    await server.stop()
    server = await startServer({ DATA_DIR: dataDir })
  }
  await restart()
  const tag = (await results()).headers.get('etag')!
  await restart()
  const after = await results({ 'If-None-Match': tag })
  assert.equal(after.status, 200)
  assert.notEqual(after.headers.get('etag'), tag)
  assert.deepEqual(
    (await after.json()).results.map((result: { season: number }) => result.season),
    [1, 2],
  )
})

const get = (path: string, headers: Record<string, string> = {}) =>
  fetch(`${server.baseUrl}${path}`, { headers: { Cookie: session, ...headers } })

/** Asserts `path` answers with a weak, revalidated tag and a 304 to it, and returns that tag. */
async function revalidates(path: string): Promise<string> {
  const response = await get(path)
  assert.equal(response.status, 200)
  const tag = response.headers.get('etag') || ''
  assert.match(tag, /^W\/"[^"]+"$/)
  assert.equal(response.headers.get('cache-control'), 'private, no-cache')
  assert.equal(response.headers.get('vary'), 'Accept-Encoding')
  const unchanged = await get(path, { 'If-None-Match': tag })
  assert.equal(unchanged.status, 304)
  assert.equal(unchanged.headers.get('etag'), tag)
  assert.equal((await unchanged.arrayBuffer()).byteLength, 0)
  return tag
}

/** The answer a browser holding `tag` receives: a new body under a new tag. */
async function changedSince(path: string, tag: string): Promise<{ tag: string; body: unknown }> {
  const response = await get(path, { 'If-None-Match': tag })
  assert.equal(response.status, 200)
  const next = response.headers.get('etag') || ''
  assert.notEqual(next, tag)
  return { tag: next, body: await response.json() }
}

/** Scan history holding one entry per given ID, as a finished scan writes it. */
function saveHistory(ids: string[]): void {
  writeFileSync(
    join(dataDir, 'scan_history.json'),
    JSON.stringify({
      version: 1,
      scans: ids.map(id => ({ id, run_at: '2026-12-01 12:00:00', trigger: 'manual', counts: {}, changes: [] })),
    }),
  )
}

test('scan history revalidates with 304 and a recorded scan changes its tag', async () => {
  saveHistory(['first'])
  const tag = await revalidates('/api/history')
  saveHistory(['second', 'first'])
  const { body } = await changedSince('/api/history', tag)
  assert.deepEqual(
    (body as { scans: { id: string }[] }).scans.map(scan => scan.id),
    ['second', 'first'],
  )
})

test('configuration revalidates with 304, a save changes its tag, and secrets stay hidden', async () => {
  const tag = await revalidates('/api/config')
  const secret = 'sonarr-secret-api-key-0123456789'
  const save = await fetch(`${server.baseUrl}/api/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: session },
    body: JSON.stringify({ sonarr_url: 'http://sonarr.local:8989', sonarr_key: secret }),
  })
  assert.equal(save.status, 200)
  const { tag: saved, body } = await changedSince('/api/config', tag)
  const config = body as { sonarr_url: string; sonarr_key: string; sonarr_key_configured: boolean }
  assert.equal(config.sonarr_url, 'http://sonarr.local:8989')
  assert.equal(config.sonarr_key, '')
  assert.equal(config.sonarr_key_configured, true)
  assert.equal(await revalidates('/api/config'), saved)
  for (const encoding of ['br', 'gzip', 'identity']) {
    const response = await get('/api/config', { 'Accept-Encoding': encoding })
    assert.ok(!(await response.text()).includes(secret), `The ${encoding} copy hides the secret`)
  }
})

test('server logs revalidate with 304 and a new log line changes their tag', async () => {
  const tag = await revalidates('/api/logs?lines=500')
  const shorter = await get('/api/logs?lines=1', { 'If-None-Match': tag })
  assert.equal(shorter.status, 200, 'A different number of lines is a different answer')

  const login = await fetch(`${server.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'administrator', password: 'correct horse battery staple' }),
  })
  assert.equal(login.status, 200)
  const { body } = await changedSince('/api/logs?lines=500', tag)
  assert.match((body as { lines: string[] }).lines.at(-1) || '', /Login successful: administrator/)
})

test('history, configuration and logs refuse a request without a session before comparing tags', async () => {
  for (const path of ['/api/history', '/api/config', '/api/logs']) {
    const tag = (await get(path)).headers.get('etag') || 'W/"any"'
    const response = await fetch(`${server.baseUrl}${path}`, { headers: { 'If-None-Match': tag } })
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
