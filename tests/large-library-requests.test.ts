import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, before, test } from 'node:test'
import type { IncomingMessage } from 'node:http'
import { LIBRARY_BODY_BYTES, readJson } from '../server/http-response.js'
import type { Release, ResultsResponse } from '../shared/contracts.js'
import type { DownloadPreflight } from '../shared/download-contracts.js'
import type { ReviewedChange } from '../frontend/src/release-changes.js'
import { planRows } from '../frontend/src/upgrade-plan.js'
import { identityOf } from '../frontend/src/utils.js'
import { releaseResultIdentity } from '../shared/release-changes.js'
import { seasonResult } from './support/results.js'
import { startServer, type ServerProcess } from './support/server-process.js'

const GiB = 1024 ** 3
let server: ServerProcess
let dataDir = ''
let session = ''

const upgradableSeason = (index: number) => {
  const names = Array.from(
    { length: 18 },
    (_, episode) =>
      `[Group] Show ${String(index).padStart(4, '0')} - S01E${episode + 10} (BD 1080p HEVC FLAC) [0A1B2C3D].mkv`,
  )
  const hash = index.toString(16).padStart(40, '0')
  const release: Release = {
    kind: 'best',
    releaseGroup: 'Group',
    tracker: 'Nyaa',
    quality: '1080p',
    tags: [],
    size: 18 * GiB,
    info_hashes: [hash],
    torrent_available: true,
    ...(index % 2 ? { selected_files: names } : {}),
    torrent_files: [{ hash, files: [...names, 'NCOP.mkv'].map(name => ({ name, length: GiB })) }],
  }
  return seasonResult({
    key: `Sonarr:${index}:1`,
    library_key: `Sonarr:item${index}`,
    arr: 'Sonarr',
    title: `Show ${index}`,
    season: 1,
    status: 'upgrade',
    have: ['Old'],
    releases: [release],
  })
}

const post = (path: string, body: unknown) =>
  fetch(`${server.baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: session },
    body: JSON.stringify(body),
  })

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'seadex-large-library-'))
  writeFileSync(
    join(dataDir, 'last_results.json'),
    JSON.stringify({
      results: Array.from({ length: 1500 }, (_, index) => upgradableSeason(index + 1)),
      last_run: '2026-12-01T12:00:00.000Z',
    }),
  )
  server = await startServer({ DATA_DIR: dataDir })
  const setup = await post('/api/auth/setup', { username: 'administrator', password: 'correct horse battery staple' })
  assert.equal(setup.status, 201)
  session = (setup.headers.get('set-cookie') || '').split(';', 1)[0]
})

after(async () => {
  await server?.stop()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

const library = async () =>
  ((await (await fetch(`${server.baseUrl}/api/results`, { headers: { Cookie: session } })).json()) as ResultsResponse)
    .results

test('an upgrade plan holding every upgrade of a large library is reviewed', async () => {
  const selections = (await library()).flatMap(result =>
    planRows(result).map(({ options: [{ index, release }] }) => ({
      key: result.key,
      release: index,
      identity: identityOf(release),
      protocol: 'torrent',
    })),
  )
  assert.equal(selections.length, 1500)
  const review = await post('/api/download_bulk/preflight', { selections, review: 'bulk' })
  const answer = (await review.json()) as DownloadPreflight & { error?: string }
  assert.equal(answer.error, undefined)
  assert.equal(answer.blocked.length + answer.units.flatMap(unit => unit.selections).length, 1500)
})

test('Undo brings back every change that Mark all reviewed marked in a large library', async () => {
  const changes: ReviewedChange[] = (await library()).flatMap(result =>
    [1, 2, 3, 4].map(day => ({
      key: releaseResultIdentity(result),
      change: {
        id: randomUUID(),
        kind: 'updated' as const,
        description: 'Group · Release size changed from 17.9 GiB to 18.0 GiB; Torrent changed',
        detected_at: `2026-11-0${day}T12:00:00.000Z`,
      },
    })),
  )
  const reviewed = await post('/api/release-changes/review', { ids: changes.map(({ change }) => change.id) })
  assert.equal(reviewed.status, 200, 'Marking them reviewed is accepted')
  const restored = await post('/api/release-changes/restore', { changes })
  assert.equal(restored.status, 200)
  assert.equal((await library()).flatMap(result => result.unseen_changes ?? []).length, 6000)
})

test('a request that does not grow with the library is still refused above 1 MiB', async () => {
  const body = () => Readable.from([Buffer.from(JSON.stringify({ text: 'x'.repeat(1024 * 1024) }))]) as IncomingMessage
  await assert.rejects(readJson(body()), /Request body is too large/)
  assert.ok((await readJson(body(), LIBRARY_BODY_BYTES)).text)
})
