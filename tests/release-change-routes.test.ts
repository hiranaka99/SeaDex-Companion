import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { releaseResultIdentity } from '../shared/release-changes.js'
import type {
  ReleaseChange,
  ReleaseChangeRestore,
  ReleaseChangeReview,
  ResultItem,
  ResultsResponse,
  Status,
} from '../shared/contracts.js'
import { startServer, type ServerProcess } from './support/server-process.js'

let server: ServerProcess
let dataDir = ''
let session = ''

const change = (id: string, detected_at: string): ReleaseChange => ({
  id,
  kind: 'alternative',
  description: `New alternative ${id}`,
  detected_at,
})

/** Saved results for two Sonarr titles, and the unseen changes of the first, as a finished scan leaves them. */
function saveLibrary(changes: ReleaseChange[]): void {
  const titles = ['Sonarr:item1', 'Sonarr:item2'].map((library_key, index) => ({
    key: `Sonarr:${index + 1}:1`,
    library_key,
    arr: 'Sonarr',
    title: `Anime ${index + 1}`,
    season: 1,
    anilist_id: index + 1,
    releases: [],
  }))
  writeFileSync(
    join(dataDir, 'last_results.json'),
    JSON.stringify({ results: titles, last_run: '2026-12-01T12:00:00.000Z' }),
  )
  const key = releaseResultIdentity(titles[0] as unknown as ResultItem)
  writeFileSync(join(dataDir, 'release_changes.json'), JSON.stringify({ [key]: changes }))
}

const get = async <T>(path: string): Promise<T> => {
  const response = await fetch(`${server.baseUrl}${path}`, { headers: { Cookie: session } })
  assert.equal(response.status, 200)
  return (await response.json()) as T
}
const post = async <T>(path: string, body: unknown): Promise<T> => {
  const response = await fetch(`${server.baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: session },
    body: JSON.stringify(body),
  })
  assert.equal(response.status, 200)
  return (await response.json()) as T
}
const unseenIds = async () =>
  (await get<ResultsResponse>('/api/results')).results.map(result => (result.unseen_changes || []).map(c => c.id))

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'seadex-release-change-routes-'))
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

test('marking changes reviewed answers with the results revision the status reports next', async () => {
  saveLibrary([change('first', '2026-12-01T10:00:00.000Z'), change('second', '2026-12-01T11:00:00.000Z')])
  const before = (await get<Status>('/api/status')).results_revision
  const reviewed = await post<ReleaseChangeReview>('/api/release-changes/review', {
    ids: ['first'],
  })
  assert.equal(reviewed.reviewed, 1)
  assert.equal(reviewed.previous_results_revision, before, 'The answer names the revision the review started from')
  assert.notEqual(reviewed.results_revision, before, 'Reviewing a change moves the revision')
  assert.equal((await get<Status>('/api/status')).results_revision, reviewed.results_revision)
  assert.deepEqual(await unseenIds(), [['second'], []])
  assert.equal((await get<ResultsResponse>('/api/results')).results_revision, reviewed.results_revision)
})

test('undoing a review answers with the results revision the status reports next', async () => {
  const first = change('first', '2026-12-01T10:00:00.000Z')
  saveLibrary([change('second', '2026-12-01T11:00:00.000Z')])
  const key = releaseResultIdentity((await get<ResultsResponse>('/api/results')).results[0])
  const before = (await get<Status>('/api/status')).results_revision
  const restored = await post<ReleaseChangeRestore>('/api/release-changes/restore', {
    changes: [{ key, change: first }],
  })
  assert.equal(restored.restored, 1)
  assert.equal(restored.previous_results_revision, before, 'The answer names the revision the undo started from')
  assert.notEqual(restored.results_revision, before, 'Restoring a change moves the revision')
  assert.equal((await get<Status>('/api/status')).results_revision, restored.results_revision)
  assert.deepEqual(await unseenIds(), [['first', 'second'], []], 'The change is back, in the order it was detected')
})

test('a review that finds nothing to mark answers with the unchanged revision', async () => {
  saveLibrary([change('first', '2026-12-01T10:00:00.000Z')])
  const before = (await get<Status>('/api/status')).results_revision
  const reviewed = await post<ReleaseChangeReview>('/api/release-changes/review', {
    ids: ['unknown'],
  })
  assert.deepEqual(
    [reviewed.reviewed, reviewed.previous_results_revision, reviewed.results_revision],
    [0, before, before],
  )
})
