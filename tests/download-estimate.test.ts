import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimateDownloads, estimatePlannedDownloads, type EstimatableRelease } from '../shared/download-estimate.js'
import type { TorrentFiles } from '../shared/file-summaries.js'
import { planTorrents } from '../shared/download-plan.js'

const a = 'a'.repeat(40)
const b = 'b'.repeat(40)
const files = [
  { name: 'Show.S01E01.mkv', length: 100 },
  { name: 'Show.S01E02.mkv', length: 200 },
  { name: 'extra.txt', length: 50 },
]
const release: EstimatableRelease & { torrent_files?: TorrentFiles[] } = {
  info_hashes: [a],
  size: 350,
  torrent_files: [{ hash: a, files }],
}
const select = (item: EstimatableRelease) => ({ release: item, category: 'anime' })

test('bulk size counts shared hashes and overlapping file scopes once', () => {
  const estimate = estimateDownloads([
    select({ ...release, selected_files: [files[0].name] }),
    select({ ...release, info_hashes: [a.toUpperCase(), a], selected_files: [files[0].name, files[1].name] }),
  ])
  assert.equal(estimate.new_bytes, 300)
  assert.equal(estimate.unknown_torrents, 0)
  assert.equal(estimate.approximate_torrents, 0)
})

test('whole-torrent requests override file scopes and include extras and other seasons', () => {
  const estimate = estimateDownloads([
    select({ ...release, size: 100, selected_files: [files[0].name] }),
    select(release),
    select(release),
  ])
  assert.equal(estimate.new_bytes, 350)
})

test('merged releases retain per-hash sizes and exclude existing torrents independently', () => {
  const merged = {
    info_hashes: [a, b],
    size: 550,
    torrent_files: [release.torrent_files![0], { hash: b, files: [{ name: 'Show.S01E03.mkv', length: 200 }] }],
    selected_files: [files[0].name, 'Show.S01E03.mkv'],
  }
  const planned = planTorrents([select(merged)])
  const estimate = estimatePlannedDownloads(planned, [a.toUpperCase()])
  assert.equal(estimate.new_bytes, 200)
  assert.equal(estimate.unknown_torrents, 0)
  assert.equal(estimatePlannedDownloads(planned, [a, b]).new_bytes, 0)
})

test('legacy totals are approximate and unresolved overlapping or multi-hash sizes stay unknown', () => {
  const legacy = { info_hashes: [a], size: 300 }
  const whole = estimateDownloads([select(legacy), select(legacy)])
  assert.equal(whole.new_bytes, 300)
  assert.equal(whole.approximate_torrents, 1)
  const scoped = estimateDownloads([
    select({ ...legacy, selected_files: ['01.mkv'] }),
    select({ ...legacy, selected_files: ['02.mkv'] }),
  ])
  assert.equal(scoped.new_bytes, 0)
  assert.equal(scoped.unknown_torrents, 1)
  assert.equal(estimateDownloads([select({ info_hashes: [a, b], size: 300 })]).unknown_torrents, 2)
  assert.equal(estimateDownloads([select({ info_hashes: [a], size: 0 })]).unknown_torrents, 1)
})

test('invalid file lengths and unmatched selections cannot produce a verified estimate', () => {
  const invalid = estimateDownloads([
    select({ ...release, size: 0, torrent_files: [{ hash: a, files: [...files, { name: 'broken', length: -1 }] }] }),
  ])
  assert.equal(invalid.unknown_torrents, 1)
  assert.equal(
    estimateDownloads([select({ ...release, size: 0, selected_files: ['missing.mkv'] })]).unknown_torrents,
    1,
  )
  assert.deepEqual(estimateDownloads([]).torrents, [])
})

test('planning and estimation use the same per-hash union and whole-torrent override', () => {
  const listed = { info_hashes: [a], size: 100 }
  const catalogs = [
    { hash: a, files: [{ name: '01.mkv', length: 100 }] },
    { hash: b, files: [{ name: '02.mkv', length: 200 }] },
  ]
  const selections = [
    {
      release: { ...listed, info_hashes: [a, b], selected_files: ['01.mkv', '02.mkv'], torrent_files: catalogs },
      category: 'anime',
    },
  ]
  assert.deepEqual(
    planTorrents(selections).map(torrent => [torrent.hash, torrent.selectedFiles]),
    [
      [a, ['01.mkv']],
      [b, ['02.mkv']],
    ],
  )
  assert.equal(estimateDownloads(selections).new_bytes, 300)
  const whole = { ...listed, info_hashes: [a, b], torrent_files: catalogs }
  assert.deepEqual(
    planTorrents([{ release: whole, category: 'anime' }], () => assert.fail('A whole release needs no paths')).map(
      torrent => torrent.hash,
    ),
    [a, b],
  )
  const incomplete = [{ ...selections[0], release: { ...selections[0].release, torrent_files: catalogs.slice(0, 1) } }]
  assert.deepEqual(
    planTorrents(incomplete).map(torrent => torrent.hash),
    [a, b],
    'Incomplete metadata cannot silently drop a hash',
  )
  assert.deepEqual(
    planTorrents([{ ...selections[0], release: { ...selections[0].release, selected_files: ['01.mkv'] } }]).map(
      torrent => torrent.hash,
    ),
    [a],
    'An empty per-hash scope must never become a whole-torrent download',
  )
  assert.equal(
    planTorrents([...selections, { release: { ...listed, torrent_files: catalogs }, category: 'anime' }])[0]
      .selectedFiles,
    undefined,
  )
})
