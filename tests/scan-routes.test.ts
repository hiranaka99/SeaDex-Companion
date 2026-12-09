import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import type * as NodeFs from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { HttpError } from '../server/http-error.js'
import { routeTable } from '../server/router.js'
import { createScanRoutes } from '../server/scan-routes.js'
import { createScanCoordinator, scanCoordinator } from '../server/scan-coordinator.js'
import type { ScanScope, ScanTrigger } from '../server/types.js'
import { seasonResult, seedResults } from './support/results.js'
import { addDownloadRecord, markDownloadRemoved, setDownloadPhase } from '../server/download-store.js'
import { downloadJobs } from '../server/download-jobs.js'
import type { Status } from '../shared/contracts.js'
import { loadConfig } from '../server/config.js'
import { saveSettings } from '../server/config-service.js'
import { commitResults } from '../server/current-results.js'
import { RELEASE_CHANGES_FILE, RESULTS_FILE, USER_RULES_FILE } from '../server/paths.js'
import { assessmentSignature, librarySignature } from '../server/scan.js'
import { setExclusion } from '../server/user-rules.js'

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
  createScanCoordinator()
  try {
    await routeTable(routes)
      .match('POST', url.pathname)!
      .route.handle({ request: request as never, response, url, params: [] })
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    answer.error = error
    answer.running = scanCoordinator().statusFields().running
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

/** The settings signatures a scan under the configuration as saved now records with its results. */
function currentSignatures() {
  const config = loadConfig()
  return { assessment: assessmentSignature(config), library: librarySignature(config) }
}

test('the status reads the last run and stale settings from a saved results file without parsing its results', async () => {
  for (const [settings, changed] of [
    [currentSignatures(), false],
    [{ assessment: 'settings of an older version' }, true],
  ] as const) {
    await commitResults(
      [seasonResult({ library_key: 'Sonarr:item1', season: 1 })],
      '2026-03-04T05:06:07.000Z',
      settings,
    )
    const text = readFileSync(RESULTS_FILE, 'utf8')
    const results = text.indexOf('"results":[')
    assert.ok(text.indexOf('"last_run"') < results, 'The last run and settings are saved ahead of the results')
    // As if left by an earlier process, with results no reader can parse: reading them would lose the last run.
    rmSync(RESULTS_FILE)
    writeFileSync(RESULTS_FILE, `${text.slice(0, results)}"results":[{"not json`)
    const status = await getStatus()
    assert.equal(status.last_run, '2026-03-04T05:06:07.000Z')
    assert.equal(status.settings_changed, changed)
  }
  await seedResults([])
})

test('the status reads the head of a pretty-printed results file without parsing its results', async () => {
  // Clearing scanned data writes the file indented, one key per line. Results no reader can parse prove the head
  // alone answered.
  rmSync(RESULTS_FILE, { force: true })
  writeFileSync(
    RESULTS_FILE,
    '{\n  "last_run": "2026-08-09T10:11:12.000Z",\n  "count": 1,\n  "settings": {\n    "assessment": "settings of an older version"\n  },\n  "results": [{"not json',
  )
  const status = await getStatus()
  assert.equal(status.last_run, '2026-08-09T10:11:12.000Z')
  assert.equal(status.settings_changed, true)
  await seedResults([])
})

test('the status reads a results file saved with its results ahead of the last run', async () => {
  const season = seasonResult({ library_key: 'Sonarr:item1', season: 1 })
  rmSync(RESULTS_FILE, { force: true })
  writeFileSync(RESULTS_FILE, JSON.stringify({ results: [season], last_run: '2025-12-31T00:00:00.000Z' }))
  const status = await getStatus()
  assert.equal(status.last_run, '2025-12-31T00:00:00.000Z')
  assert.equal(status.settings_changed, true, 'Results saved without settings predate the settings now saved')
  await seedResults([])
})

test('the status reports no last run and nothing to refresh before the first scan, and the scan once it commits', async () => {
  rmSync(RESULTS_FILE, { force: true })
  const cold = await getStatus()
  assert.equal(cold.last_run, null)
  assert.equal(cold.settings_changed, false)
  assert.equal(typeof cold.results_revision, 'string')
  await commitResults([seasonResult({ library_key: 'Sonarr:item1', season: 1 })], '2026-05-06T07:08:09.000Z', {
    assessment: 'settings of an older version',
  })
  const scanned = await getStatus()
  assert.equal(scanned.last_run, '2026-05-06T07:08:09.000Z')
  assert.equal(scanned.settings_changed, true)
  assert.notEqual(scanned.results_revision, cold.results_revision)
  await seedResults([])
})

test('the status follows rule and release-change edits, settings saves, and results replaced outside the app', async () => {
  const config = loadConfig()
  try {
    const season = seasonResult({ library_key: 'Sonarr:item1', season: 1 })
    await commitResults([season], '2026-06-01T00:00:00.000Z', currentSignatures())
    const before = await getStatus()
    assert.equal(before.settings_changed, false)

    await setExclusion('Sonarr:item1', 1, '', true)
    const ruled = await getStatus()
    assert.notEqual(ruled.results_revision, before.results_revision, 'An ignore rule changes what readers see')
    assert.equal(ruled.last_run, '2026-06-01T00:00:00.000Z')
    assert.equal(ruled.settings_changed, false)

    writeFileSync(RELEASE_CHANGES_FILE, JSON.stringify({}))
    const reviewed = await getStatus()
    assert.notEqual(reviewed.results_revision, ruled.results_revision, 'Release changes edited move the revision')
    assert.equal(reviewed.settings_changed, false)

    saveSettings({ tracker_mode: config.tracker_mode === 'public' ? 'all' : 'public' })
    const saved = await getStatus()
    assert.equal(saved.settings_changed, true, 'Results computed under other settings are stale')
    assert.equal(saved.results_revision, reviewed.results_revision)

    // Another process replaces the results with ones computed under the settings now saved.
    const replaced = JSON.parse(readFileSync(RESULTS_FILE, 'utf8')) as Record<string, unknown>
    rmSync(RESULTS_FILE)
    writeFileSync(
      RESULTS_FILE,
      JSON.stringify({ ...replaced, last_run: '2026-07-01T00:00:00.000Z', settings: currentSignatures() }),
    )
    const outside = await getStatus()
    assert.equal(outside.last_run, '2026-07-01T00:00:00.000Z')
    assert.equal(outside.settings_changed, false)
    assert.notEqual(outside.results_revision, saved.results_revision)
  } finally {
    saveSettings({ tracker_mode: config.tracker_mode })
    await setExclusion('Sonarr:item1', 1, '', false)
    rmSync(RELEASE_CHANGES_FILE, { force: true })
    await seedResults([])
  }
})

test('a status request stamps absent rule and release-change files without throwing', async () => {
  rmSync(USER_RULES_FILE, { force: true })
  rmSync(RELEASE_CHANGES_FILE, { force: true })
  // Every stat the server makes, recorded when it throws: an absent file must not cost an exception.
  const fs = createRequire(import.meta.url)('node:fs') as typeof NodeFs
  const stat = fs.statSync
  const thrown: string[] = []
  fs.statSync = ((file: string, options?: object) => {
    try {
      return stat(file, options)
    } catch (error) {
      thrown.push(String(file))
      throw error
    }
  }) as typeof fs.statSync
  syncBuiltinESMExports()
  try {
    const status = await getStatus()
    assert.equal(typeof status.results_revision, 'string')
  } finally {
    fs.statSync = stat
    syncBuiltinESMExports()
  }
  assert.deepEqual(thrown, [])
})
