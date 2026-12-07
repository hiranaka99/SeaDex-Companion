import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { test } from 'node:test'
import type { LibraryRelease, LibraryResult, Release, ResultItem } from '../shared/contracts.js'
import { libraryTitles, libraryUpgradeSummary } from '../frontend/src/library-view.js'
import { groupResults } from '../frontend/src/utils.js'
import { seasonResult, seedResults, type SeasonFields } from './support/results.js'
import { currentResults } from '../server/current-results.js'
import { libraryRoutes } from '../server/library-routes.js'
import { RESULTS_FILE } from '../server/paths.js'
import { routeTable } from '../server/router.js'
import { libraryRelease, libraryResult } from '../server/results-view.js'
import { estimateDownloads } from '../shared/download-estimate.js'
import { planTorrents } from '../shared/download-plan.js'
import { releaseIdentity } from '../shared/releases.js'
import { wholeRelease, wholeReleaseIdentity } from '../shared/split-season.js'

const a = 'a'.repeat(40)

const base: Release = {
  kind: 'best',
  releaseGroup: 'Group',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 0,
  info_hashes: [],
  torrent_available: false,
}

test('every listed torrent and private source carries its whole byte total and file count', () => {
  const summarized = libraryRelease({
    ...base,
    info_hashes: [a],
    torrent_available: true,
    torrent_files: [
      {
        hash: a,
        files: [
          { name: 'Show - 01.mkv', length: 1000 },
          { name: 'Show - 02.mkv', length: 1200 },
          { name: 'extra.txt', length: 7 },
        ],
      },
    ],
    private_sources: [{ id: 'files:' + 'c'.repeat(40), files: [{ name: 'Show - 01.mkv', length: 900 }] }],
  })
  assert.deepEqual(
    summarized.torrent_files!.map(({ total_bytes, file_count }) => ({ total_bytes, file_count })),
    [{ total_bytes: 2207, file_count: 3 }],
  )
  assert.deepEqual(
    summarized.private_sources!.map(({ total_bytes, file_count }) => ({ total_bytes, file_count })),
    [{ total_bytes: 900, file_count: 1 }],
  )
})

test('a torrent whose metadata has a missing or invalid size leaves its total unknown', () => {
  const summarized = libraryRelease({
    ...base,
    info_hashes: [a],
    torrent_available: true,
    torrent_files: [
      {
        hash: a,
        files: [
          { name: 'Show - 01.mkv', length: 1000 },
          { name: 'Show - 02.mkv', length: -1 },
        ],
      },
      { hash: 'b'.repeat(40), files: [{ name: 'Show - 03.mkv', length: 1.5 }] },
    ],
  })
  assert.deepEqual(
    summarized.torrent_files!.map(({ total_bytes, file_count }) => ({ total_bytes, file_count })),
    [
      { total_bytes: null, file_count: 2 },
      { total_bytes: null, file_count: 1 },
    ],
  )
})

test('a file without a name leaves the torrent sized but unestimated, as with every file listed', () => {
  const unnamed: Release = {
    ...base,
    size: 50,
    info_hashes: [a],
    torrent_available: true,
    torrent_files: [
      {
        hash: a,
        files: [
          { name: '', length: 10 },
          { name: 'Show - 01.mkv', length: 30 },
        ],
      },
    ],
  }
  const [torrent] = libraryRelease(unnamed).torrent_files!
  assert.deepEqual([torrent.total_bytes, torrent.file_count], [40, 2])
  // The whole release is sized from its files' sizes alone; the download estimate still needs each file named.
  assert.equal(wholeRelease(unnamed).size, 40)
  assert.equal(estimateDownloads([{ release: unnamed, category: '' }]).approximate_torrents, 1)
  assertParity([unnamed])
})

// ── Parity: a release reduced to its summaries and its season scope's files estimates as the full release does ──

const b = 'b'.repeat(40)
const GiB = 1024 ** 3

/** A three-season batch: each season's two episodes, and an extra no season scope takes. */
const batchFiles = [1, 2, 3].flatMap(season => [
  { name: `Batch/Show S0${season}E01.mkv`, length: season * GiB },
  { name: `Batch/Show S0${season}E02.mkv`, length: season * GiB + 1 },
])
const batch = (season: number, changes: Partial<Release> = {}): Release => ({
  ...base,
  size: 2 * season * GiB + 1,
  info_hashes: [b],
  torrent_available: true,
  selected_files: batchFiles.filter(file => file.name.includes(`S0${season}`)).map(file => file.name),
  torrent_files: [{ hash: b, files: [...batchFiles, { name: 'Batch/NCOP.mkv', length: 5 }] }],
  ...changes,
})

/** What the browser is given (`libraryRelease`): the release's summaries, and only the files of its season scope. */
const reduced = (release: Release): LibraryRelease => libraryRelease(release)

/** The plan without the release objects it points back to, which differ between a full and a reduced release. */
const planOf = (selections: { release: Release | LibraryRelease; category: string; label?: string }[]) =>
  planTorrents(selections).map(({ releases: _releases, ...torrent }) => torrent)

/** Every estimator the browser runs gives the reduced releases exactly what it gives the full ones. */
function assertParity(releases: Release[]): void {
  const slim = releases.map(reduced)
  const selections = (list: (Release | LibraryRelease)[]) =>
    list.map((release, index) => ({ release, category: 'anime', label: `row ${index}` }))
  assert.deepEqual(estimateDownloads(selections(slim)), estimateDownloads(selections(releases)))
  assert.deepEqual(planOf(selections(slim)), planOf(selections(releases)))
  releases.forEach((release, index) => {
    const one = slim[index]
    assert.deepEqual(
      estimateDownloads([{ release: one, category: '' }]),
      estimateDownloads([{ release, category: '' }]),
    )
    assert.equal(releaseIdentity(one), releaseIdentity(release))
    assert.equal(wholeReleaseIdentity(one), wholeReleaseIdentity(release))
    assert.equal(wholeRelease(one).size, wholeRelease(release).size)
    assert.deepEqual(
      estimateDownloads([{ release: wholeRelease(one), category: '' }]),
      estimateDownloads([{ release: wholeRelease(release), category: '' }]),
    )
  })
}

test("a season-scoped batch keeps only its season's files, and estimates as the full batch does", () => {
  const slim = reduced(batch(2))
  assert.deepEqual(
    slim.torrent_files!.map(catalog => ({ ...catalog, scope_files: catalog.scope_files?.map(file => file.name) })),
    [
      {
        hash: b,
        scope_files: ['Batch/Show S02E01.mkv', 'Batch/Show S02E02.mkv'],
        total_bytes: 12 * GiB + 3 + 5,
        file_count: 7,
      },
    ],
  )
  assertParity([batch(1)])
  assertParity([batch(2)])
  assert.equal(wholeRelease(slim).size, 12 * GiB + 8)
})

test('split seasons fetching files of one torrent unite their scopes, and a whole request still wins', () => {
  assertParity([batch(1), batch(3)])
  assert.equal(
    estimateDownloads([batch(1), batch(3)].map(reduced).map(release => ({ release, category: '' }))).new_bytes,
    8 * GiB + 2,
  )
  const whole = { ...batch(2), selected_files: undefined }
  assertParity([batch(1), whole, batch(3)])
  assert.equal(
    estimateDownloads([batch(1), whole].map(reduced).map(release => ({ release, category: '' }))).new_bytes,
    12 * GiB + 8,
  )
})

test("another season's file without a valid size leaves the torrent's whole size unknown, as with every file listed", () => {
  const broken = (season: number) =>
    batch(season, {
      size: 0,
      torrent_files: [{ hash: b, files: [...batchFiles, { name: 'Batch/NCOP.mkv', length: -1 }] }],
    })
  assertParity([broken(1)])
  assertParity([broken(1), { ...broken(2), selected_files: undefined }])
  const slim = reduced(broken(1))
  assert.equal(estimateDownloads([{ release: slim, category: '' }]).unknown_torrents, 1)
  assert.equal(wholeRelease(slim).size, 0)
})

const c = 'c'.repeat(40)
const d = 'd'.repeat(40)

test('a release of several torrents sizes each torrent from its own summary and scope', () => {
  const cour = (first: number) =>
    [0, 1, 2].map(offset => ({ name: `Show - ${first + offset}.mkv`, length: 100 + first + offset }))
  const multi = (changes: Partial<Release> = {}): Release => ({
    ...base,
    size: 1000,
    info_hashes: [c, d],
    torrent_available: true,
    torrent_files: [
      { hash: c, files: cour(1) },
      { hash: d, files: cour(4) },
    ],
    ...changes,
  })
  const scoped = multi({ selected_files: ['Show - 3.mkv', 'Show - 4.mkv'] })
  assertParity([multi()])
  assertParity([scoped])
  assertParity([scoped, multi({ selected_files: ['Show - 6.mkv'] })])
  assert.deepEqual(
    estimateDownloads([{ release: reduced(scoped), category: '' }]).torrents.map(torrent => [
      torrent.hash,
      torrent.bytes,
    ]),
    [
      [c, 103],
      [d, 104],
    ],
  )
  assert.equal(wholeRelease(reduced(scoped)).size, 101 + 102 + 103 + 104 + 105 + 106)
})

test('a private-tracker release has the same whole release and identities from its sources’ summaries', () => {
  const sourceFiles = (season: number) =>
    [1, 2].map(episode => ({ name: `Show S0${season}E0${episode}.mkv`, length: 10 * season + episode }))
  const privateBatch = (season: number): Release => ({
    ...base,
    tracker: 'AB',
    size: 40,
    selected_files: sourceFiles(season).map(file => file.name),
    private_sources: [
      { id: 'files:' + 'e'.repeat(40), files: sourceFiles(1) },
      { id: 'files:' + 'f'.repeat(40), files: sourceFiles(2) },
    ],
  })
  assertParity([privateBatch(1)])
  assertParity([privateBatch(1), privateBatch(2)])
  assert.deepEqual(
    reduced(privateBatch(2)).private_sources!.map(source => source.scope_files?.length),
    [0, 2],
  )
  assert.equal(wholeRelease(reduced(privateBatch(2))).size, 11 + 12 + 21 + 22)
})

test('a release saved before torrent file lists were recorded keeps its approximate size', () => {
  const legacy = (changes: Partial<Release> = {}): Release => ({
    ...base,
    size: 3000,
    info_hashes: [c],
    torrent_available: true,
    ...changes,
  })
  assertParity([legacy()])
  assertParity([legacy(), legacy()])
  assertParity([legacy({ selected_files: ['Show - 01.mkv'] }), legacy({ selected_files: ['Show - 02.mkv'] })])
  const estimate = estimateDownloads([{ release: reduced(legacy()), category: '' }])
  assert.equal(estimate.new_bytes, 3000)
  assert.equal(estimate.approximate_torrents, 1)
})

test('the library upgrade summary unites the scopes of titles and split seasons sharing a torrent, as with every file listed', () => {
  const title = (name: string, season: number, release: Release, changes: SeasonFields = {}): ResultItem =>
    seasonResult({
      key: `Sonarr:${name}:${season}`,
      group_id: name.charCodeAt(0),
      arr: 'Sonarr',
      title: name,
      season,
      status: 'upgrade',
      have: ['Old group'],
      local_size: 1,
      best_group: 'Group',
      best_size: release.size,
      releases: [release],
      ...changes,
    })
  const results = [
    // One title's split seasons fetch two seasons' files of the batch; another title fetches the third.
    title('One', 1, batch(1), { split_seasons: [1, 2] }),
    title('One', 2, batch(2), { split_seasons: [1, 2] }),
    title('Two', 1, batch(3)),
    title('Three', 1, { ...batch(1), info_hashes: [c], torrent_files: [{ hash: c, files: batchFiles }] }),
  ]
  const summary = (list: LibraryResult[]) => libraryUpgradeSummary(libraryTitles(groupResults(list)))
  const slim = results.map(result => ({ ...result, releases: result.releases.map(reduced) }))
  // The browser held every file list before the library results were slimmed; it summed the same.
  assert.deepEqual(summary(slim), summary(results as unknown as LibraryResult[]))
  assert.deepEqual(summary(slim).download, { bytes: 12 * GiB + 3 + (2 * GiB + 1), unknown: 0 })
})

test('a result saved before results named their library title keeps every file named, as it has no manifest', () => {
  const titled = libraryResult(seasonResult({ key: 'Sonarr:1:2', library_key: 'Sonarr:1', releases: [batch(2)] }))
  const saved = libraryResult(
    seasonResult({ key: 'Sonarr:1:2', releases: [batch(2), { ...batch(2), selected_files: undefined }] }),
  )
  assert.equal(titled.releases[0].torrent_files![0].scope_files?.length, 2)
  assert.deepEqual(
    saved.releases.map(release => release.torrent_files![0].scope_files),
    [batch(2).torrent_files![0].files, batch(2).torrent_files![0].files],
  )
})

test('a release whose file lists share a path names every file, so the path is counted once', () => {
  const twice: Release = {
    ...base,
    info_hashes: [c, d],
    torrent_available: true,
    selected_files: ['Show - 01.mkv'],
    torrent_files: [
      {
        hash: c,
        files: [
          { name: 'Show - 01.mkv', length: 10 },
          { name: 'Extras/NCOP.mkv', length: 1 },
        ],
      },
      {
        hash: d,
        files: [
          { name: 'Show - 02.mkv', length: 10 },
          { name: 'extras/ncop.mkv', length: 1 },
        ],
      },
    ],
  }
  assert.deepEqual(
    reduced(twice).torrent_files!.map(catalog => catalog.scope_files),
    twice.torrent_files!.map(catalog => catalog.files),
  )
  assertParity([twice, { ...twice, selected_files: undefined }])
})

// ── The results the browser reads ──

/** Reads `/api/results` as the browser does, uncompressed. */
async function readResults(): Promise<{ results: LibraryResult[] }> {
  let text = ''
  const response = {
    req: { headers: {} },
    writeHead: () => undefined,
    end: (data: Buffer) => void (text = data.toString('utf8')),
  } as unknown as ServerResponse
  const url = new URL('http://companion.test/api/results')
  await routeTable(libraryRoutes)
    .match('GET', url.pathname)!
    .route.handle({
      request: {} as never,
      response,
      url,
      params: [],
    })
  return JSON.parse(text)
}

test('the results the browser reads carry each file summary, while the results file and the server keep every file', async () => {
  const privateSource = { id: 'files:' + 'e'.repeat(40), files: [{ name: 'Show - 01.mkv', length: 900 }] }
  await seedResults([
    seasonResult({
      key: 'Sonarr:1:2',
      library_key: 'Sonarr:1',
      arr: 'Sonarr',
      title: 'Show',
      season: 2,
      status: 'upgrade',
      releases: [
        batch(2),
        { ...base, releaseGroup: 'Private group', tracker: 'AB', size: 900, private_sources: [privateSource] },
      ],
    }),
  ])
  const saved = readFileSync(RESULTS_FILE, 'utf8')
  const [result] = (await readResults()).results
  assert.deepEqual(
    result.releases.map(release => [
      ...(release.torrent_files || []).map(({ hash, total_bytes, file_count }) => ({ hash, total_bytes, file_count })),
      ...(release.private_sources || []).map(({ id, total_bytes, file_count }) => ({ id, total_bytes, file_count })),
    ]),
    [
      [{ hash: b, total_bytes: 12 * GiB + 8, file_count: 7 }],
      [{ id: privateSource.id, total_bytes: 900, file_count: 1 }],
    ],
  )
  // The browser is given the season scope's files alone; nothing of the summaries reached the results file.
  assert.equal(result.releases[0].torrent_files![0].scope_files?.length, 2)
  assert.equal(readFileSync(RESULTS_FILE, 'utf8'), saved)
  assert.doesNotMatch(saved, /total_bytes|file_count/)
  assert.deepEqual(
    currentResults().results[0].releases[0].torrent_files![0],
    batch(2).torrent_files![0],
    "The server's own reads keep the complete file lists alone",
  )
})
