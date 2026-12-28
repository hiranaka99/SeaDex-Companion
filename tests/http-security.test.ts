import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { sendJson } from '../server/http-response.js'
import { rawGet } from './support/http-client.js'
import { startServer, type ServerProcess } from './support/server-process.js'

let app: ServerProcess
let baseUrl = ''
let dataDir = ''
const ACCOUNT = { username: 'administrator', password: 'correct horse battery staple' }
const NEW_PASSWORD = 'new correct horse battery staple'
const COVERS = [1, 2, 3].map(id => `https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/${id}.jpg`)

function cookie(response: Response): string {
  const value = response.headers.get('set-cookie')
  assert.ok(value, 'response should set a session cookie')
  return value.split(';', 1)[0]
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'seadex-http-'))
  const staticDir = join(dataDir, 'static')
  mkdirSync(staticDir)
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>Test</title>')
  writeFileSync(
    join(dataDir, 'auth-artwork.json'),
    JSON.stringify({ version: 2, updatedAt: Date.now(), covers: COVERS }),
  )
  app = await startServer({ DATA_DIR: dataDir, STATIC_DIR: staticDir })
  baseUrl = app.baseUrl
})

after(async () => {
  await app?.stop()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('health and application responses carry browser security headers', async () => {
  for (const path of ['/healthz', '/api/auth/status']) {
    const response = await fetch(`${baseUrl}${path}`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('x-frame-options'), 'DENY')
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    assert.match(response.headers.get('content-security-policy') || '', /frame-ancestors 'none'/)
  }
})

test('sign-in artwork is public, holds only cached cover URLs, and is kept for an hour and revalidated by its tag', async () => {
  const response = await fetch(`${baseUrl}/api/auth/artwork`)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { covers: COVERS })
  assert.equal(response.headers.get('cache-control'), 'public, max-age=3600')
  const tag = response.headers.get('etag')
  assert.ok(tag, 'artwork carries an ETag')
  assert.equal((await fetch(`${baseUrl}/api/auth/artwork`)).headers.get('etag'), tag, 'unchanged artwork keeps its tag')

  const revalidated = await fetch(`${baseUrl}/api/auth/artwork`, { headers: { 'If-None-Match': tag } })
  assert.equal(revalidated.status, 304)
  assert.equal(await revalidated.text(), '')
  assert.equal(revalidated.headers.get('etag'), tag)
  assert.equal(revalidated.headers.get('cache-control'), 'public, max-age=3600')
  assert.equal(revalidated.headers.get('x-content-type-options'), 'nosniff')

  const stale = await fetch(`${baseUrl}/api/auth/artwork`, { headers: { 'If-None-Match': 'W/"stale"' } })
  assert.equal(stale.status, 200)
  assert.deepEqual(await stale.json(), { covers: COVERS })
})

test('non-object JSON request bodies are rejected cleanly', async () => {
  for (const body of ['null', '[]', '"string"', '7']) {
    const response = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    assert.equal(response.status, 400)
    assert.match(String((await response.json()).error), /JSON object/)
  }
})

test('static HEAD responses include browser security headers and no response body', async () => {
  const response = await fetch(`${baseUrl}/`, { method: 'HEAD' })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') || '', /text\/html/)
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(await response.text(), '')
})

let session = ''

test('only one of two setups creates the account, and changing its password ends every earlier session', async () => {
  const setups = await Promise.all([1, 2].map(() => post('/api/auth/setup', ACCOUNT)))
  assert.deepEqual(setups.map(response => response.status).sort(), [201, 409])
  const setup = setups.find(response => response.status === 201)!
  const stored = JSON.parse(readFileSync(join(dataDir, 'auth.json'), 'utf8')) as Record<string, unknown>
  assert.equal(stored.version, 2)
  assert.match(String(stored.password_hash), /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/)
  assert.equal(stored.salt, undefined)
  assert.match(setup.headers.get('set-cookie') || '', /HttpOnly/)
  assert.match(setup.headers.get('set-cookie') || '', /SameSite=Strict/)

  const readsConfig = async (headers: Record<string, string>) =>
    (await fetch(`${baseUrl}/api/config`, { headers })).status
  const setupCookie = cookie(setup)
  assert.equal(await readsConfig({}), 401)
  assert.equal(await readsConfig({ Cookie: setupCookie }), 200)

  const login = await post('/api/auth/login', ACCOUNT)
  assert.equal(login.status, 200)
  const [update, racingLogin] = await Promise.all([
    post(
      '/api/auth/account',
      { username: ACCOUNT.username, current_password: ACCOUNT.password, new_password: NEW_PASSWORD },
      { Cookie: cookie(login) },
    ),
    post('/api/auth/login', ACCOUNT),
  ])
  assert.equal(update.status, 200)
  assert.ok([200, 401].includes(racingLogin.status))
  if (racingLogin.status === 200) assert.equal(await readsConfig({ Cookie: cookie(racingLogin) }), 401)
  session = cookie(update)
  assert.equal(await readsConfig({ Cookie: setupCookie }), 401)
  assert.equal(await readsConfig({ Cookie: session }), 200)
})

test('webhooks need the account, and one about a new series queues a scan', async () => {
  const webhook = async (eventType: string, password?: string) => {
    const credentials = Buffer.from(`${ACCOUNT.username}:${password}`).toString('base64')
    const headers: Record<string, string> = password === undefined ? {} : { Authorization: `Basic ${credentials}` }
    return (await post('/api/webhooks/sonarr', { eventType, series: { id: 42 } }, headers)).status
  }
  assert.equal(await webhook('SeriesAdd'), 401)
  assert.equal(await webhook('SeriesAdd', 'incorrect password'), 401)
  assert.equal(await webhook('Download', NEW_PASSWORD), 204)
  assert.equal(await webhook('SeriesAdd', NEW_PASSWORD), 202)
  const status = await (await fetch(`${baseUrl}/api/status`, { headers: { Cookie: session } })).json()
  assert.deepEqual(status.webhook_scan.sources, ['sonarr'])
  assert.equal(status.webhook_scan.queued, true)
  assert.equal(status.last_run, null)
})

test('a weekly schedule without a day and cancelling when no scan runs are refused', async () => {
  const schedule = {
    enabled: true,
    mode: 'weekly',
    interval_minutes: 60,
    times: ['03:00'],
    weekdays: [],
    timezone: 'UTC',
  }
  const invalid = await post('/api/config', { scan_schedule: schedule }, { Cookie: session })
  assert.equal(invalid.status, 400)
  assert.match(String((await invalid.json()).error), /at least one day/)
  const cancel = await post('/api/scan/cancel', {}, { Cookie: session })
  assert.equal(cancel.status, 409)
})

test('a season match is checked, saved beside the match of its show, and removed on its own', async () => {
  const library_key = 'Sonarr:item10'
  writeFileSync(
    join(dataDir, 'last_results.json'),
    JSON.stringify({
      results: [1, 2].map(season => ({
        key: `Sonarr:10:${season}`,
        library_key,
        arr: 'Sonarr',
        title: 'Anime',
        season,
        releases: [],
      })),
    }),
  )
  const match = async (body: object, headers: Record<string, string> = { Cookie: session }) =>
    (await post('/api/mapping-overrides', { library_key, ...body }, headers)).status
  const rules = () => JSON.parse(readFileSync(join(dataDir, 'user_rules.json'), 'utf8'))
  assert.equal(await match({ season: 2, anilist_ids: [200] }, {}), 401)
  assert.equal(await match({ anilist_id: 100 }), 200)
  assert.equal(await match({ season: 2, anilist_ids: [201, 200] }), 200)
  assert.deepEqual(rules().mappings, { [library_key]: 100 }, 'Season corrections preserve show-level matches')
  assert.deepEqual(rules().season_mappings, { [`${library_key}:2`]: [201, 200] })
  for (const ids of [[], [0], [-1], [1.5], ['200'], [200, 200], Array.from({ length: 21 }, (_, index) => index + 1)])
    assert.equal(await match({ season: 2, anilist_ids: ids }), 400)
  for (const season of [0, -1, 1.5, '2', null]) assert.equal(await match({ season, anilist_ids: [200] }), 400)
  assert.equal(await match({ season: 3, anilist_ids: [200] }), 404)
  assert.equal(await match({ library_key: 'Sonarr:item99', season: 2, anilist_ids: [200] }), 404)
  assert.equal(await match({ season: 2, anilist_ids: null }), 200)
  assert.deepEqual(rules().season_mappings, {})
  assert.deepEqual(
    rules().mappings,
    { [library_key]: 100 },
    'Restoring automatic matching only removes the selected season rule',
  )
})

test('a change that does not say JSON is refused, except a webhook', async () => {
  for (const [method, path] of [
    ['POST', '/api/auth/setup'],
    ['POST', '/api/auth/logout'],
    ['POST', '/api/scan'],
    ['DELETE', '/api/scanned-data'],
  ])
    for (const headers of [{}, { 'Content-Type': 'text/plain' }] as Record<string, string>[]) {
      const response = await fetch(`${baseUrl}${path}`, { method, headers })
      assert.equal(response.status, 415, `${method} ${path}`)
    }
  const charset = await post('/api/scan', {}, { 'Content-Type': 'application/json; charset=utf-8' })
  assert.equal(charset.status, 401)
  const webhook = await fetch(`${baseUrl}/api/webhooks/sonarr`, { method: 'POST', body: '{}' })
  assert.equal(webhook.status, 401)
})

test('malformed request targets return 400 without terminating the server', async () => {
  for (const path of ['//[invalid', 'http://[invalid']) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(baseUrl, { path }, response => {
        response.resume()
        response.once('end', () => resolve(response.statusCode))
      })
      request.once('error', reject)
      request.end()
    })
    assert.equal(status, 400)
    assert.equal((await fetch(baseUrl + '/healthz')).status, 200)
    assert.equal(app.child.exitCode, null)
  }
})

test('large JSON answers are compressed for browsers that accept it, with an exact length', async () => {
  const large = { results: Array.from({ length: 200 }, (_, index) => ({ key: `Sonarr:${index}:1`, title: 'Anime' })) }
  const server = createHttpServer((request, response) =>
    sendJson(response, 200, request.url === '/large' ? large : { ok: true }, { 'X-Extra': 'kept' }),
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  const decoders = { br: brotliDecompressSync, gzip: gunzipSync }
  try {
    for (const [accepted, encoding] of [
      ['br', 'br'],
      ['gzip', 'gzip'],
      ['gzip, deflate, br', 'br'],
      ['br;q=0, gzip', 'gzip'],
    ] as const) {
      const { headers, body } = await rawGet(`${origin}/large`, accepted)
      assert.equal(headers['content-encoding'], encoding)
      assert.equal(headers.vary, 'Accept-Encoding')
      assert.equal(headers['cache-control'], 'no-store')
      assert.equal(headers['x-extra'], 'kept')
      assert.equal(headers['transfer-encoding'], undefined, 'The length is known, so the body is not chunked')
      assert.equal(headers['content-length'], String(body.length))
      assert.deepEqual(JSON.parse(decoders[encoding](body).toString('utf8')), large)
    }
    for (const accepted of ['identity', '']) {
      const plain = await rawGet(`${origin}/large`, accepted)
      assert.equal(plain.headers['content-encoding'], undefined)
      assert.equal(plain.headers['content-length'], String(Buffer.byteLength(JSON.stringify(large))))
      assert.deepEqual(JSON.parse(plain.body.toString('utf8')), large)
    }
    const small = await rawGet(`${origin}/small`, 'br, gzip')
    assert.equal(small.headers['content-encoding'], undefined, 'A short answer is sent as it is')
    assert.equal(small.headers['content-length'], String(small.body.length))
    assert.deepEqual(JSON.parse(small.body.toString('utf8')), { ok: true })
  } finally {
    server.close()
    await once(server, 'close')
  }
})

// Last, because it locks the address every test signs in from.
test('the sign-in limit holds for wrong passwords sent at once', async () => {
  const right = await post('/api/auth/login', { ...ACCOUNT, password: NEW_PASSWORD })
  assert.equal(right.status, 200, 'Mistakes of the tests above no longer count')
  const wrong = { ...ACCOUNT, password: 'definitely incorrect' }
  const failures = await Promise.all(Array.from({ length: 8 }, () => post('/api/auth/login', wrong)))
  assert.deepEqual(failures.map(response => response.status).sort(), [401, 401, 401, 401, 401, 429, 429, 429])
})
