import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { Release, ResultItem } from '../shared/contracts.js'
import { seasonParts } from '../shared/season-parts.js'
import { partStatus, savedHistoryStatus, seasonStatus, titleStatus } from '../shared/season-status.js'
import { seasonResult, type SeasonFields } from './support/results.js'

/**
 * What the library says of a season, a part and a title (see "Season status" and "Title status" in `GLOSSARY.md`):
 * the short reading on the chip and card, the precise reading in Details, whether an upgrade is available, and what
 * scan history records.
 */

const release = (fields: Partial<Release> = {}): Release => ({
  kind: 'best',
  releaseGroup: 'Group A',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 1000,
  info_hashes: [],
  torrent_available: true,
  ...fields,
})

const season = (fields: SeasonFields = {}): ResultItem =>
  seasonResult({ key: 'Sonarr:1:2:Show', arr: 'Sonarr', title: 'Show', season: 2, releases: [release()], ...fields })

/** A season SeaDex offers nothing for, for this reason. */
const unavailable = (outcome: 'not_listed' | 'no_releases' | 'private_only' | 'outside_preferences') =>
  season({
    status: outcome === 'no_releases' ? 'uncovered' : 'missing',
    releases: outcome === 'not_listed' || outcome === 'no_releases' ? [] : [release({ excluded_by: 'Excluded' })],
    parts: [{ outcome }],
  })

describe('the status of a season', () => {
  const cases: {
    name: string
    season: ResultItem
    kind: string
    label: string
    precise: string
    preciseKind: string
    upgradeAvailable: boolean
    history: string
  }[] = [
    {
      name: 'a settled season with episodes past every listed release stays partially on SeaDex',
      season: season({
        status: 'partial',
        precise_part_ownership: true,
        parts: [{ settled: true, uncoveredEpisodes: [11, 12] }],
      }),
      kind: 'partial',
      label: 'Partially on SeaDex',
      preciseKind: 'partial',
      precise: 'Partially on SeaDex',
      upgradeAvailable: false,
      history: 'partial',
    },
    {
      name: 'a season SeaDex lists a better release for',
      season: season({ status: 'upgrade', have: ['Old group'] }),
      kind: 'upgrade',
      label: 'Upgrade available',
      preciseKind: 'upgrade',
      precise: 'Upgrade available',
      upgradeAvailable: true,
      history: 'upgrade',
    },
    {
      name: 'a season whose best release the library holds',
      season: season({ status: 'best', parts: [{ settled: true, holders: ['Group A'] }] }),
      kind: 'best',
      label: 'Best owned',
      preciseKind: 'best',
      precise: 'Best owned',
      upgradeAvailable: false,
      history: 'best',
    },
    {
      name: 'a split season held by the season’s groups only, which cannot confirm either cour',
      season: season({
        status: 'best',
        releases: [release({ part: 'Cour 1' }), release({ part: 'Cour 2' })],
        parts: [
          { key: 'Cour 1', settled: true },
          { key: 'Cour 2', settled: true },
        ],
      }),
      kind: 'best',
      label: 'Best owned',
      preciseKind: 'partial',
      precise: 'Ownership unconfirmed',
      upgradeAvailable: false,
      history: 'best',
    },
    {
      name: 'a split season whose files name groups per episode, confirming each cour',
      season: season({
        status: 'best',
        precise_part_ownership: true,
        releases: [release({ part: 'Cour 1' }), release({ part: 'Cour 2' })],
        parts: [
          { key: 'Cour 1', settled: true, holders: ['Group A'] },
          { key: 'Cour 2', settled: true, holders: ['Group A'] },
        ],
      }),
      kind: 'best',
      label: 'Best owned',
      preciseKind: 'best',
      precise: 'Best owned',
      upgradeAvailable: false,
      history: 'best',
    },
    {
      name: 'a season with episodes missing from the library',
      season: season({ status: 'best', missing_episode_count: 2, parts: [{ settled: true }] }),
      kind: 'best',
      label: 'Best owned',
      preciseKind: 'incomplete',
      precise: 'Episodes missing',
      upgradeAvailable: false,
      history: 'best',
    },
    {
      name: 'a season SeaDex lists only some parts of, without an upgrade',
      season: season({
        status: 'partial',
        releases: [release({ part: 'Cour 1' })],
        parts: [
          { key: 'Cour 1', settled: true },
          { key: 'Cour 2', outcome: 'not_listed' },
        ],
      }),
      kind: 'partial',
      label: 'Partially on SeaDex',
      preciseKind: 'partial',
      precise: 'Partially on SeaDex',
      upgradeAvailable: false,
      history: 'partial',
    },
    {
      name: 'a season SeaDex lists only some parts of, with an upgrade, which history counts as an upgrade',
      season: season({
        status: 'partial',
        upgrade_available: true,
        releases: [release({ part: 'Cour 1' })],
        parts: [{ key: 'Cour 1' }, { key: 'Cour 2', outcome: 'not_listed' }],
      }),
      kind: 'partial',
      label: 'Partially on SeaDex',
      preciseKind: 'partial',
      precise: 'Partially on SeaDex',
      upgradeAvailable: true,
      history: 'upgrade',
    },
    {
      name: 'a season SeaDex does not list',
      season: unavailable('not_listed'),
      kind: 'missing',
      label: 'Not on SeaDex',
      preciseKind: 'missing',
      precise: 'Not on SeaDex',
      upgradeAvailable: false,
      history: 'missing',
    },
    {
      name: 'a season whose SeaDex entry lists no releases',
      season: unavailable('no_releases'),
      kind: 'missing',
      label: 'Not on SeaDex',
      preciseKind: 'missing',
      precise: 'Not on SeaDex',
      upgradeAvailable: false,
      history: 'missing',
    },
    {
      name: 'a season whose releases the release preferences all rule out',
      season: unavailable('outside_preferences'),
      kind: 'missing',
      label: 'Outside your preferences',
      preciseKind: 'missing',
      precise: 'Outside your preferences',
      upgradeAvailable: false,
      history: 'missing',
    },
    {
      name: 'a season SeaDex lists only on private trackers',
      season: unavailable('private_only'),
      kind: 'missing',
      label: 'No public release',
      preciseKind: 'missing',
      precise: 'No public release',
      upgradeAvailable: false,
      history: 'missing',
    },
    {
      name: 'a season whose AniList match is unconfirmed',
      season: season({
        status: 'missing',
        match_status: 'unmatched',
        releases: [],
        parts: [{ outcome: 'not_listed' }],
      }),
      kind: 'review',
      label: 'Match needs review',
      preciseKind: 'review',
      precise: 'Match needs review',
      upgradeAvailable: false,
      history: 'review',
    },
    {
      name: 'a season saved before match status, with no AniList entry and nothing listed',
      season: season({ status: 'missing', anilist_id: null, releases: [], parts: [{ outcome: 'not_listed' }] }),
      kind: 'review',
      label: 'Match needs review',
      preciseKind: 'review',
      precise: 'Match needs review',
      upgradeAvailable: false,
      history: 'review',
    },
  ]
  for (const { name, season: result, ...expected } of cases)
    test(name, () => {
      const status = seasonStatus(result)
      assert.deepEqual(
        {
          kind: status.kind,
          label: status.label,
          preciseKind: status.precise.kind,
          precise: status.precise.label,
          upgradeAvailable: status.upgradeAvailable,
          history: status.history,
        },
        expected,
      )
    })
})

describe('the status of a part', () => {
  const cours = (fields: SeasonFields, cour1: Partial<Release>[], cour2: Partial<Release>[]) =>
    season({
      status: 'upgrade',
      releases: [
        ...cour1.map(fields => release({ part: 'Cour 1', ...fields })),
        ...cour2.map(fields => release({ part: 'Cour 2', ...fields })),
      ],
      ...fields,
    })
  const cases: {
    name: string
    season: ResultItem
    parts: { name: string; kind: string; label: string; preciseKind: string; precise: string }[]
  }[] = [
    {
      name: 'a settled part with uncovered episodes reads as partially on SeaDex in Details',
      season: season({
        status: 'partial',
        precise_part_ownership: true,
        parts: [{ settled: true, uncoveredEpisodes: [11, 12] }],
      }),
      parts: [
        {
          name: 'S02',
          kind: 'partial',
          label: 'Partially on SeaDex',
          preciseKind: 'partial',
          precise: 'Partially on SeaDex',
        },
      ],
    },
    {
      name: 'a split season’s settled part reads as best owned, confirmed where files name groups per episode',
      season: cours(
        {
          precise_part_ownership: true,
          parts: [{ key: 'Cour 1', settled: true, holders: ['Group A'] }, { key: 'Cour 2' }],
        },
        [{}],
        [{}],
      ),
      parts: [
        { name: 'Cour 1', kind: 'best', label: 'Best owned', preciseKind: 'best', precise: 'Best owned' },
        {
          name: 'Cour 2',
          kind: 'upgrade',
          label: 'Upgrade available',
          preciseKind: 'upgrade',
          precise: 'Upgrade available',
        },
      ],
    },
    {
      name: 'a settled part the season’s groups cannot confirm reads as ownership unconfirmed in Details',
      season: cours({ parts: [{ key: 'Cour 1', settled: true }, { key: 'Cour 2' }] }, [{}], [{}]),
      parts: [
        { name: 'Cour 1', kind: 'best', label: 'Best owned', preciseKind: 'partial', precise: 'Ownership unconfirmed' },
        {
          name: 'Cour 2',
          kind: 'upgrade',
          label: 'Upgrade available',
          preciseKind: 'upgrade',
          precise: 'Upgrade available',
        },
      ],
    },
    {
      name: 'a part holding an alternative that does not settle it reads as alternative owned',
      season: cours(
        {
          precise_part_ownership: true,
          parts: [
            { key: 'Cour 1', holders: ['Group B'] },
            { key: 'Cour 2', settled: true, holders: ['Group A'] },
          ],
        },
        [{}, { kind: 'alt', releaseGroup: 'Group B', ownership: 'named' }],
        [{}],
      ),
      parts: [
        {
          name: 'Cour 1',
          kind: 'alt',
          label: 'Alternative owned',
          preciseKind: 'upgrade',
          precise: 'Upgrade available',
        },
        { name: 'Cour 2', kind: 'best', label: 'Best owned', preciseKind: 'best', precise: 'Best owned' },
      ],
    },
    {
      name: 'a season holding an alternative that does not settle it reads as alternative owned',
      season: season({
        status: 'upgrade',
        releases: [release(), release({ kind: 'alt', releaseGroup: 'Group B', ownership: 'named' })],
      }),
      parts: [
        {
          name: 'S02',
          kind: 'alt',
          label: 'Alternative owned',
          preciseKind: 'upgrade',
          precise: 'Upgrade available',
        },
      ],
    },
    {
      name: 'a part with neither a best release nor a target has no release details',
      season: cours({}, [{ kind: 'alt' }], [{}]),
      parts: [
        {
          name: 'Cour 1',
          kind: 'upgrade',
          label: 'Upgrade available',
          preciseKind: 'partial',
          precise: 'No release details',
        },
        {
          name: 'Cour 2',
          kind: 'upgrade',
          label: 'Upgrade available',
          preciseKind: 'upgrade',
          precise: 'Upgrade available',
        },
      ],
    },
    {
      name: 'a partially listed season’s parts read as the season, and each unlisted part says why in Details',
      season: cours(
        {
          status: 'partial',
          upgrade_available: true,
          parts: [
            { key: 'Cour 1' },
            { key: 'Cour 2', outcome: 'not_listed' },
            { key: 'Cour 3', outcome: 'private_only' },
            { key: 'Cour 4', outcome: 'outside_preferences' },
          ],
        },
        [{}],
        [],
      ),
      parts: [
        {
          name: 'Cour 1',
          kind: 'partial',
          label: 'Partially on SeaDex',
          preciseKind: 'upgrade',
          precise: 'Upgrade available',
        },
        {
          name: 'Cour 2',
          kind: 'partial',
          label: 'Partially on SeaDex',
          preciseKind: 'missing',
          precise: 'Not on SeaDex',
        },
        {
          name: 'Cour 3',
          kind: 'partial',
          label: 'Partially on SeaDex',
          preciseKind: 'missing',
          precise: 'No public release',
        },
        {
          name: 'Cour 4',
          kind: 'partial',
          label: 'Partially on SeaDex',
          preciseKind: 'missing',
          precise: 'Outside your preferences',
        },
      ],
    },
  ]
  for (const { name, season: result, parts } of cases)
    test(name, () => {
      assert.deepEqual(
        seasonParts(result).map(part => {
          const status = partStatus(result, part)
          return {
            name: part.name,
            kind: status.kind,
            label: status.label,
            preciseKind: status.precise.kind,
            precise: status.precise.label,
          }
        }),
        parts,
      )
    })
})

describe('the status of a title', () => {
  const best = season({ status: 'best', parts: [{ settled: true }] })
  const upgrade = season({ status: 'upgrade' })
  const partial = (upgrade_available: boolean) =>
    season({
      status: 'partial',
      upgrade_available,
      releases: [release({ part: 'Cour 1' })],
      parts: [{ key: 'Cour 1' }, { key: 'Cour 2', outcome: 'not_listed' }],
    })
  const unmatched = season({
    status: 'missing',
    match_status: 'unmatched',
    releases: [],
    parts: [{ outcome: 'not_listed' }],
  })
  const cases: { name: string; seasons: ResultItem[]; kind: string; label: string; upgradeAvailable: boolean }[] = [
    {
      name: 'every season best owned',
      seasons: [best, best],
      kind: 'best',
      label: 'Best owned',
      upgradeAvailable: false,
    },
    {
      name: 'any season with an upgrade, the others best owned',
      seasons: [upgrade, best],
      kind: 'upgrade',
      label: 'Upgrade available',
      upgradeAvailable: true,
    },
    {
      name: 'some seasons on SeaDex and others not',
      seasons: [best, unavailable('not_listed')],
      kind: 'partial',
      label: 'Partially on SeaDex',
      upgradeAvailable: false,
    },
    {
      name: 'an upgradable season beside one whose SeaDex entry lists no releases',
      seasons: [upgrade, unavailable('no_releases')],
      kind: 'partial',
      label: 'Partially on SeaDex',
      upgradeAvailable: true,
    },
    {
      name: 'a season partially on SeaDex, without an upgrade',
      seasons: [partial(false)],
      kind: 'partial',
      label: 'Partially on SeaDex',
      upgradeAvailable: false,
    },
    {
      name: 'a season partially on SeaDex with an upgrade, beside a best owned one',
      seasons: [partial(true), best],
      kind: 'partial',
      label: 'Partially on SeaDex',
      upgradeAvailable: true,
    },
    {
      name: 'no season on SeaDex',
      seasons: [unavailable('not_listed'), unavailable('no_releases')],
      kind: 'missing',
      label: 'Not on SeaDex',
      upgradeAvailable: false,
    },
    {
      name: 'every season outside the release preferences',
      seasons: [unavailable('outside_preferences'), unavailable('outside_preferences')],
      kind: 'missing',
      label: 'Outside your preferences',
      upgradeAvailable: false,
    },
    {
      name: 'every season listed only on private trackers',
      seasons: [unavailable('private_only'), unavailable('private_only')],
      kind: 'missing',
      label: 'No public release',
      upgradeAvailable: false,
    },
    {
      name: 'seasons not on SeaDex for different reasons',
      seasons: [unavailable('outside_preferences'), unavailable('private_only')],
      kind: 'missing',
      label: 'Not on SeaDex',
      upgradeAvailable: false,
    },
    {
      name: 'any season whose match is unconfirmed',
      seasons: [unmatched, upgrade],
      kind: 'review',
      label: 'Match needs review',
      upgradeAvailable: true,
    },
  ]
  for (const { name, seasons, ...expected } of cases)
    test(name, () => {
      const status = titleStatus(seasons)
      assert.deepEqual({ kind: status.kind, label: status.label, upgradeAvailable: status.upgradeAvailable }, expected)
    })
})

describe('why SeaDex offers a season nothing', () => {
  /** A season saved before part records gave a reason: its part reads as listed, with nothing listed. */
  const saved = (status: 'missing' | 'uncovered') => season({ status, releases: [], parts: [{}] })
  const cases: { name: string; season: ResultItem; unavailable: string | undefined }[] = [
    { name: 'a season SeaDex does not list', season: unavailable('not_listed'), unavailable: 'not_listed' },
    { name: 'a season whose entry lists no releases', season: unavailable('no_releases'), unavailable: 'no_releases' },
    {
      name: 'a season listed only on private trackers',
      season: unavailable('private_only'),
      unavailable: 'private_only',
    },
    {
      name: 'a season outside the release preferences',
      season: unavailable('outside_preferences'),
      unavailable: 'outside_preferences',
    },
    { name: 'a season saved without a reason, not on SeaDex', season: saved('missing'), unavailable: 'not_listed' },
    {
      name: 'a season saved without a reason, listing no releases',
      season: saved('uncovered'),
      unavailable: 'no_releases',
    },
    {
      name: 'a split season whose one listed cour is outside the release preferences, as its label says',
      season: season({
        status: 'missing',
        releases: [release({ part: 'Cour 1', excluded_by: 'Excluded' })],
        parts: [
          { key: 'Cour 1', outcome: 'outside_preferences' },
          { key: 'Cour 2', outcome: 'not_listed' },
        ],
      }),
      unavailable: 'outside_preferences',
    },
    { name: 'a season on SeaDex', season: season({ status: 'upgrade' }), unavailable: undefined },
    {
      name: 'a season whose match is unconfirmed',
      season: season({
        status: 'missing',
        match_status: 'unmatched',
        releases: [],
        parts: [{ outcome: 'not_listed' }],
      }),
      unavailable: undefined,
    },
  ]
  for (const { name, season: result, unavailable: expected } of cases)
    test(name, () => assert.equal(seasonStatus(result).unavailable, expected))
})

describe('a status saved in scan history', () => {
  const rows: Array<[string, string | undefined]> = [
    ['upgrade', 'upgrade'],
    ['best', 'best'],
    ['partial', 'partial'],
    ['missing', 'missing'],
    ['uncovered', 'missing'],
    ['review', 'review'],
    ['unknown', undefined],
  ]
  for (const [saved, expected] of rows) test(saved, () => assert.equal(savedHistoryStatus(saved), expected))
})

describe('ignored seasons and parts', () => {
  const best = season({ status: 'best', parts: [{ settled: true }] })
  /** A season whose upgrade the user ignored, as the results give it with the ignore rules applied. */
  const ignoredUpgrade = season({ status: 'upgrade', excluded: true, parts: [{ ignored: true }] })
  const titleReading = (seasons: ResultItem[]) => {
    const status = titleStatus(seasons)
    return { kind: status.kind, label: status.label, upgradeAvailable: status.upgradeAvailable }
  }

  test('a title with an ignored season and best owned ones reads best owned, as To LOVE-Ru does', () => {
    assert.deepEqual(titleReading([ignoredUpgrade, best, best, best]), {
      kind: 'best',
      label: 'Best owned',
      upgradeAvailable: false,
    })
  })

  test('a title whose every season is ignored reads ignored, as Horimiya: The Missing Pieces does', () => {
    assert.deepEqual(titleReading([ignoredUpgrade]), { kind: 'ignored', label: 'Ignored', upgradeAvailable: false })
  })

  const seasonReading = (result: ResultItem) => {
    const status = seasonStatus(result)
    return {
      kind: status.kind,
      label: status.label,
      precise: status.precise.label,
      upgradeAvailable: status.upgradeAvailable,
      history: status.history,
    }
  }

  test('an ignored season with an upgrade reads ignored, and still has the upgrade available that history records', () => {
    assert.deepEqual(seasonReading(ignoredUpgrade), {
      kind: 'ignored',
      label: 'Ignored',
      precise: 'Upgrade available',
      upgradeAvailable: true,
      history: 'upgrade',
    })
  })

  test('an ignored season without an upgrade reads as it always did', () => {
    const ignoredBest = season({ status: 'best', excluded: true, parts: [{ settled: true, ignored: true }] })
    assert.deepEqual(seasonReading(ignoredBest), seasonReading({ ...ignoredBest, excluded: false }))
    assert.equal(seasonReading(ignoredBest).kind, 'best')
    const ignoredMissing = { ...unavailable('not_listed'), excluded: true }
    assert.deepEqual(seasonReading(ignoredMissing), seasonReading(unavailable('not_listed')))
  })

  /** A split season whose upgrade is in Cour 2, the cours ignored as given. */
  const cours = (cour1: { settled?: boolean; ignored?: boolean }, cour2: { ignored?: boolean }) =>
    season({
      status: 'upgrade',
      precise_part_ownership: true,
      releases: [release({ part: 'Cour 1' }), release({ part: 'Cour 2' })],
      parts: [
        { key: 'Cour 1', holders: cour1.settled ? ['Group A'] : [], ...cour1 },
        { key: 'Cour 2', ...cour2 },
      ],
    })

  test('a season whose upgrade is only in ignored parts reads as its other parts do', () => {
    const result = cours({ settled: true }, { ignored: true })
    assert.deepEqual(seasonReading(result), {
      kind: 'best',
      label: 'Best owned',
      precise: 'Upgrade available',
      upgradeAvailable: true,
      history: 'upgrade',
    })
    assert.deepEqual(titleReading([result]), { kind: 'best', label: 'Best owned', upgradeAvailable: false })
  })

  test('a season whose every part with an upgrade is ignored, and that has no other part, reads ignored', () => {
    const result = cours({ ignored: true }, { ignored: true })
    assert.equal(seasonReading(result).kind, 'ignored')
    assert.deepEqual(titleReading([result]), { kind: 'ignored', label: 'Ignored', upgradeAvailable: false })
  })

  test('a season with an upgrade in a part that is not ignored still reads upgrade available', () => {
    const result = cours({}, { ignored: true })
    assert.equal(seasonReading(result).kind, 'upgrade')
    assert.deepEqual(titleReading([result]), {
      kind: 'upgrade',
      label: 'Upgrade available',
      upgradeAvailable: true,
    })
  })

  /** A season SeaDex lists only Cour 1 of, with an upgrade there; Cour 2 is outside the release preferences. */
  const partlyListed = (fields: SeasonFields, cour1: { ignored?: boolean } = {}) =>
    season({
      status: 'partial',
      upgrade_available: true,
      releases: [release({ part: 'Cour 1' })],
      parts: [
        { key: 'Cour 1', ...cour1 },
        { key: 'Cour 2', outcome: 'outside_preferences' },
      ],
      ...fields,
    })

  test('a partly listed season whose upgrade is in an ignored part reads as the part SeaDex offers nothing', () => {
    const status = seasonStatus(partlyListed({}, { ignored: true }))
    assert.deepEqual(
      { kind: status.kind, label: status.label, unavailable: status.unavailable, history: status.history },
      { kind: 'missing', label: 'Outside your preferences', unavailable: 'outside_preferences', history: 'upgrade' },
    )
  })

  test('an ignored season partly on SeaDex with an upgrade reads as when only its listed part is ignored', () => {
    const reading = (result: ResultItem) => {
      const status = seasonStatus(result)
      return {
        kind: status.kind,
        label: status.label,
        unavailable: status.unavailable,
        upgradeIgnored: status.upgradeIgnored,
      }
    }
    assert.deepEqual(reading(partlyListed({ excluded: true })), reading(partlyListed({}, { ignored: true })))
    assert.equal(reading(partlyListed({ excluded: true })).label, 'Outside your preferences')
  })

  test('an ignored season reads as its parts without an upgrade, as when only its parts with one are ignored', () => {
    const result = { ...cours({ settled: true }, {}), excluded: true }
    assert.deepEqual(seasonReading(result), seasonReading(cours({ settled: true }, { ignored: true })))
    assert.equal(seasonReading(result).kind, 'best')
  })

  const partReadings = (result: ResultItem) =>
    seasonParts(result).map(part => {
      const status = partStatus(result, part)
      return { name: part.name, kind: status.kind, label: status.label, precise: status.precise.label }
    })

  test('a part whose upgrade is ignored reads ignored, and Details still say the upgrade is available', () => {
    assert.deepEqual(partReadings(cours({ settled: true }, { ignored: true })), [
      { name: 'Cour 1', kind: 'best', label: 'Best owned', precise: 'Best owned' },
      { name: 'Cour 2', kind: 'ignored', label: 'Ignored', precise: 'Upgrade available' },
    ])
    assert.deepEqual(partReadings(ignoredUpgrade), [
      { name: 'S02', kind: 'ignored', label: 'Ignored', precise: 'Upgrade available' },
    ])
  })

  test('the parts of an ignored season read ignored where they have an upgrade, and as before where they have none', () => {
    assert.deepEqual(partReadings({ ...cours({ settled: true }, {}), excluded: true }), [
      { name: 'Cour 1', kind: 'best', label: 'Best owned', precise: 'Best owned' },
      { name: 'Cour 2', kind: 'ignored', label: 'Ignored', precise: 'Upgrade available' },
    ])
  })
})
