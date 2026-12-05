import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PartRecord } from '../shared/contracts.js'
import { normalizeResults } from '../server/result-model.js'

/**
 * Results saved by earlier versions describe a season's parts in per-part maps keyed by label, spell the unnamed part
 * three ways, and give an unavailable part's outcome as English text. Loading them gives each season its part
 * records, so they work without a new scan.
 */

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

/** A part record, with what a part without saved facts reads as. */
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

const cases: { name: string; season: Record<string, unknown>; parts: PartRecord[] | undefined }[] = [
  {
    name: "a single-part season's per-part maps, its unnamed part sized as the season",
    season: {
      anilist_ids: [10],
      have: ['Group'],
      local_size: 700,
      local_size_by_part: { '': 650 },
      have_by_part: { '': ['Group'] },
      owned_by_part: { '': ['Group'] },
      settled_parts: [''],
      notes_by_part: { '': 'Use the BD.' },
      urls: [{ label: 'seadex.moe', url: 'https://releases.moe/10/' }],
      unavailable_parts: [],
      releases: [listed('Group')],
    },
    parts: [
      record('', {
        anilist_id: 10,
        url: 'https://releases.moe/10/',
        settled: true,
        holders: ['Group'],
        partial_holders: ['Group'],
        local_size: 700,
        notes: 'Use the BD.',
      }),
    ],
  },
  {
    name: 'the unnamed part saved under its season tag and as seadex.moe',
    season: {
      local_size: 0,
      urls: [{ label: 'seadex.moe', url: 'https://releases.moe/10/' }],
      unavailable_parts: [{ label: 'S02', reason: 'No releases available on SeaDex' }],
    },
    parts: [record('', { anilist_id: 10, url: 'https://releases.moe/10/', outcome: 'no_releases', local_size: 0 })],
  },
  {
    name: "a movie's unnamed part saved as Movie",
    season: {
      season: 0,
      local_size: 3,
      unavailable_parts: [{ label: 'Movie', reason: 'Not listed on SeaDex' }],
    },
    parts: [record('', { anilist_id: 10, outcome: 'not_listed', local_size: 3 })],
  },
  {
    name: 'each reason text becomes its outcome, parts ordered by label as numbers, missing sizes left unknown',
    season: {
      anilist_ids: [11, 12, 13, 14, 20],
      local_size: 900,
      local_size_by_part: { 'Cour 2': 400 },
      notes_by_part: { 'Cour 3': '-', 'Cour 10': 'Ten' },
      urls: [
        { label: 'Cour 10', url: 'https://releases.moe/20/' },
        { label: 'Cour 1', url: 'https://releases.moe/11/' },
      ],
      unavailable_parts: [
        { label: 'Cour 2', reason: 'No release on a public tracker' },
        { label: 'Cour 1', reason: 'No release candidates available' },
        { label: 'Cour 4', reason: 'No release' },
        { label: 'Cour 3', reason: 'No listed release fits your release preferences' },
      ],
      releases: [listed('Ten', 'Cour 10'), listed('Three', 'Cour 3')],
    },
    parts: [
      record('Cour 1', { anilist_id: 11, url: 'https://releases.moe/11/', outcome: 'none_in_scope' }),
      record('Cour 2', { anilist_id: 12, outcome: 'private_only', local_size: 400 }),
      record('Cour 3', { anilist_id: 13, outcome: 'outside_preferences' }),
      record('Cour 4', { anilist_id: 14, outcome: 'no_releases' }),
      record('Cour 10', { anilist_id: 20, url: 'https://releases.moe/20/', notes: 'Ten' }),
    ],
  },
  {
    name: 'groups per part, those holding some episodes taken from the holders where none were saved',
    season: {
      precise_part_ownership: true,
      have: ['Whole', 'Some'],
      owned_by_part: { 'Cour 1': ['Whole'], 'Cour 2': [] },
      local_size_by_part: { 'Cour 1': 5, 'Cour 2': 0 },
    },
    parts: [
      record('Cour 1', { holders: ['Whole'], partial_holders: ['Whole'], local_size: 5 }),
      record('Cour 2', { local_size: 0 }),
    ],
  },
  {
    name: 'a part size saved as anything but a size is unknown',
    season: {
      local_size_by_part: { 'Cour 1': '5', 'Cour 2': null, 'Cour 3': -1, 'Cour 4': 7 },
    },
    parts: [record('Cour 1'), record('Cour 2'), record('Cour 3'), record('Cour 4', { local_size: 7 })],
  },
  {
    name: 'a single-part season saved before its entries were recorded takes the season entry',
    season: { local_size: 5, releases: [listed('Group')] },
    parts: [record('', { anilist_id: 10, local_size: 5 })],
  },
  {
    name: 'an unmatched season has no parts',
    season: {
      match_status: 'unmatched',
      anilist_id: null,
      status: 'missing',
      anilist_ids: [999],
      unavailable_parts: [{ label: 'S02', reason: 'Not listed on SeaDex' }],
    },
    parts: undefined,
  },
]

for (const { name, season, parts } of cases)
  test(`a saved result's parts: ${name}`, () => {
    assert.deepEqual(loaded(season).parts, parts)
  })

test('a result saved with its parts is read as saved, and reading it again changes nothing', () => {
  const result = loaded({
    anilist_ids: [11, 12],
    local_size_by_part: { 'Cour 1': 5 },
    unavailable_parts: [{ label: 'Cour 2', reason: 'Not listed on SeaDex' }],
    releases: [listed('Group', 'Cour 1')],
  })
  const [again] = normalizeResults(JSON.parse(JSON.stringify([result])))
  assert.deepEqual(again.parts, result.parts)
  assert.deepEqual(again.parts, [
    record('Cour 1', { anilist_id: 11, local_size: 5 }),
    record('Cour 2', { anilist_id: 12, outcome: 'not_listed' }),
  ])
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

/** The per-part fields results saved before part records; only the loader's conversion reads them. */
const OLD_FIELDS = [
  'have_by_part',
  'owned_by_part',
  'settled_parts',
  'local_size_by_part',
  'notes_by_part',
  'urls',
  'unavailable_parts',
  'excluded_parts',
  'preference_blocked',
  'private_only',
  'anilist_ids',
]

test('a loaded result keeps none of the old per-part fields, whether saved with or without part records', () => {
  const old = {
    anilist_ids: [11, 12],
    have: ['Group'],
    have_by_part: { 'Cour 1': ['Group'] },
    owned_by_part: { 'Cour 1': ['Group'] },
    settled_parts: ['Cour 1'],
    local_size_by_part: { 'Cour 1': 5 },
    notes_by_part: { 'Cour 1': 'One' },
    urls: [{ label: 'Cour 1', url: 'https://releases.moe/11/' }],
    unavailable_parts: [{ label: 'Cour 2', reason: 'No listed release fits your release preferences' }],
    excluded_parts: ['Cour 1'],
    preference_blocked: true,
    private_only: true,
    releases: [listed('Group', 'Cour 1')],
  }
  const converted = loaded(old)
  const reloaded = loaded({ ...old, parts: converted.parts })
  for (const result of [converted, reloaded])
    assert.deepEqual(
      OLD_FIELDS.filter(field => field in result),
      [],
    )
  assert.deepEqual(
    converted.parts?.map(part => [part.label, part.outcome, part.settled]),
    [
      ['Cour 1', 'listed', true],
      ['Cour 2', 'outside_preferences', false],
    ],
  )
})

test("an unmatched season keeps its manual season match's AniList entries, saved before or since they had a field", () => {
  const unmatched = { match_status: 'unmatched', anilist_id: null, status: 'missing', season_mapping_override: true }
  assert.deepEqual(loaded({ ...unmatched, anilist_ids: [999] }).season_mapping_ids, [999])
  assert.deepEqual(loaded({ ...unmatched, season_mapping_ids: [998, 'x'] }).season_mapping_ids, [998])
  assert.equal('season_mapping_ids' in loaded({ ...unmatched }), false)
  assert.equal('season_mapping_ids' in loaded({ anilist_ids: [10], season_mapping_ids: [10] }), false)
})
