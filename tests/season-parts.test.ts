import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { PartOutcome, ResultItem } from '../shared/contracts.js'
import {
  groupKey,
  isUnmatched,
  preferencesBlockAPart,
  privateOnly,
  sameGroup,
  seasonAnilistIds,
  seasonPart,
  seasonParts,
  unavailableParts,
} from '../shared/season-parts.js'
import { resultItem } from './support/results.js'

/**
 * The season-parts reader answers every per-part question from a season result as it is saved and sent today. These
 * cases spell today's per-part fields out by hand, so the reader is checked against the wire and not against the
 * fixture builder.
 */

const release = (part?: string, releaseGroup = 'Group') => ({
  kind: 'best' as const,
  releaseGroup,
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 1,
  info_hashes: [],
  torrent_available: true,
  ...(part ? { part } : {}),
})

const season = (fields: Partial<ResultItem>): ResultItem =>
  resultItem({ key: 'k', title: 'Show', season: 2, status: 'upgrade', anilist_id: 1, ...fields })

/** What a caller sees of each part, the releases by their position in the season's list. */
const view = (result: ResultItem) =>
  seasonParts(result).map(part => ({
    key: part.key,
    name: part.name,
    outcome: part.outcome,
    url: part.url,
    settled: part.settled,
    ignored: part.ignored,
    localSize: part.localSize,
    notes: part.notes,
    releases: part.releases.map(({ index }) => index),
  }))

const part = (key: string, fields: Partial<ReturnType<typeof view>[number]> = {}) => ({
  key,
  name: key || 'S02',
  outcome: 'listed' as PartOutcome,
  url: undefined as string | undefined,
  settled: false,
  ignored: false,
  localSize: undefined as number | undefined,
  notes: undefined as string | undefined,
  releases: [] as number[],
  ...fields,
})

describe('the parts of a season', () => {
  const cases: { name: string; season: ResultItem; parts: ReturnType<typeof view> }[] = [
    {
      name: 'a single-part season has the unnamed part, named after its season, sized as the season',
      season: season({
        local_size: 700,
        local_size_by_part: { '': 650 },
        urls: [{ label: 'seadex.moe', url: 'https://releases.moe/1/' }],
        notes_by_part: { '': 'Use the BD.' },
        settled_parts: [''],
        releases: [release(), release(undefined, 'Other')],
      }),
      parts: [
        part('', {
          url: 'https://releases.moe/1/',
          settled: true,
          localSize: 700,
          notes: 'Use the BD.',
          releases: [0, 1],
        }),
      ],
    },
    {
      name: 'the unnamed part of a season without a number is the movie',
      season: season({
        season: null,
        unavailable_parts: [{ label: 'Movie', reason: 'Not listed on SeaDex' }],
      }),
      parts: [part('', { name: 'Movie', outcome: 'not_listed', localSize: 0 })],
    },
    {
      name: "the unnamed part's outcome is read from its season tag",
      season: season({
        urls: [{ label: 'seadex.moe', url: 'https://releases.moe/1/' }],
        unavailable_parts: [{ label: 'S02', reason: 'No releases available on SeaDex' }],
      }),
      parts: [part('', { outcome: 'no_releases', url: 'https://releases.moe/1/', localSize: 0 })],
    },
    {
      name: 'parts are listed in layout order, each with its own releases, size, link and notes',
      season: season({
        local_size: 900,
        local_size_by_part: { 'Cour 2': 400, 'Cour 10': 0 },
        urls: [
          { label: 'Cour 2', url: 'https://releases.moe/2/' },
          { label: 'Cour 1', url: 'https://releases.moe/1/' },
        ],
        notes_by_part: { 'Cour 1': '-', 'Cour 2': 'Two' },
        releases: [release('Cour 2'), release('Cour 1'), release('Cour 2', 'Other'), release('Cour 10')],
      }),
      parts: [
        part('Cour 1', { name: 'Cour 1', url: 'https://releases.moe/1/', releases: [1] }),
        part('Cour 2', {
          name: 'Cour 2',
          url: 'https://releases.moe/2/',
          localSize: 400,
          notes: 'Two',
          releases: [0, 2],
        }),
        part('Cour 10', { name: 'Cour 10', localSize: 0, releases: [3] }),
      ],
    },
    {
      name: 'each outcome is read from the reason given for the part',
      season: season({
        split_seasons: [1, 2],
        unavailable_parts: [
          { label: 'Cour 2', reason: 'Not listed on SeaDex' },
          { label: 'Cour 3', reason: 'No releases available on SeaDex' },
          { label: 'Cour 4', reason: 'No release candidates available' },
          { label: 'Cour 5', reason: 'No release on a public tracker' },
          { label: 'Cour 6', reason: 'No release' },
          { label: 'Cour 1', reason: 'No listed release fits your release preferences' },
        ],
        releases: [release('Cour 1')],
      }),
      parts: [
        part('Cour 1', { name: 'Cour 1', outcome: 'outside_preferences', releases: [0] }),
        part('Cour 2', { name: 'Cour 2', outcome: 'not_listed' }),
        part('Cour 3', { name: 'Cour 3', outcome: 'no_releases' }),
        part('Cour 4', { name: 'Cour 4', outcome: 'none_in_scope' }),
        part('Cour 5', { name: 'Cour 5', outcome: 'private_only' }),
        part('Cour 6', { name: 'Cour 6', outcome: 'no_releases' }),
      ],
    },
    {
      name: 'ignored and settled parts',
      season: season({
        excluded_parts: ['Cour 2'],
        settled_parts: ['Cour 1'],
        releases: [release('Cour 1'), release('Cour 2')],
      }),
      parts: [
        part('Cour 1', { name: 'Cour 1', settled: true, releases: [0] }),
        part('Cour 2', { name: 'Cour 2', ignored: true, releases: [1] }),
      ],
    },
    {
      name: 'an ignored unnamed part',
      season: season({ excluded_parts: [''], local_size: 5, releases: [release()] }),
      parts: [part('', { ignored: true, localSize: 5, releases: [0] })],
    },
    {
      name: 'an unmatched season has no parts',
      season: season({
        match_status: 'unmatched',
        unavailable_parts: [{ label: 'S02', reason: 'Not listed on SeaDex' }],
        local_size: 5,
      }),
      parts: [],
    },
    {
      name: 'a result saved before match status counts as unmatched when it has no AniList entry and nothing listed',
      season: season({ anilist_id: null, status: 'missing', local_size: 5 }),
      parts: [],
    },
  ]

  for (const { name, season: result, parts } of cases)
    test(name, () => {
      assert.deepEqual(view(result), parts)
      for (const expected of parts) assert.equal(seasonPart(result, expected.key)?.key, expected.key)
    })

  test('one part is looked up by its key, and a part the season does not have is none', () => {
    const result = season({ releases: [release('Cour 1'), release('Cour 2')] })
    assert.deepEqual(seasonPart(result, 'Cour 2')?.releases, [{ index: 1, release: result.releases[1] }])
    assert.equal(seasonPart(result, 'Cour 3'), undefined)
    assert.equal(seasonPart(season({ match_status: 'unmatched' }), ''), undefined)
  })
})

describe('the groups that hold a part', () => {
  const cases: { name: string; season: Partial<ResultItem>; part: string; holds: string[]; not: string[] }[] = [
    {
      name: 'with groups named per episode, a part is held by the groups holding every episode of it',
      season: {
        precise_part_ownership: true,
        have: ['Whole', 'Some'],
        owned_by_part: { 'Cour 1': ['Whole'], 'Cour 2': ['Some'] },
        have_by_part: { 'Cour 1': ['Whole', 'Some'], 'Cour 2': ['Some'] },
        releases: [release('Cour 1'), release('Cour 2')],
      },
      part: 'Cour 1',
      holds: ['Whole', ' whole ', 'WHOLE'],
      not: ['Some', 'Else'],
    },
    {
      name: 'without groups named per episode, every part is held by the groups in the season',
      season: {
        have: ['Season'],
        owned_by_part: { 'Cour 1': ['Elsewhere'] },
        releases: [release('Cour 1'), release('Cour 2')],
      },
      part: 'Cour 2',
      holds: ['Season', 'season'],
      not: ['Elsewhere'],
    },
    {
      name: 'the unnamed part is held by the groups in the season',
      season: { precise_part_ownership: true, have: ['Season'], owned_by_part: { '': [] }, releases: [release()] },
      part: '',
      holds: ['Season'],
      not: ['Else'],
    },
  ]

  for (const { name, season: fields, part: key, holds, not } of cases)
    test(name, () => {
      const found = seasonPart(season(fields), key)
      assert.ok(found)
      for (const group of holds) assert.equal(found.holds(group), true, `${group} holds ${key}`)
      for (const group of not) assert.equal(found.holds(group), false, `${group} does not hold ${key}`)
      assert.equal(found.holders.length > 0, true)
    })
})

test('release groups are compared ignoring case and surrounding space', () => {
  assert.equal(groupKey('  SubsPlease '), 'subsplease')
  assert.equal(sameGroup(' Vault', 'vault  '), true)
  assert.equal(sameGroup('Vault', 'Vaults'), false)
})

test('a season is unmatched when its match needs review, or a saved result has no AniList entry and nothing listed', () => {
  assert.equal(isUnmatched({ match_status: 'unmatched', anilist_id: 1, status: 'upgrade' }), true)
  assert.equal(isUnmatched({ anilist_id: null, status: 'missing' }), true)
  assert.equal(isUnmatched({ anilist_id: null, status: 'upgrade' }), false)
  assert.equal(isUnmatched({ match_status: 'matched', anilist_id: 1, status: 'missing' }), false)
})

describe("the season's AniList entries", () => {
  test("a matched season has its parts' entries, in layout order", () => {
    const result = season({ anilist_ids: [101, 102], releases: [release('Cour 1'), release('Cour 2')] })
    assert.deepEqual(seasonAnilistIds(result), [101, 102])
  })

  test('an unmatched season has the entries of its manual season match, which the user may correct', () => {
    const result = season({ match_status: 'unmatched', anilist_id: null, status: 'missing', anilist_ids: [100] })
    assert.deepEqual(seasonParts(result), [])
    assert.deepEqual(seasonAnilistIds(result), [100])
  })

  test('a season without recorded entries has none', () => {
    assert.deepEqual(seasonAnilistIds(season({ releases: [release()] })), [])
    assert.deepEqual(seasonAnilistIds(season({ match_status: 'unmatched', anilist_id: null, status: 'missing' })), [])
  })
})

test('unavailable parts are listed in layout order, those outside the preferences last, and none when unmatched', () => {
  const result = season({
    unavailable_parts: [
      { label: 'Cour 3', reason: 'Not listed on SeaDex' },
      { label: 'Cour 4', reason: 'No release on a public tracker' },
      { label: 'Cour 1', reason: 'No listed release fits your release preferences' },
    ],
    releases: [release('Cour 1'), release('Cour 2')],
  })
  assert.deepEqual(
    unavailableParts(result).map(part => [part.name, part.outcome]),
    [
      ['Cour 3', 'not_listed'],
      ['Cour 4', 'private_only'],
      ['Cour 1', 'outside_preferences'],
    ],
  )
  assert.deepEqual(unavailableParts(season({ match_status: 'unmatched', anilist_id: null, status: 'missing' })), [])
})

// Season summaries and partial holders (#161).

describe('what the parts say about the whole season', () => {
  const unavailable = (...reasons: [string, string][]) =>
    season({
      releases: [release('Cour 1')],
      unavailable_parts: reasons.map(([label, reason]) => ({ label, reason })),
    })
  const cases: { name: string; season: ResultItem; blocked: boolean; privateOnly: boolean }[] = [
    {
      name: 'every part listed',
      season: season({ releases: [release('Cour 1')] }),
      blocked: false,
      privateOnly: false,
    },
    {
      name: 'a part outside the preferences',
      season: unavailable(
        ['Cour 2', 'Not listed on SeaDex'],
        ['Cour 1', 'No listed release fits your release preferences'],
      ),
      blocked: true,
      privateOnly: false,
    },
    {
      name: 'every unavailable part only on private trackers',
      season: unavailable(['Cour 2', 'No release on a public tracker'], ['S02', 'No release on a public tracker']),
      blocked: false,
      privateOnly: true,
    },
    {
      name: 'a private-only part beside one outside the preferences',
      season: unavailable(
        ['Cour 2', 'No release on a public tracker'],
        ['Cour 1', 'No listed release fits your release preferences'],
      ),
      blocked: true,
      privateOnly: false,
    },
    {
      name: 'a private-only part beside one SeaDex does not list',
      season: unavailable(['Cour 2', 'No release on a public tracker'], ['Cour 3', 'Not listed on SeaDex']),
      blocked: false,
      privateOnly: false,
    },
    {
      name: 'an unmatched season says nothing about its parts',
      season: season({
        match_status: 'unmatched',
        unavailable_parts: [{ label: 'S02', reason: 'No listed release fits your release preferences' }],
      }),
      blocked: false,
      privateOnly: false,
    },
  ]
  for (const { name, season: result, blocked, privateOnly: onlyPrivate } of cases)
    test(name, () => {
      assert.equal(preferencesBlockAPart(result), blocked, 'preferences block a part')
      assert.equal(privateOnly(result), onlyPrivate, 'private only')
    })
})

describe('the groups found in some of a part', () => {
  test('with groups named per episode, a named part lists the groups found in any of its files', () => {
    const result = season({
      precise_part_ownership: true,
      have: ['Whole', 'Some'],
      owned_by_part: { 'Cour 1': ['Whole'], 'Cour 2': [] },
      have_by_part: { 'Cour 1': ['Whole', 'Some'], 'Cour 2': ['Some'] },
      releases: [release('Cour 1'), release('Cour 2')],
    })
    assert.deepEqual(seasonPart(result, 'Cour 1')?.partialHolders, ['Whole', 'Some'])
    assert.deepEqual(seasonPart(result, 'Cour 2')?.partialHolders, ['Some'])
    assert.deepEqual(seasonPart(result, 'Cour 2')?.holders, [])
  })

  test('without groups named per episode, and for the unnamed part, they are the groups in the season', () => {
    const unscoped = season({
      have: ['Season'],
      have_by_part: { 'Cour 1': ['Elsewhere'] },
      releases: [release('Cour 1')],
    })
    assert.deepEqual(seasonPart(unscoped, 'Cour 1')?.partialHolders, ['Season'])
    const whole = season({ precise_part_ownership: true, have: ['Season'], have_by_part: {}, releases: [release()] })
    assert.deepEqual(seasonPart(whole, '')?.partialHolders, ['Season'])
  })
})
