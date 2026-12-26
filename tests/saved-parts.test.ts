import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PartRecord } from '../shared/contracts.js'
import { normalizeResults } from '../server/result-model.js'

let hashes = 0
const listed = (releaseGroup: string, part = '') => ({
  kind: 'best',
  releaseGroup,
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 1,
  info_hashes: [String(++hashes % 10).repeat(40)],
  ...(part ? { part } : {}),
})

const loaded = (season: Record<string, unknown>) => {
  const [result] = normalizeResults([
    { key: 'k', title: 'Show', season: 2, status: 'upgrade', anilist_id: 10, releases: [], ...season },
  ])
  return result
}

const record = (label: string, fields: Partial<PartRecord> = {}): PartRecord => ({
  label,
  anilist_id: null,
  outcome: 'listed',
  settled: false,
  holders: [],
  partial_holders: [],
  ignored: false,
  ...fields,
})

test('a saved result with its parts reads as saved, and reading it again changes nothing', () => {
  const parts = [
    record('Cour 1', { anilist_id: 11, local_size: 5, uncovered_episodes: [3], sonarr_episodes: [1, 2, 3] }),
    record('Cour 2', { anilist_id: 12, outcome: 'not_listed' }),
  ]
  const result = loaded({ parts, releases: [listed('Group', 'Cour 1')] })
  assert.deepEqual(result.parts, parts)
  assert.deepEqual(normalizeResults(JSON.parse(JSON.stringify([result]))), [result])
})

test("a group's different private releases of one part both stay listed", () => {
  const privateRelease = (kind: string, tracker: string, length: number) => ({
    ...listed('Group'),
    kind,
    tracker,
    info_hashes: [],
    private_sources: [{ id: `files:${String(length).repeat(40)}`, files: [{ name: '01.mkv', length }] }],
  })
  const releases = [privateRelease('best', 'AB', 1), privateRelease('alt', 'BeyondHD', 2)]
  assert.deepEqual(
    loaded({ parts: [record('')], releases }).releases.map(release => release.tracker),
    ['AB', 'BeyondHD'],
  )
})

test('saved part records keep only what a part record holds, and are never ignored until the rules are read', () => {
  const result = loaded({
    parts: [
      {
        label: 'Cour 1',
        anilist_id: 11,
        url: 'https://releases.moe/11/',
        outcome: 'listed',
        settled: true,
        holders: ['Group', 3],
        partial_holders: ['Group'],
        local_size: 5,
        notes: 'One',
        ignored: true,
        stray: 'dropped',
      },
      { label: 'Cour 2', anilist_id: 'twelve', url: 'javascript:alert(1)', outcome: 'gone', local_size: -1 },
      'not a part',
    ],
  })
  assert.deepEqual(result.parts, [
    record('Cour 1', {
      anilist_id: 11,
      url: 'https://releases.moe/11/',
      settled: true,
      holders: ['Group'],
      partial_holders: ['Group'],
      local_size: 5,
      notes: 'One',
    }),
    record('Cour 2', { outcome: 'no_releases' }),
  ])
})

test("an unmatched season keeps its manual season match's AniList entries, and has no parts", () => {
  const unmatched = { match_status: 'unmatched', anilist_id: null, status: 'missing', season_mapping_override: true }
  assert.deepEqual(loaded({ ...unmatched, season_mapping_ids: [998, 'x'] }).season_mapping_ids, [998])
  assert.equal('season_mapping_ids' in loaded({ ...unmatched }), false)
  assert.equal('season_mapping_ids' in loaded({ season_mapping_ids: [10] }), false)
  assert.equal(loaded({ ...unmatched, parts: [record('')] }).parts, undefined)
})

test('result loading normalizes malformed results without losing selected-file identity', () => {
  const hash = 'a'.repeat(40)
  const results = normalizeResults([
    null,
    [],
    7,
    {
      key: 'old',
      title: 'Malformed',
      have: null,
      releases: [
        {
          kind: 'best',
          releaseGroup: 'Best',
          tracker: 'Nyaa',
          torrent_available: true,
          info_hashes: [hash],
          size: 100,
          selected_files: ['01.mkv'],
          torrent_files: [{ hash, files: [{ name: '01.mkv', length: 100 }] }],
        },
      ],
    },
  ])
  assert.equal(results.length, 1)
  assert.deepEqual(results[0].have, [])
  assert.equal(results[0].releases.length, 1)
  assert.deepEqual(results[0].releases[0].selected_files, ['01.mkv'])
  assert.deepEqual(normalizeResults(results), results, 'Normalization must be idempotent')
})
