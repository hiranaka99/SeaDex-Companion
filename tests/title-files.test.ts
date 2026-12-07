import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { Release, ResultsResponse, TitleFiles } from '../shared/contracts.js'
import { startServer, type ServerProcess } from './support/server-process.js'

// The title file manifest: every season of one library title, with the complete file lists Release details inspect.

let server: ServerProcess
let dataDir = ''
let session = ''

const hash = (letter: string) => letter.repeat(40)

/** A release listing a torrent of `episodes` files, of which the given ones are selected, and a bundled special. */
const listed = (group: string, letter: string, selected: string[] = []): Release => ({
  kind: 'best',
  releaseGroup: group,
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 300,
  info_hashes: [hash(letter)],
  torrent_available: true,
  ...(selected.length ? { selected_files: selected } : {}),
  bundled_specials: [{ episode: 1, title: 'Recap', file: `${group} - S00E01.mkv` }],
  torrent_files: [
    {
      hash: hash(letter),
      files: [
        { name: `${group} - 01.mkv`, length: 100 },
        { name: `${group} - 02.mkv`, length: 100 },
        { name: `${group} - S00E01.mkv`, length: 100 },
      ],
    },
  ],
})

/** A release only a private tracker lists, identified by its file list. */
const privateRelease: Release = {
  kind: 'alt',
  releaseGroup: 'Private',
  tracker: 'AB',
  quality: '1080p',
  tags: [],
  size: 500,
  info_hashes: [],
  torrent_available: false,
  private_sources: [
    { id: `files:${hash('c')}`, page: 'https://tracker.test/1', files: [{ name: 'Private - 01.mkv', length: 500 }] },
  ],
}

/** Saved results for two titles, as a finished scan writes them: the first with two seasons. */
function saveResults(firstSeasons: Release[][], other: Release[] = [listed('Other', 'd')]): void {
  const season = (libraryKey: string, number: number, releases: Release[]) => ({
    key: `${libraryKey}:${number}`,
    library_key: libraryKey,
    arr: 'Sonarr',
    title: libraryKey,
    season: number,
    releases,
  })
  writeFileSync(
    join(dataDir, 'last_results.json'),
    JSON.stringify({
      results: [
        ...firstSeasons.map((releases, index) => season('Sonarr:item10', index + 1, releases)),
        season('Sonarr:item20', 1, other),
      ],
      last_run: '2026-12-01T12:00:00.000Z',
    }),
  )
}

const files = (libraryKey: string, headers: Record<string, string> = {}) =>
  fetch(`${server.baseUrl}/api/titles/${encodeURIComponent(libraryKey)}/files`, {
    headers: { Cookie: session, ...headers },
  })

const results = async (): Promise<ResultsResponse> =>
  (await fetch(`${server.baseUrl}/api/results`, { headers: { Cookie: session } })).json()

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'seadex-title-files-'))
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

test("a title's manifest holds every season's complete file lists, exactly as the scan saved them", async () => {
  const saved = [[listed('Alpha', 'a', ['Alpha - 02.mkv']), privateRelease], [listed('Beta', 'b')]]
  saveResults(saved)
  const response = await files('Sonarr:item10')
  assert.equal(response.status, 200)
  const manifest = (await response.json()) as TitleFiles
  const current = await results()
  const seasons = saved.map(releases => ({ releases }))

  assert.equal(manifest.library_key, 'Sonarr:item10')
  assert.equal(manifest.results_revision, current.results_revision)
  assert.deepEqual(
    manifest.seasons.map(season => season.key),
    ['Sonarr:item10:1', 'Sonarr:item10:2'],
    'Every season of the title, and no other title',
  )
  for (const [at, season] of seasons.entries()) {
    assert.deepEqual(
      manifest.seasons[at].releases.map(release => ({
        selected_files: release.selected_files,
        bundled_specials: release.bundled_specials,
        torrent_files: release.torrent_files,
        private_sources: release.private_sources,
      })),
      season.releases.map(release => ({
        selected_files: release.selected_files,
        bundled_specials: release.bundled_specials,
        torrent_files: release.torrent_files,
        private_sources: release.private_sources,
      })),
    )
  }
  assert.deepEqual(manifest.seasons[0].releases[0].selected_files, ['Alpha - 02.mkv'])
  assert.deepEqual(manifest.seasons[0].releases[1].private_sources?.[0].files, [
    { name: 'Private - 01.mkv', length: 500 },
  ])
  assert.equal(manifest.seasons[1].releases[0].torrent_files?.[0].files.length, 3)
})

test('the library results name no file a manifest lists beyond the season scope, and no search title', async () => {
  saveResults([[listed('Alpha', 'a', ['Alpha - 02.mkv']), privateRelease], [listed('Beta', 'b')]])
  const response = await fetch(`${server.baseUrl}/api/results`, { headers: { Cookie: session } })
  const text = await response.text()
  assert.doesNotMatch(text, /"files":|search_titles/)
  const [first, second] = (JSON.parse(text) as ResultsResponse).results
  // The season scope's one file, and the whole torrent's summary.
  assert.deepEqual(first.releases[0].torrent_files, [
    {
      hash: hash('a'),
      total_bytes: 300,
      file_count: 3,
      scope_files: [{ name: 'Alpha - 02.mkv', length: 100 }],
    },
  ])
  assert.deepEqual(first.releases[1].private_sources, [
    { id: `files:${hash('c')}`, page: 'https://tracker.test/1', total_bytes: 500, file_count: 1 },
  ])
  // A release taken whole names none of its files.
  assert.deepEqual(second.releases[0].torrent_files, [{ hash: hash('b'), total_bytes: 300, file_count: 3 }])
  const manifest = (await (await files('Sonarr:item10')).json()) as TitleFiles
  assert.equal(manifest.seasons[0].releases[0].torrent_files?.[0].files.length, 3)
})

test('the manifest carries a weak ETag of the results revision, and a browser holding it gets 304', async () => {
  saveResults([[listed('Alpha', 'a')]])
  const response = await files('Sonarr:item10')
  assert.equal(response.status, 200)
  const tag = response.headers.get('etag') || ''
  assert.match(tag, /^W\/"[^"]+"$/)
  assert.equal(response.headers.get('cache-control'), 'private, no-cache')

  const unchanged = await files('Sonarr:item10', { 'If-None-Match': tag })
  assert.equal(unchanged.status, 304)
  assert.equal(unchanged.headers.get('etag'), tag)
  assert.equal(unchanged.headers.get('cache-control'), 'private, no-cache')
  assert.equal((await unchanged.arrayBuffer()).byteLength, 0)

  const stale = await files('Sonarr:item10', { 'If-None-Match': 'W/"stale"' })
  assert.equal(stale.status, 200)
  assert.equal(stale.headers.get('etag'), tag)
})

test("a new results revision gives the manifest a new tag: a scan's results, an ignore rule, a review", async () => {
  saveResults([[listed('Alpha', 'a')]])
  let tag = (await files('Sonarr:item10')).headers.get('etag')!
  /** The manifest a browser holding the previous tag receives, under a new tag. */
  const changed = async () => {
    const response = await files('Sonarr:item10', { 'If-None-Match': tag })
    assert.equal(response.status, 200)
    assert.notEqual(response.headers.get('etag'), tag)
    tag = response.headers.get('etag')!
    return (await response.json()) as TitleFiles
  }

  saveResults([[listed('Alpha', 'a')], [listed('Beta', 'b')]])
  assert.equal((await changed()).seasons.length, 2, "A finished scan's results replace the manifest")

  const ignore = await fetch(`${server.baseUrl}/api/exclusions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: session },
    body: JSON.stringify({ library_key: 'Sonarr:item10', season: 2, excluded: true }),
  })
  assert.equal(ignore.status, 200)
  await changed()

  const change = {
    id: 'observed-change',
    kind: 'alternative',
    description: 'New alternative: Group B',
    detected_at: '2026-11-04T12:00:00.000Z',
  }
  writeFileSync(
    join(dataDir, 'release_changes.json'),
    JSON.stringify({ [JSON.stringify(['Sonarr:item10', 1])]: [change] }),
  )
  await changed()
  const review = await fetch(`${server.baseUrl}/api/release-changes/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: session },
    body: JSON.stringify({ ids: [change.id] }),
  })
  assert.equal((await review.json()).reviewed, 1)
  await changed()
})

test('a library key no title has is not found', async () => {
  saveResults([[listed('Alpha', 'a')]])
  for (const key of ['Sonarr:item99', 'Sonarr:item1', '']) {
    const response = await files(key)
    assert.equal(response.status, 404, `"${key}" names no title`)
    assert.equal(response.headers.get('etag'), null)
  }
})

test('a request without a valid session is refused before its tag is compared', async () => {
  saveResults([[listed('Alpha', 'a')]])
  const tag = (await files('Sonarr:item10')).headers.get('etag')!
  for (const cookie of ['', 'seadex_session=forged']) {
    const response = await fetch(`${server.baseUrl}/api/titles/${encodeURIComponent('Sonarr:item10')}/files`, {
      headers: { 'If-None-Match': tag, ...(cookie ? { Cookie: cookie } : {}) },
    })
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('etag'), null)
  }
  const unknown = await fetch(`${server.baseUrl}/api/titles/${encodeURIComponent('Sonarr:item99')}/files`)
  assert.equal(unknown.status, 401, 'An unknown title is not revealed without a session')
})
