import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { LibraryRelease, Release } from '../shared/contracts.js'
import { libraryRelease } from '../server/results-view.js'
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
  assert.equal(wholeRelease(unnamed).size, 40)
  assert.equal(estimateDownloads([{ release: unnamed, category: '' }]).approximate_torrents, 1)
  assertParity([unnamed])
})

const b = 'b'.repeat(40)
const GiB = 1024 ** 3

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

const reduced = (release: Release): LibraryRelease => libraryRelease(release)

const planOf = (selections: { release: Release | LibraryRelease; category: string; label?: string }[]) =>
  planTorrents(selections).map(({ releases: _releases, ...torrent }) => torrent)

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

test('release identities ignore hash ordering but detect changed torrents or file scope', () => {
  const release = {
    releaseGroup: 'Example',
    tracker: 'Nyaa',
    info_hashes: ['B'.repeat(40), 'a'.repeat(40)],
    selected_files: ['02.mkv', '01.mkv'],
  }
  assert.equal(
    releaseIdentity(release),
    releaseIdentity({
      ...release,
      info_hashes: ['a'.repeat(40), 'b'.repeat(40)],
      selected_files: ['01.mkv', '02.mkv'],
    }),
  )
  assert.notEqual(releaseIdentity(release), releaseIdentity({ ...release, selected_files: ['01.mkv'] }))
  assert.notEqual(releaseIdentity(release), releaseIdentity({ ...release, info_hashes: ['c'.repeat(40)] }))
})
