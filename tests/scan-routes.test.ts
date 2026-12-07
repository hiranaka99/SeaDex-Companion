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
import { addDownloadRecord, markDownloadRemoved, setDownloadPhase } from '../server/download-store.js'
import { downloadJobs } from '../server/download-jobs.js'
import type { Status } from '../shared/contracts.js'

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

async function seedTwoTitles() {
  await seedResults([
    seasonResult({ arr: 'Sonarr', library_key: 'Sonarr:item1', title: 'One', season: 1 }),
    seasonResult({ arr: 'Sonarr', library_key: 'Sonarr:item2', title: 'Two', season: 1 }),
  ])
}

test('a manual scan request naming a library key scans only that title', async () => {
  await seedTwoTitles()
  const answer = await postScan({ library_key: 'Sonarr:item2' })
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.started, [{ trigger: 'manual', scope: { sonarrIds: [2] } }])
})

test('a manual scan request without a library key scans the whole library', async () => {
  await seedTwoTitles()
  for (const body of [undefined, {}]) {
    const answer = await postScan(body)
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.started, [{ trigger: 'manual', scope: {} }])
  }
})

test('a malformed or unknown library key is refused and starts no scan', async () => {
  await seedTwoTitles()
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

/** What the status route answers now. */
async function getStatus(): Promise<Status> {
  let body: Status | undefined
  const response = {
    writeHead: () => {},
    end: (data: Buffer) => {
      body = JSON.parse(data.toString('utf8')) as Status
    },
  } as unknown as ServerResponse
  const url = new URL('http://companion.test/api/status')
  await routeTable(createScanRoutes())
    .match('GET', url.pathname)!
    .route.handle({ request: Readable.from([]) as never, response, url, params: [] })
  return body!
}

test('the status reports how many downloads are active, a revision of the ledger, and one of finished downloads', async () => {
  const before = await getStatus()
  assert.equal(typeof before.active_downloads?.count, 'number')
  const record = addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint: 'status-test',
    state: 'accepted',
    source_hash: 'e'.repeat(40),
    category: 'anime',
  })
  try {
    const sent = await getStatus()
    assert.equal(sent.active_downloads?.count, before.active_downloads!.count + 1, 'a sent download is active')
    assert.notEqual(sent.active_downloads?.revision, before.active_downloads?.revision)
    assert.equal(sent.active_downloads?.finished, before.active_downloads?.finished, 'sending finishes nothing')
    setDownloadPhase(record.id, 'downloading')
    const downloading = await getStatus()
    assert.equal(downloading.active_downloads?.count, before.active_downloads!.count + 1)
    assert.equal(
      downloading.active_downloads?.finished,
      sent.active_downloads?.finished,
      'a phase change finishes nothing',
    )
    setDownloadPhase(record.id, 'complete')
    const complete = await getStatus()
    assert.equal(complete.active_downloads?.count, before.active_downloads!.count, 'a finished download is not active')
    assert.notEqual(complete.active_downloads?.revision, downloading.active_downloads?.revision)
    assert.notEqual(complete.active_downloads?.finished, downloading.active_downloads?.finished, 'completing finishes')
    setDownloadPhase(record.id, 'seeding')
    const seeding = await getStatus()
    assert.equal(seeding.active_downloads?.finished, complete.active_downloads?.finished, 'seeding stays finished')
    markDownloadRemoved(record.id)
    const removed = await getStatus()
    assert.notEqual(removed.active_downloads?.revision, complete.active_downloads?.revision)
    assert.notEqual(removed.active_downloads?.finished, seeding.active_downloads?.finished, 'removing finishes')
  } finally {
    markDownloadRemoved(record.id)
  }
})

test('the status names the bulk download job while it runs, and no job once it finished', async () => {
  downloadJobs.restore()
  assert.equal((await getStatus()).active_download_job_id, null)
  const job = downloadJobs.begin(
    [{ key: 'show-1', release: 0 }],
    [
      {
        unit_id: 'torrent:status',
        protocol: 'torrent',
        source_hash: 'f'.repeat(40),
        label: 'Show',
        selections: [{ key: 'show-1', release: 0 }],
      },
    ],
  )
  try {
    assert.equal((await getStatus()).active_download_job_id, job.id)
  } finally {
    downloadJobs.finish(job.id)
  }
  assert.equal((await getStatus()).active_download_job_id, null)
})
