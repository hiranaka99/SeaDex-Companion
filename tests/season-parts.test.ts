import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { PartOutcome, PartRecord, ResultItem } from '../shared/contracts.js'
import {
  groupKey,
  isUnmatched,
  preferencesBlockAPart,
  privateOnly,
  sameGroup,
  seasonUnavailable,
  seasonAnilistIds,
  seasonPart,
  seasonParts,
  unavailableParts,
} from '../shared/season-parts.js'
import { resultItem } from './support/results.js'

/**
 * The season-parts reader answers every per-part question from a season result's part records. These cases spell
 * the records out by hand, so the reader is checked against the wire and not against the fixture builder.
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

/** A part record as results carry it, with nothing known beyond its label unless given. */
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
  const outcomes: PartOutcome[] = [
    'listed',
    'not_listed',
    'no_releases',
    'none_in_scope',
    'private_only',
    'outside_preferences',
  ]
  const cases: { name: string; season: ResultItem; parts: ReturnType<typeof view> }[] = [
    {
      name: 'a single-part season has the unnamed part, named after its season',
      season: season({
        local_size: 700,
        parts: [record('', { url: 'https://releases.moe/1/', settled: true, local_size: 700, notes: 'Use the BD.' })],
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
      season: season({ season: null, parts: [record('', { outcome: 'not_listed', local_size: 0 })] }),
      parts: [part('', { name: 'Movie', outcome: 'not_listed', localSize: 0 })],
    },
    {
      name: 'parts are listed in the order the season result gives them, each with its own releases, size, link and notes',
      season: season({
        local_size: 900,
        parts: [
          record('Cour 1', { url: 'https://releases.moe/1/' }),
          record('Cour 2', { url: 'https://releases.moe/2/', local_size: 400, notes: 'Two' }),
          record('Cour 10', { local_size: 0 }),
        ],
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
      name: 'every outcome is read as recorded',
      season: season({
        parts: outcomes.map((outcome, index) => record(`Cour ${index + 1}`, { outcome })),
        releases: [release('Cour 1')],
      }),
      parts: outcomes.map((outcome, index) =>
        part(`Cour ${index + 1}`, { name: `Cour ${index + 1}`, outcome, releases: index ? [] : [0] }),
      ),
    },
    {
      name: 'a part whose size is not known reads as unknown, never as 0 or the season size',
      season: season({ local_size: 900, parts: [record('Cour 1', { local_size: 300 }), record('Cour 2')] }),
      parts: [part('Cour 1', { name: 'Cour 1', localSize: 300 }), part('Cour 2', { name: 'Cour 2' })],
    },
    {
      name: 'ignored and settled parts',
      season: season({
        parts: [record('Cour 1', { settled: true }), record('Cour 2', { ignored: true })],
        releases: [release('Cour 1'), release('Cour 2')],
      }),
      parts: [
        part('Cour 1', { name: 'Cour 1', settled: true, releases: [0] }),
        part('Cour 2', { name: 'Cour 2', ignored: true, releases: [1] }),
      ],
    },
    {
      name: 'an ignored unnamed part',
      season: season({ local_size: 5, parts: [record('', { ignored: true, local_size: 5 })], releases: [release()] }),
      parts: [part('', { ignored: true, localSize: 5, releases: [0] })],
    },
    {
      name: 'an unmatched season has no parts',
      season: season({ match_status: 'unmatched', parts: [record('', { outcome: 'not_listed' })], local_size: 5 }),
      parts: [],
    },
    {
      name: 'a result saved before match status counts as unmatched when it has no AniList entry and nothing listed',
      season: season({ anilist_id: null, status: 'missing', local_size: 5, parts: [record('')] }),
      parts: [],
    },
  ]

  for (const { name, season: result, parts } of cases)
    test(name, () => {
      assert.deepEqual(view(result), parts)
      for (const expected of parts) assert.equal(seasonPart(result, expected.key)?.key, expected.key)
    })

  test('one part is looked up by its key, and a part the season does not have is none', () => {
    const result = season({
      parts: [record('Cour 1'), record('Cour 2')],
      releases: [release('Cour 1'), release('Cour 2')],
    })
    assert.deepEqual(seasonPart(result, 'Cour 2')?.releases, [{ index: 1, release: result.releases[1] }])
    assert.equal(seasonPart(result, 'Cour 3'), undefined)
    assert.equal(seasonPart(season({ match_status: 'unmatched', parts: [record('')] }), ''), undefined)
  })

  test('a season result is read once: later reads give the same parts, and another result its own', () => {
    const result = season({
      parts: [record('Cour 1'), record('Cour 2')],
      releases: [release('Cour 1'), release('Cour 2')],
    })
    const parts = seasonParts(result)
    assert.equal(seasonParts(result), parts)
    assert.equal(seasonPart(result, 'Cour 2'), parts[1])
    const settled = { ...result, parts: [record('Cour 1', { settled: true }), record('Cour 2')] }
    assert.deepEqual(
      seasonParts(settled).map(part => part.settled),
      [true, false],
    )
    assert.deepEqual(
      seasonParts(result).map(part => part.settled),
      [false, false],
    )
  })
})

describe('the groups that hold a part', () => {
  const cases: { name: string; season: Partial<ResultItem>; part: string; holds: string[]; not: string[] }[] = [
    {
      name: 'with groups named per episode, a part is held by the groups holding every episode of it',
      season: {
        precise_part_ownership: true,
        have: ['Whole', 'Some'],
        parts: [
          record('Cour 1', { holders: ['Whole'], partial_holders: ['Whole', 'Some'] }),
          record('Cour 2', { holders: ['Some'], partial_holders: ['Some'] }),
        ],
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
        parts: [record('Cour 1', { holders: ['Elsewhere'] }), record('Cour 2')],
        releases: [release('Cour 1'), release('Cour 2')],
      },
      part: 'Cour 2',
      holds: ['Season', 'season'],
      not: ['Elsewhere'],
    },
    {
      name: 'the unnamed part is held by the groups in the season',
      season: { precise_part_ownership: true, have: ['Season'], parts: [record('')], releases: [release()] },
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
    const result = season({
      season_mapping_ids: [999],
      parts: [record('Cour 1', { anilist_id: 102 }), record('Cour 2', { anilist_id: 101 })],
      releases: [release('Cour 1'), release('Cour 2')],
    })
    assert.deepEqual(seasonAnilistIds(result), [102, 101])
  })

  test('an unmatched season has the entries of its manual season match, which the user may correct', () => {
    const result = season({ match_status: 'unmatched', anilist_id: null, status: 'missing', season_mapping_ids: [100] })
    assert.deepEqual(seasonParts(result), [])
    assert.deepEqual(seasonAnilistIds(result), [100])
  })

  test('a season without recorded entries has none', () => {
    assert.deepEqual(seasonAnilistIds(season({ parts: [record('')], releases: [release()] })), [])
    assert.deepEqual(seasonAnilistIds(season({ match_status: 'unmatched', anilist_id: null, status: 'missing' })), [])
  })
})

test('unavailable parts are listed in layout order, those outside the preferences last, and none when unmatched', () => {
  const result = season({
    parts: [
      record('Cour 1', { outcome: 'outside_preferences' }),
      record('Cour 2'),
      record('Cour 3', { outcome: 'not_listed' }),
      record('Cour 4', { outcome: 'private_only' }),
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

describe('what the parts say about the whole season', () => {
  const outcomes = (...outcomes: PartOutcome[]) =>
    season({
      parts: outcomes.map((outcome, index) => record(`Cour ${index + 1}`, { outcome })),
      releases: [release('Cour 1')],
    })
  const cases: {
    name: string
    season: ResultItem
    blocked: boolean
    privateOnly: boolean
    unnamed?: PartOutcome
  }[] = [
    { name: 'every part listed', season: outcomes('listed'), blocked: false, privateOnly: false },
    {
      name: 'an unnamed part SeaDex lists no releases for',
      season: season({ parts: [record('', { outcome: 'no_releases' })] }),
      blocked: false,
      privateOnly: false,
      unnamed: 'no_releases',
    },
    {
      name: 'an unnamed part beside a named part outside the preferences',
      season: season({
        parts: [record('', { outcome: 'not_listed' }), record('Cour 2', { outcome: 'outside_preferences' })],
      }),
      blocked: true,
      privateOnly: false,
      unnamed: 'not_listed',
    },
    {
      name: 'a part outside the preferences',
      season: outcomes('outside_preferences', 'not_listed'),
      blocked: true,
      privateOnly: false,
    },
    {
      name: 'every unavailable part only on private trackers',
      season: outcomes('listed', 'private_only', 'private_only'),
      blocked: false,
      privateOnly: true,
    },
    {
      name: 'a private-only part beside one outside the preferences',
      season: outcomes('outside_preferences', 'private_only'),
      blocked: true,
      privateOnly: false,
    },
    {
      name: 'a private-only part beside one SeaDex does not list',
      season: outcomes('listed', 'private_only', 'not_listed'),
      blocked: false,
      privateOnly: false,
    },
    {
      name: 'an unmatched season says nothing about its parts',
      season: season({ match_status: 'unmatched', parts: [record('', { outcome: 'outside_preferences' })] }),
      blocked: false,
      privateOnly: false,
    },
  ]
  for (const { name, season: result, blocked, privateOnly: onlyPrivate, unnamed } of cases)
    test(name, () => {
      assert.equal(preferencesBlockAPart(result), blocked, 'preferences block a part')
      assert.equal(privateOnly(result), onlyPrivate, 'private only')
      assert.deepEqual(seasonUnavailable(result), {
        preferencesBlockAPart: blocked,
        privateOnly: onlyPrivate,
        unnamedOutcome: unnamed,
      })
    })
})

describe('the groups found in some of a part', () => {
  test('with groups named per episode, a named part lists the groups found in any of its files', () => {
    const result = season({
      precise_part_ownership: true,
      have: ['Whole', 'Some'],
      parts: [
        record('Cour 1', { holders: ['Whole'], partial_holders: ['Whole', 'Some'] }),
        record('Cour 2', { partial_holders: ['Some'] }),
      ],
      releases: [release('Cour 1'), release('Cour 2')],
    })
    assert.deepEqual(seasonPart(result, 'Cour 1')?.partialHolders, ['Whole', 'Some'])
    assert.deepEqual(seasonPart(result, 'Cour 2')?.partialHolders, ['Some'])
    assert.deepEqual(seasonPart(result, 'Cour 2')?.holders, [])
  })

  test('without groups named per episode, and for the unnamed part, they are the groups in the season', () => {
    const unscoped = season({
      have: ['Season'],
      parts: [record('Cour 1', { partial_holders: ['Elsewhere'] })],
      releases: [release('Cour 1')],
    })
    assert.deepEqual(seasonPart(unscoped, 'Cour 1')?.partialHolders, ['Season'])
    const whole = season({ precise_part_ownership: true, have: ['Season'], parts: [record('')], releases: [release()] })
    assert.deepEqual(seasonPart(whole, '')?.partialHolders, ['Season'])
  })
})
