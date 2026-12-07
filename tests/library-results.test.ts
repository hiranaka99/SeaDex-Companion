import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import { test } from 'node:test'
import type { LibraryResult, Release, ResultItem, ResultsResponse } from '../shared/contracts.js'
import type { DownloadProgress } from '../shared/download-contracts.js'
import { estimateDownloads } from '../shared/download-estimate.js'
import { summarizeFiles } from '../shared/file-summaries.js'
import { releaseIdentity } from '../shared/releases.js'
import { sendRoutes } from '../shared/send-routes.js'
import { wholeRelease, wholeReleaseIdentity, wholeReleaseOf } from '../shared/split-season.js'
import { currentDownloadAssociations } from '../frontend/src/download-store.js'
import { libraryTitles, libraryUpgradeSummary } from '../frontend/src/library-view.js'
import { groupResults } from '../frontend/src/utils.js'
import type { Release as BrowserRelease, ResultItem as BrowserResult } from '../frontend/src/types.js'
import { currentResults } from '../server/current-results.js'
import { libraryRoutes } from '../server/library-routes.js'
import { routeTable } from '../server/router.js'
import { seasonResult, seedResults } from './support/results.js'

// The library results the browser reads (`GET /api/results`): each season result without what only the server reads,
// its torrents and private sources reduced to their summaries and the files of the release's season scope.

const GiB = 1024 ** 3
const hash = (letter: string) => letter.repeat(40)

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

/** A three-season batch: each season's two episodes, a special and an extra no season scope takes. */
const batchFiles = [
  ...[1, 2, 3].flatMap(season => [
    { name: `Batch/Show S0${season}E01.mkv`, length: season * GiB },
    { name: `Batch/Show S0${season}E02.mkv`, length: season * GiB + 1 },
  ]),
  { name: 'Batch/Show S00E01.mkv', length: 7 },
  { name: 'Batch/NCOP.mkv', length: 5 },
]
const batch = (season: number): Release => ({
  ...base,
  releaseGroup: 'Batch',
  size: 2 * season * GiB + 1,
  info_hashes: [hash('b')],
  torrent_available: true,
  selected_files: batchFiles
    .filter(file => file.name.includes(`S0${season}`) || (season === 1 && file.name.includes('S00E01')))
    .map(file => file.name),
  ...(season === 1 ? { bundled_specials: [{ episode: 1, title: 'Recap', file: 'Batch/Show S00E01.mkv' }] } : {}),
  torrent_files: [{ hash: hash('b'), files: batchFiles }],
})
/** A release taken whole: its season scope is every file it has. */
const whole: Release = {
  ...base,
  kind: 'alt',
  releaseGroup: 'Whole',
  size: 300,
  info_hashes: [hash('a')],
  torrent_available: true,
  torrent_files: [
    {
      hash: hash('a'),
      files: [
        { name: 'Whole - 01.mkv', length: 100 },
        { name: 'Whole - 02.mkv', length: 200 },
      ],
    },
  ],
}
/** A release of two torrents, one cour each, scoped across both. */
const cour = (first: number) =>
  [0, 1, 2].map(offset => ({ name: `Show - ${first + offset}.mkv`, length: 100 + first + offset }))
const multi: Release = {
  ...base,
  kind: 'alt',
  releaseGroup: 'Multi',
  size: 207,
  info_hashes: [hash('c'), hash('d')],
  torrent_available: true,
  selected_files: ['Show - 3.mkv', 'Show - 4.mkv'],
  torrent_files: [
    { hash: hash('c'), files: cour(1) },
    { hash: hash('d'), files: cour(4) },
  ],
}
/** A release only private trackers list, scoped to one of its two sources' files. */
const privateFiles = (season: number) =>
  [1, 2].map(episode => ({ name: `Private S0${season}E0${episode}.mkv`, length: 10 * season + episode }))
const privateBatch: Release = {
  ...base,
  kind: 'alt',
  releaseGroup: 'Private',
  tracker: 'AB',
  size: 43,
  selected_files: privateFiles(2).map(file => file.name),
  private_sources: [
    { id: `files:${hash('e')}`, page: 'https://tracker.test/1', files: privateFiles(1) },
    { id: `files:${hash('f')}`, files: privateFiles(2) },
  ],
}
/** A release saved before torrent file lists were recorded. */
const legacy: Release = {
  ...base,
  kind: 'alt',
  releaseGroup: 'Legacy',
  size: 3000,
  info_hashes: [hash('9')],
  torrent_available: true,
}

const seasons: ResultItem[] = [
  seasonResult({
    key: 'Sonarr:item1:1',
    library_key: 'Sonarr:item1',
    group_id: 1,
    arr: 'Sonarr',
    title: 'Show',
    season: 1,
    split_seasons: [1, 2],
    have: ['Old'],
    local_size: 1,
    best_group: 'Batch',
    best_size: batch(1).size,
    search_titles: ['Show', 'Show Alternate'],
    releases: [batch(1), whole, multi],
  }),
  seasonResult({
    key: 'Sonarr:item1:2',
    library_key: 'Sonarr:item1',
    group_id: 1,
    arr: 'Sonarr',
    title: 'Show',
    season: 2,
    split_seasons: [1, 2],
    have: ['Old'],
    local_size: 1,
    best_group: 'Batch',
    best_size: batch(2).size,
    search_titles: ['Show S2'],
    releases: [batch(2), privateBatch, legacy],
  }),
  // Saved before results named their library title.
  seasonResult({
    key: 'Sonarr:old:1',
    group_id: 3,
    arr: 'Sonarr',
    title: 'Old save',
    season: 1,
    have: ['Old'],
    local_size: 1,
    best_group: 'Batch',
    best_size: batch(3).size,
    releases: [batch(3), whole],
  }),
]

/** Reads `/api/results` as the browser does, uncompressed: the JSON text and what it parses to. */
async function readResults(): Promise<{ text: string; body: ResultsResponse }> {
  let text = ''
  const response = {
    req: { headers: {} },
    writeHead: () => undefined,
    end: (data: Buffer) => void (text = data.toString('utf8')),
  } as unknown as ServerResponse
  const url = new URL('http://companion.test/api/results')
  await routeTable(libraryRoutes)
    .match('GET', url.pathname)!
    .route.handle({ request: {} as never, response, url, params: [] })
  return { text, body: JSON.parse(text) }
}

/** The library results and the server's own, full results they were projected from. */
async function slimAndFull(): Promise<{ text: string; slim: LibraryResult[]; full: ResultItem[] }> {
  await seedResults(seasons)
  const { text, body } = await readResults()
  return { text, slim: body.results, full: currentResults().results }
}

test('the library results leave out search titles and every file list, keeping summaries, identities and selections', async () => {
  const { text, slim, full } = await slimAndFull()
  assert.doesNotMatch(text, /search_titles/)
  assert.doesNotMatch(text, /"files":/)
  assert.equal(slim.length, full.length)
  slim.forEach((result, index) => {
    assert.equal('search_titles' in result, false)
    full[index].releases.forEach((release, at) => {
      const listed = result.releases[at]
      assert.deepEqual(listed.selected_files, release.selected_files)
      assert.deepEqual(
        (listed.torrent_files || []).map(({ hash, total_bytes, file_count }) => ({ hash, total_bytes, file_count })),
        (release.torrent_files || []).map(({ hash, files }) => ({ hash, ...summarizeFiles(files) })),
      )
      assert.deepEqual(
        (listed.private_sources || []).map(({ id, page, total_bytes, file_count }) => ({
          id,
          page,
          total_bytes,
          file_count,
        })),
        (release.private_sources || []).map(({ id, page, files }) => ({ id, page, ...summarizeFiles(files) })),
      )
    })
  })
  // Of every file list, only the files of the season scope are named; a release taken whole names none.
  const scopeNames = (release: LibraryResult['releases'][number]) => [
    ...(release.torrent_files || []).map(torrent => torrent.scope_files?.map(file => file.name)),
    ...(release.private_sources || []).map(source => source.scope_files?.map(file => file.name)),
  ]
  assert.deepEqual(slim[0].releases.map(scopeNames), [
    [['Batch/Show S01E01.mkv', 'Batch/Show S01E02.mkv', 'Batch/Show S00E01.mkv']],
    [undefined],
    [['Show - 3.mkv'], ['Show - 4.mkv']],
  ])
  assert.deepEqual(slim[1].releases.map(scopeNames), [
    [['Batch/Show S02E01.mkv', 'Batch/Show S02E02.mkv']],
    [[], ['Private S02E01.mkv', 'Private S02E02.mkv']],
    [],
  ])
  assert.deepEqual(slim[0].releases[0].torrent_files![0].scope_files![0], {
    name: 'Batch/Show S01E01.mkv',
    length: GiB,
  })
})

test('estimates, whole releases, identities and send routes read the library results as the full ones', async () => {
  const { slim, full } = await slimAndFull()
  const routes = sendRoutes(
    {
      download_mode: 'choose',
      tracker_mode: 'private',
      sabnzbd_url: 'http://sab.test',
      sabnzbd_key: 'key',
      animetosho_enabled: true,
      animetosho_url: 'http://animetosho.test',
      prowlarr_enabled: true,
      prowlarr_url: 'http://prowlarr.test',
      prowlarr_key: 'key',
    },
    { trackers: ['AB'], usenet: true },
  )
  const each = <T>(results: readonly { releases: readonly unknown[] }[], read: (result: never, release: never) => T) =>
    results.flatMap(result => result.releases.map(release => read(result as never, release as never)))
  const readings = (results: readonly (LibraryResult | ResultItem)[]) =>
    each(results, (result: ResultItem, release: Release) => ({
      estimate: estimateDownloads([{ release, category: 'anime' }]),
      identity: releaseIdentity(release),
      wholeIdentity: wholeReleaseIdentity(release),
      wholeSize: wholeRelease(release).size,
      wholeEstimate: estimateDownloads([{ release: wholeRelease(release), category: 'anime' }]),
      wholeOffered: wholeReleaseOf(result, release),
      send: routes.send(result, release),
      sendWhole: routes.sendWhole(result, release),
    }))
  assert.deepEqual(readings(slim), readings(full))
  // Every release of the library at once, as the upgrade summary and bulk review add them up.
  const all = (results: readonly (LibraryResult | ResultItem)[]) =>
    estimateDownloads(each(results, (_result, release: Release) => ({ release, category: 'anime' })))
  assert.deepEqual(all(slim), all(full))
  assert.equal(all(slim).new_bytes > 0, true)
})

test("the library's upgrade summary and download associations read the library results as the full ones", async () => {
  const { slim, full } = await slimAndFull()
  // The browser never holds full results; read as library results, they show what the browser showed before.
  const asLibrary = full as unknown as LibraryResult[]
  const summary = (results: LibraryResult[]) => libraryUpgradeSummary(libraryTitles(groupResults(results)))
  assert.deepEqual(summary(slim), summary(asLibrary))
  assert.equal(summary(slim).download.bytes > 0, true)

  const progress = (fields: Partial<DownloadProgress>): DownloadProgress =>
    ({
      record_id: 'r',
      protocol: 'torrent',
      client: 'qbittorrent',
      source_hash: hash('b'),
      native_id: '',
      phase: 'downloading',
      state: '',
      category: 'anime',
      labels: [],
      title: '',
      season: 1,
      part: '',
      release_group: 'Batch',
      tracker: 'Nyaa',
      size: 0,
      associations: [
        { key: 'Sonarr:item1:1', release: 0 },
        { key: 'Sonarr:item1:2', release: 0 },
        { key: 'Sonarr:item1:1', release: 2 },
        { key: 'Sonarr:item1:2', release: 1 },
      ],
      progress: 0,
      downloaded: 0,
      total_size: 0,
      speed: 0,
      ...fields,
    }) as DownloadProgress
  const records = [
    progress({ scope: batch(1).selected_files }),
    progress({}),
    progress({ source_hash: hash('c'), scope: ['Show - 3.mkv'] }),
    progress({
      source_hash: hash('9'),
      scope: ['Private S02E01.mkv', 'Private S02E02.mkv'],
      source_alias: `files:${hash('f')}`,
    }),
  ]
  for (const record of records)
    assert.deepEqual(currentDownloadAssociations(record, slim), currentDownloadAssociations(record, asLibrary))
  assert.deepEqual(currentDownloadAssociations(records[0], slim), [{ key: 'Sonarr:item1:1', release: 0 }])
  assert.deepEqual(currentDownloadAssociations(records[3], slim), [{ key: 'Sonarr:item1:2', release: 1 }])
})

test('the browser reads the library results through the slim types alone', () => {
  // Compiled with the tests, so `npm run typecheck` fails if the browser's types could reach what the slim view leaves
  // out. Never called: the reads below only need to be refused by the type checker.
  const refused = (result: BrowserResult, release: BrowserRelease) => [
    // @ts-expect-error The library results carry no search titles.
    result.search_titles,
    // @ts-expect-error A listed torrent carries its summary and season scope's files, never its complete file list.
    release.torrent_files?.[0].files,
    // @ts-expect-error Nor does a private source.
    release.private_sources?.[0].files,
    // @ts-expect-error A full scan result is not a library result.
    ((full: ResultItem): BrowserResult => full)(result as never),
  ]
  assert.equal(typeof refused, 'function')
})
