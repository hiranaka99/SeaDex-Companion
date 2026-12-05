import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { PartOutcome, Release, ResultItem } from '../shared/contracts.js'
import { seasonPart, seasonParts } from '../shared/season-parts.js'
import { releaseOverview, releaseQuality, unavailableText } from '../frontend/src/release-status.js'
import { seasonResult, type PartFixture } from './support/results.js'

const best: Release = {
  kind: 'best',
  releaseGroup: 'sam',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 200,
  info_hashes: ['a'.repeat(40)],
  torrent_available: true,
}
const fields: Partial<ResultItem> = {
  key: 'Sonarr:1:1',
  group_id: 1,
  arr: 'Sonarr',
  title: 'Example',
  season: 1,
  match_status: 'matched',
  have: ['sam'],
  local_size: 200,
  best_group: 'sam',
  best_size: 200,
}
const season = seasonResult({
  ...fields,
  status: 'best',
  releases: [{ ...best, ownership: 'named' }],
  parts: [{ settled: true, holders: ['sam'] }],
})
const splitParts: PartFixture[] = [
  { key: 'Cour 1', settled: true, holders: ['sam'] },
  { key: 'Cour 2', holders: ['Other'] },
]
/** A two-cour season whose first cour the library settles; the fields given replace the season's own. */
const splitSeason = (overrides: Partial<ResultItem> = {}, parts = splitParts) =>
  seasonResult({
    ...fields,
    precise_part_ownership: true,
    status: 'upgrade',
    releases: [
      { ...best, part: 'Cour 1', ownership: 'named' },
      { ...best, part: 'Cour 2' },
    ],
    ...overrides,
    parts,
  })
const split = splitSeason()
const part = (result: ResultItem, key: string) => {
  const found = seasonPart(result, key)
  assert.ok(found, `${key} is a part of the season`)
  return found
}

test('best ownership requires every cour, and a matching alternative cannot imply best', () => {
  assert.equal(releaseQuality(split).kind, 'upgrade')
  assert.equal(releaseQuality(split, part(split, 'Cour 1')).kind, 'best')
  assert.equal(releaseQuality(split, part(split, 'Cour 2')).kind, 'upgrade')
  const ownsAlternative = seasonResult({
    ...fields,
    status: 'upgrade',
    have: ['Other'],
    releases: [best, { ...best, kind: 'alt', releaseGroup: 'Other', ownership: 'named' }],
    parts: [{ holders: ['Other'] }],
  })
  assert.equal(releaseQuality(ownsAlternative).label, 'Upgrade available')
})

test('complete ownership is not inferred from groups found in some cour files', () => {
  const incomplete = splitSeason({}, [splitParts[0], { key: 'Cour 2', holders: [], partialHolders: ['sam'] }])
  assert.deepEqual(part(incomplete, 'Cour 2').partialHolders, ['sam'])
  assert.equal(releaseQuality(incomplete, part(incomplete, 'Cour 2')).kind, 'upgrade')
  assert.notEqual(releaseOverview([incomplete], 'Sonarr').kind, 'best')
  const unscoped = splitSeason({ precise_part_ownership: false, have: ['sam'] })
  assert.notEqual(releaseQuality(unscoped, part(unscoped, 'Cour 1')).kind, 'best')
  const legacyBest = splitSeason({ precise_part_ownership: false, have: ['sam'], status: 'best' })
  assert.notEqual(releaseQuality(legacyBest, part(legacyBest, 'Cour 1')).kind, 'best')
  assert.notEqual(
    releaseOverview([legacyBest], 'Sonarr').kind,
    'best',
    'Legacy season-wide group names do not prove each cour is complete',
  )
  assert.equal(
    releaseQuality(legacyBest).label,
    'Ownership unconfirmed',
    'Without groups named per episode, ownership is judged from the season and stays unconfirmed',
  )
})

test('a complete best alternative for each cour is sufficient, even with multiple best choices', () => {
  const owned = splitSeason(
    {
      status: 'best',
      releases: [
        split.releases[0],
        { ...best, part: 'Cour 2', ownership: 'named' },
        { ...best, part: 'Cour 2', releaseGroup: 'Another best' },
      ],
    },
    [
      { key: 'Cour 1', settled: true, holders: ['sam'] },
      { key: 'Cour 2', settled: true, holders: ['sam'] },
    ],
  )
  assert.equal(releaseQuality(owned).label, 'Best owned')
  assert.equal(releaseOverview([owned], 'Sonarr').title, 'Best release owned')
  const ignored = seasonResult({
    ...owned,
    excluded: true,
    parts: [
      { key: 'Cour 1', settled: true, holders: ['sam'] },
      { key: 'Cour 2', settled: true, holders: ['sam'], ignored: true },
    ],
  })
  assert.equal(releaseQuality(ignored).kind, 'best', 'Exclusions change download scope, not quality')
})

test('unavailable cours and their current files stay visible and cannot turn the season green', () => {
  const partial = splitSeason({ status: 'partial', upgrade_available: false, releases: [split.releases[0]] }, [
    splitParts[0],
    { key: 'Cour 2', outcome: 'not_listed', holders: ['Other'] },
  ])
  const cours = seasonParts(partial)
  assert.deepEqual(
    cours.map(cour => cour.name),
    ['Cour 1', 'Cour 2'],
  )
  assert.equal(unavailableText(partial, cours[1]), 'Not listed on SeaDex')
  assert.deepEqual(cours[1].partialHolders, ['Other'])
  assert.equal(releaseQuality(partial, cours[1]).kind, 'missing')
  assert.equal(releaseOverview([partial, season], 'Sonarr').kind, 'partial')
})

test('cour grouping merges nonadjacent releases and uses numeric order', () => {
  const courSeason = seasonResult({
    ...fields,
    status: 'best',
    releases: [
      { ...best, part: 'Cour 10' },
      { ...best, part: 'Cour 2' },
      { ...best, kind: 'alt', part: 'Cour 10' },
    ],
  })
  const cours = seasonParts(courSeason)
  assert.deepEqual(
    cours.map(cour => [cour.name, cour.releases.map(({ index }) => index)]),
    [
      ['Cour 2', [1]],
      ['Cour 10', [0, 2]],
    ],
  )
})

test('missing episodes and uncertain mappings override best group names', () => {
  const incomplete = { ...season, missing_episode_count: 2 }
  assert.equal(releaseQuality(incomplete).kind, 'incomplete')
  assert.equal(releaseOverview([season, incomplete], 'Sonarr').title, 'Your library has missing episodes')
  const unmatched = { ...season, status: 'upgrade' as const, match_status: 'unmatched' as const }
  assert.equal(releaseQuality(unmatched).kind, 'review')
  assert.equal(releaseQuality(unmatched).label, 'Match needs review')
  assert.deepEqual(seasonParts(unmatched), [], 'An unmatched season shows no parts')
  const summary = releaseOverview([unmatched, season], 'Sonarr')
  assert.equal(summary.title, '1 season needs a match review')
  assert.ok(!summary.description.includes('upgradable'), 'Uncertain recommendations are not counted as upgrades')
})

test('summaries use movie terminology and do not claim ownership without release evidence', () => {
  const movie = { ...season, arr: 'Radarr' as const, season: 0 }
  assert.equal(
    releaseOverview([movie, { ...movie, key: 'other' }], 'Radarr').title,
    'Best releases owned for all 2 movies',
  )
  assert.equal(releaseQuality({ ...season, releases: [] }).kind, 'partial')
  const missing = { ...season, status: 'missing' as const, releases: [] }
  assert.equal(releaseOverview([missing], 'Sonarr').title, 'No releases found on SeaDex')
})

describe('a part is described by its outcome', () => {
  const cases: { outcome: PartOutcome; label: string }[] = [
    { outcome: 'not_listed', label: 'Not on SeaDex' },
    { outcome: 'no_releases', label: 'Not on SeaDex' },
    { outcome: 'none_in_scope', label: 'Not on SeaDex' },
    { outcome: 'private_only', label: 'No public release' },
    { outcome: 'outside_preferences', label: 'Outside your preferences' },
  ]
  for (const { outcome, label } of cases)
    test(`${outcome} reads "${label}"`, () => {
      const result = splitSeason({ status: 'partial' }, [splitParts[0], { key: 'Cour 2', outcome }])
      assert.deepEqual(releaseQuality(result, part(result, 'Cour 2')), { kind: 'missing', label })
    })

  test('a part need not be called a cour to be a part', () => {
    const result = seasonResult({
      ...fields,
      status: 'partial',
      releases: [{ ...best, part: 'Part 1', ownership: 'named' }],
      precise_part_ownership: true,
      parts: [
        { key: 'Part 1', settled: true, holders: ['sam'] },
        { key: 'Part 2', outcome: 'not_listed' },
      ],
    })
    assert.deepEqual(
      seasonParts(result).map(cour => cour.name),
      ['Part 1', 'Part 2'],
    )
    assert.equal(releaseQuality(result, part(result, 'Part 2')).label, 'Not on SeaDex')
  })

  test("a single-part season's unnamed part gives its own outcome", () => {
    const result = seasonResult({ ...fields, status: 'missing', parts: [{ outcome: 'private_only' }] })
    assert.equal(releaseQuality(result, part(result, '')).label, 'No public release')
    assert.equal(releaseQuality(result).label, 'No public release')
  })
})

describe('a season is described by what its parts say', () => {
  const missing = (outcomes: PartOutcome[]) =>
    seasonResult({
      ...fields,
      status: 'missing',
      have: [],
      parts: outcomes.map((outcome, index) => ({ key: `Cour ${index + 1}`, outcome })),
    })
  const cases: { name: string; outcomes: PartOutcome[]; label: string; title: string }[] = [
    {
      name: 'preferences block a part',
      outcomes: ['outside_preferences', 'not_listed'],
      label: 'Outside your preferences',
      title: 'No listed release fits your preferences',
    },
    {
      name: 'every unavailable part is private only',
      outcomes: ['private_only', 'private_only'],
      label: 'No public release',
      title: 'No release on a public tracker',
    },
    {
      name: 'a private-only part beside one outside the preferences',
      outcomes: ['private_only', 'outside_preferences'],
      label: 'Outside your preferences',
      title: 'No listed release fits your preferences',
    },
    {
      name: 'a private-only part beside one SeaDex does not list',
      outcomes: ['private_only', 'not_listed'],
      label: 'Not on SeaDex',
      title: 'No releases found on SeaDex',
    },
  ]
  for (const { name, outcomes, label, title } of cases)
    test(name, () => {
      const result = missing(outcomes)
      assert.equal(releaseQuality(result).label, label)
      assert.equal(releaseOverview([result], 'Sonarr').title, title)
    })

  test('the overview counts each kind of missing season apart', () => {
    const description = releaseOverview(
      [missing(['outside_preferences']), missing(['private_only']), missing(['not_listed']), season],
      'Sonarr',
    ).description
    assert.equal(
      description,
      '1 best owned · 1 not on SeaDex · 1 outside your preferences · 1 without a public release',
    )
  })
})

describe('preferences and episode numbering', () => {
  test('a part the library settles is owned, though the preferences rule out its releases', () => {
    const result = splitSeason(
      {
        status: 'best',
        releases: [
          { ...best, part: 'Cour 1', ownership: 'named', excluded_by: 'Not dual audio', excluded_kind: 'preferences' },
          { ...best, part: 'Cour 2', ownership: 'named', excluded_by: 'Not dual audio', excluded_kind: 'preferences' },
        ],
      },
      [
        { key: 'Cour 1', settled: true, holders: ['sam'] },
        { key: 'Cour 2', settled: true, holders: ['sam'] },
      ],
    )
    assert.equal(releaseQuality(result, part(result, 'Cour 2')).label, 'Best owned')
    assert.equal(releaseQuality(result).label, 'Best owned')
  })

  test('a part whose SeaDex pick is ruled out only for its episode numbering keeps its upgrade', () => {
    const result = splitSeason({
      releases: [
        { ...best, part: 'Cour 1', ownership: 'named' },
        { ...best, part: 'Cour 2', excluded_by: 'Episode numbering differs', excluded_kind: 'episode_order' },
      ],
    })
    assert.equal(releaseQuality(result, part(result, 'Cour 2')).label, 'Upgrade available')
    assert.equal(releaseQuality(result).label, 'Upgrade available')
  })
})

describe('the release details say why SeaDex offers a part nothing', () => {
  const PREFERENCES_COUR =
    'SeaDex lists releases for this cour, but your release preferences exclude all of them. Each release below says why.'
  const PREFERENCES_SEASON =
    'SeaDex lists releases for this season, but your release preferences exclude all of them. Each release below says why.'
  const PRIVATE_SEASON =
    'SeaDex lists releases for this season only on private trackers, which are turned off in Release preferences.'
  const cases: { outcome: PartOutcome; cour: string; season: string; splitCour?: string; splitSeason?: string }[] = [
    { outcome: 'not_listed', cour: 'Not listed on SeaDex', season: 'Not listed on seadex.moe.' },
    {
      outcome: 'no_releases',
      cour: 'No releases available on SeaDex',
      season: 'This season has no releases on SeaDex.',
    },
    {
      outcome: 'none_in_scope',
      cour: 'No release candidates available',
      season: 'No release candidates available',
      // A split season's part with no releases for it keeps the words of a part SeaDex lists none for.
      splitCour: 'No releases available on SeaDex',
      splitSeason: 'This season has no releases on SeaDex.',
    },
    { outcome: 'private_only', cour: 'No release on a public tracker', season: PRIVATE_SEASON },
    { outcome: 'outside_preferences', cour: PREFERENCES_COUR, season: PREFERENCES_SEASON },
  ]
  for (const { outcome, cour, season: whole, splitCour = cour, splitSeason: splitWhole = whole } of cases)
    test(`${outcome}, of a cour and of a single-part season`, () => {
      const courResult = splitSeason({ status: 'partial' }, [splitParts[0], { key: 'Cour 2', outcome }])
      assert.equal(unavailableText(courResult, part(courResult, 'Cour 2')), cour)
      const single = seasonResult({ ...fields, status: 'uncovered', parts: [{ outcome }] })
      assert.equal(unavailableText(single, part(single, '')), whole)
      const splitCourResult = { ...courResult, split_seasons: [1, 2] }
      assert.equal(unavailableText(splitCourResult, part(splitCourResult, 'Cour 2')), splitCour)
      const splitSingle = { ...single, split_seasons: [1, 2] }
      assert.equal(unavailableText(splitSingle, part(splitSingle, '')), splitWhole)
    })

  test('a listed part has nothing to explain', () => {
    assert.equal(unavailableText(split, part(split, 'Cour 1')), undefined)
    assert.equal(unavailableText(season, part(season, '')), undefined)
  })
})
