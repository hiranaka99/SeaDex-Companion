import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { HttpError } from '../server/http-error.js'
import { routeTable } from '../server/router.js'
import { createScanRoutes } from '../server/scan-routes.js'
import { getState, setState } from '../server/scan-state.js'
import type { ScanScope, ScanTrigger } from '../server/types.js'
import { seasonResult, seedResults } from './support/results.js'

/** Posts a manual scan request with `body` to the scan route, and returns what it answered and every scan it started. */
async function postScan(body?: unknown) {
  const started: { trigger: ScanTrigger; scope: ScanScope }[] = []
  const routes = createScanRoutes(async (_config, trigger, scope) => {
    started.push({ trigger, scope })
  })
  const answer: { status: number; body?: unknown; error?: HttpError; running?: boolean } = { status: 0 }
  const response = {
    writeHead: (status: number) => {
      answer.status = status
    },
    end: (data: Buffer) => {
      answer.body = JSON.parse(data.toString('utf8'))
    },
  } as unknown as ServerResponse
  const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  const url = new URL('http://companion.test/api/scan')
  const before = getState()
  try {
    await routeTable(routes)
      .match('POST', url.pathname)!
      .route.handle({ request: request as never, response, url, params: [] })
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    answer.error = error
    answer.running = getState().running
  } finally {
    setState(before)
  }
  return { ...answer, started }
}

function seedTwoTitles() {
  seedResults([
    seasonResult({ arr: 'Sonarr', library_key: 'Sonarr:item1', title: 'One', season: 1 }),
    seasonResult({ arr: 'Sonarr', library_key: 'Sonarr:item2', title: 'Two', season: 1 }),
  ])
}

test('a manual scan request naming a library key scans only that title', async () => {
  seedTwoTitles()
  const answer = await postScan({ library_key: 'Sonarr:item2' })
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.started, [{ trigger: 'manual', scope: { sonarrIds: [2] } }])
})

test('a manual scan request without a library key scans the whole library', async () => {
  seedTwoTitles()
  for (const body of [undefined, {}]) {
    const answer = await postScan(body)
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.started, [{ trigger: 'manual', scope: {} }])
  }
})

test('a malformed or unknown library key is refused and starts no scan', async () => {
  seedTwoTitles()
  for (const [libraryKey, status] of [
    ['nonsense', 400],
    [42, 400],
    ['Sonarr:item99', 404],
    ['Sonarr@gone:item2', 404],
  ] as const) {
    const answer = await postScan({ library_key: libraryKey })
    assert.equal(answer.error?.status, status, `${libraryKey} is refused with ${status}`)
    assert.match(answer.error?.message ?? '', /library key/i)
    assert.deepEqual(answer.started, [], `${libraryKey} starts no scan`)
    assert.equal(answer.running, false)
  }
})
