import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { sonarrApiUrl } from '../server/arr-urls.js'
import { DEFAULT_CONFIG, saveConfig } from '../server/config.js'
import { scanRequests } from '../server/http.js'
import { localItems } from '../server/library.js'
import { testIntegration } from '../server/integration-tests.js'

async function sonarr(version = 'v5') {
  const fixture = { version, rootReads: 0, rootAnswered: Promise.resolve(), acceptedKey: '' }
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://fixture')
    const json = (data: unknown) => {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(data))
    }
    if (url.pathname === '/api') {
      fixture.rootReads++
      if (fixture.acceptedKey && request.headers['x-api-key'] !== fixture.acceptedKey)
        return void response.writeHead(401).end()
      return void fixture.rootAnswered.then(() => json({ current: fixture.version, deprecated: [] }))
    }
    const prefix = `/api/${fixture.version}`
    if (!url.pathname.startsWith(`${prefix}/`)) return void response.writeHead(404).end()
    const route = url.pathname.slice(prefix.length)
    if (route === '/system/status') return json({ appName: 'Sonarr', version: '5.0.0' })
    if (route === '/series') return json([{ id: 10, title: 'Example', titleSlug: 'example', seasons: [] }])
    if (route === '/series/10') return json({ id: 10, title: 'Example', titleSlug: 'example', seasons: [] })
    if (route === '/episode' || route === '/episodefile') return json([])
    response.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const config = { ...DEFAULT_CONFIG, sonarr_url: `http://127.0.0.1:${address.port}`, sonarr_key: 'key' }
  return Object.assign(fixture, {
    config,
    [Symbol.asyncDispose]: () =>
      new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve()))),
  })
}

test('scans and connection tests within ten minutes ask a Sonarr for its API root once', async () => {
  await using fixture = await sonarr()
  await localItems(fixture.config)
  await localItems(fixture.config)
  assert.equal(await testIntegration(fixture.config, 'sonarr'), 'Connected to Sonarr 5.0.0')
  assert.equal(fixture.rootReads, 1)
})

test('a Sonarr is asked for its API root again once ten minutes have passed', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await using fixture = await sonarr()
  await localItems(fixture.config)
  t.mock.timers.tick(9 * 60_000)
  await localItems(fixture.config)
  assert.equal(fixture.rootReads, 1)
  t.mock.timers.tick(60_000)
  await localItems(fixture.config)
  assert.equal(fixture.rootReads, 2)
})

test('saving the configuration makes the next caller ask Sonarr for its API root again', async () => {
  await using fixture = await sonarr()
  await localItems(fixture.config)
  saveConfig(fixture.config)
  await localItems(fixture.config)
  assert.equal(fixture.rootReads, 2)
})

test('a Sonarr upgraded past the remembered API version is asked again after it answers HTTP 404', async () => {
  await using fixture = await sonarr('v3')
  await localItems(fixture.config)
  fixture.version = 'v5'
  await assert.rejects(() => localItems(fixture.config), /HTTP 404/)
  await localItems(fixture.config)
  assert.equal(fixture.rootReads, 2)
})

test('Sonarr instances on different addresses are remembered separately', async () => {
  await using first = await sonarr('v3')
  await using second = await sonarr('v5')
  await localItems(first.config)
  await localItems(second.config)
  await localItems(first.config)
  await localItems(second.config)
  assert.deepEqual([first.rootReads, second.rootReads], [1, 1])
  first.version = 'v5'
  await assert.rejects(() => localItems(first.config), /HTTP 404/)
  await localItems(first.config)
  await localItems(second.config)
  assert.deepEqual([first.rootReads, second.rootReads], [2, 1])
})

test('an unsupported Sonarr API version is an error every time it is asked for', async () => {
  await using fixture = await sonarr('v99')
  const connect = () => testIntegration(fixture.config, 'sonarr')
  await assert.rejects(connect, /Unsupported Sonarr API version: v99/)
  await assert.rejects(connect, /Unsupported Sonarr API version: v99/)
  assert.equal(fixture.rootReads, 2)
})

test('a title Sonarr no longer has, read by its ID, leaves the remembered API root as it is', async () => {
  await using fixture = await sonarr()
  await localItems(fixture.config, { sonarrIds: [10] })
  assert.deepEqual(await localItems(fixture.config, { sonarrIds: [99] }), [])
  await localItems(fixture.config, { sonarrIds: [10] })
  assert.equal(fixture.rootReads, 1)
})

test('cancelling one caller leaves a shared API-root lookup to the others', async () => {
  await using fixture = await sonarr()
  let answer!: () => void
  fixture.rootAnswered = new Promise<void>(resolve => (answer = resolve))
  const scan = new AbortController()
  const cancelled = scanRequests.run(scan.signal, () => sonarrApiUrl(fixture.config.sonarr_url, 'key'))
  const other = sonarrApiUrl(fixture.config.sonarr_url, 'key')
  await new Promise(resolve => setTimeout(resolve, 50))
  scan.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  answer()
  assert.equal(await other, `${fixture.config.sonarr_url}/api/v5`)
  assert.equal(fixture.rootReads, 1)
})

test('a connection test with a mistyped API key does not fail a scan that starts beside it', async () => {
  await using fixture = await sonarr()
  fixture.acceptedKey = 'key'
  const typed = { ...fixture.config, sonarr_key: 'mistyped' }
  const [connection, library, sameKey] = await Promise.allSettled([
    testIntegration(typed, 'sonarr'),
    localItems(fixture.config),
    localItems(fixture.config),
  ])
  assert.equal(connection.status, 'rejected')
  assert.deepEqual([library.status, sameKey.status], ['fulfilled', 'fulfilled'], 'The saved key is right')
  assert.equal(fixture.rootReads, 2, 'Callers with the same key share a lookup')
  await localItems(fixture.config)
  assert.equal(fixture.rootReads, 2, 'The failed lookup does not forget the root the other found')
})
