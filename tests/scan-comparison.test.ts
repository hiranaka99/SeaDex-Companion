import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildScanHistoryEntry } from '../server/history.js'
import { compareScans, type ScanComparison } from '../server/scan-comparison.js'
import { createScanService } from '../server/scan.js'
import { scanCoordinator } from '../server/scan-coordinator.js'
import { currentResults } from '../server/current-results.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { resetRuntimeForTests } from './support/runtime.js'
import { resultItem, seasonResult, seedResults, type PartFixture, type SeasonFields } from './support/results.js'
import type { Release, ResultItem } from '../shared/contracts.js'

const release = (group: string, changes: Partial<Release> = {}): Release => ({
  kind: 'best',
  releaseGroup: group,
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 100,
  info_hashes: [group.charAt(0).toLowerCase().repeat(40)],
  torrent_available: true,
  ...changes,
})
const season = (changes: SeasonFields = {}): ResultItem =>
  seasonResult({
    key: 'Sonarr:42:1:Best',
    library_key: 'Sonarr:item10',
    group_id: 42,
    anilist_id: 42,
    arr: 'Sonarr',
    title: 'Show',
    season: 1,
    status: 'best',
    have: ['Best'],
    local_size: 1000,
    best_group: 'Best',
    releases: [release('Best')],
    ...changes,
  })

test('a season is matched to the previous season with the same library item and season number', () => {
  const previous = [season(), season({ season: 2, key: 'Sonarr:42:2:Best' })]
  const current = [season({ season: 2, key: 'Sonarr:42:2:Best', title: 'Renamed' }), season({ title: 'Renamed' })]
  const comparison = compareScans(previous, current)
  assert.deepEqual(
    comparison.seasons.map(entry => [entry.current.season, entry.previous?.season]),
    [
      [2, 2],
      [1, 1],
    ],
  )
  assert.equal(comparison.seasons[1].previous, previous[0])
  assert.deepEqual(comparison.removed, [])
})

test('a title re-added to Sonarr under a new item ID is matched by its source, title and season', () => {
  const previous = [season()]
  const readded = season({ library_key: 'Sonarr:item99', key: 'Sonarr:42:1:Best:new' })
  const comparison = compareScans(previous, [readded])
  assert.equal(comparison.seasons[0].previous, previous[0])
  assert.deepEqual(comparison.removed, [], 'The old item is the same title, not a removed one')
})

test('a re-added title is matched across case, punctuation and accents, and never to a title that differs', () => {
  const matched = (before: string, after: string) => {
    const comparison = compareScans(
      [season({ title: before })],
      [season({ title: after, library_key: 'Sonarr:item99' })],
    )
    return comparison.seasons[0].previous !== null
  }
  for (const [before, after] of [
    ['Frieren: Beyond Journey’s End', "FRIEREN - Beyond Journey's End"],
    ['Pokémon', 'Pokemon'],
    ['千と千尋の神隠し', '千と千尋の神隠し'],
    ['【推しの子】', '推しの子'],
    ['☆', '☆'],
  ])
    assert.equal(matched(before, after), true, `${before} and ${after}`)
  for (const [before, after] of [
    ['千と千尋の神隠し', 'もののけ姫'],
    ['Мой сосед Тоторо', 'Ходячий замок'],
    ['ハハ', 'パパ'],
    ['☆', '♪'],
  ])
    assert.equal(matched(before, after), false, `${before} and ${after}`)
})

test('the same title in two library instances is matched within its own instance only', () => {
  const main = season({ library_key: 'Sonarr:item10' })
  const uhd = season({ library_key: 'Sonarr@uhd:item10', instance: 'uhd', instance_name: 'Sonarr 4K' })
  const comparison = compareScans([main, uhd], [uhd, main])
  assert.deepEqual(
    comparison.seasons.map(entry => entry.previous),
    [uhd, main],
  )
  const added = compareScans([main], [main, uhd])
  assert.equal(added.seasons[1].previous, null)
})

test('a title whose previous item is still in the library is never matched to it by title', () => {
  const kept = season()
  const sameName = season({ library_key: 'Sonarr:item11', key: 'Sonarr:43:1:Best', group_id: 43, anilist_id: 43 })
  const comparison = compareScans([kept], [kept, sameName])
  assert.deepEqual(
    comparison.seasons.map(entry => entry.previous),
    [kept, null],
    'A second series with the same title is new, not the other series moved',
  )
  const twice = compareScans(
    [kept],
    [season({ library_key: 'Sonarr:item11' }), season({ library_key: 'Sonarr:item12' })],
  )
  assert.deepEqual(
    twice.seasons.map(entry => entry.previous),
    [kept, null],
    'One previous season is matched by title once',
  )
})

const replaced = () => season({ status: 'upgrade', have: ['Weekly'], local_size: 700 })

test('a season compares its releases with the previous season', () => {
  const alternative = release('Alt', { kind: 'alt' })
  const comparison = compareScans([season()], [season({ releases: [release('Best'), alternative] })])
  assert.deepEqual(
    comparison.seasons[0].releaseChanges.map(change => change.kind),
    ['alternative'],
  )
  assert.equal(comparison.seasons[0].regression, null)
  const added = compareScans([], [season()])
  assert.deepEqual(added.seasons[0], {
    current: added.seasons[0].current,
    previous: null,
    replaces: null,
    rematchedByHand: false,
    releaseChanges: [],
    newBest: [],
    libraryChanges: ['Newly added to your library'],
    regression: null,
    endedIgnores: [],
    baseline: true,
  })
  assert.equal(added.firstScan, true, 'Without previous results the scan is the first one')
})

test('a baseline scan keeps its release changes but reports no regressions', () => {
  const comparison = compareScans([season()], [replaced()], { settingsChanged: true })
  assert.equal(comparison.seasons[0].baseline, true)
  assert.equal(comparison.seasons[0].previous?.status, 'best')
  assert.equal(comparison.seasons[0].regression, null)
  const changed = compareScans([season()], [season({ best_group: 'Newer', releases: [release('Newer')] })], {
    settingsChanged: true,
  })
  assert.notDeepEqual(changed.seasons[0].releaseChanges, [])
})

test('a private release held for one of two parts is no SeaDex change in public-tracker mode', () => {
  const first = release('Best', { part: 'Cour 1', target: true })
  const held = release('Priv', { part: 'Cour 2', tracker: 'AB', info_hashes: [], torrent_available: false })
  const both = (settled: boolean, changes: SeasonFields) =>
    season({
      best_group: 'Best + Priv',
      releases: [first, held],
      parts: [
        { key: 'Cour 1', settled },
        { key: 'Cour 2', settled: true, notes: 'Only Priv has the uncut version.' },
      ],
      ...changes,
    })
  const publicPart = (settled: boolean, changes: SeasonFields) =>
    season({
      status: 'partial',
      releases: [first],
      parts: [
        { key: 'Cour 1', settled },
        { key: 'Cour 2', outcome: 'private_only' },
      ],
      ...changes,
    })
  const compare = (previous: ResultItem, current: ResultItem) =>
    compareScans([previous], [current], { publicOnly: true })

  const replaced = compare(
    both(true, { have: ['Best', 'Priv'] }),
    publicPart(true, { have: ['Best', 'Weekly'], local_size: 900 }),
  )
  assert.deepEqual(replaced.seasons[0].releaseChanges, [])
  assert.equal(replaced.seasons[0].regression?.description, 'Your files changed: Best, Priv → Best, Weekly')

  const imported = compare(
    publicPart(false, { have: ['Weekly'], upgrade_available: true }),
    both(false, { have: ['Priv', 'Weekly'], status: 'upgrade' }),
  )
  assert.deepEqual(buildScanHistoryEntry(imported, 'today').changes, [], 'The upgrade of Cour 1 stands as it did')
})

test('a season is found again by the result readers hold, which may be a copy', () => {
  const comparison = compareScans([season()], [replaced()])
  assert.equal(comparison.seasonOf({ ...replaced(), excluded: true })?.regression?.kind, 'regression')
  assert.equal(comparison.seasonOf(season({ library_key: 'Sonarr:item77', title: 'Other' })), undefined)
})

test('a large library is compared in one pass', () => {
  const results = Array.from({ length: 3000 }, (_, index) =>
    resultItem({
      key: `Sonarr:${index}:1:Group`,
      library_key: `Sonarr:item${index}`,
      arr: 'Sonarr',
      title: `Anime ${index}`,
      season: 1,
    }),
  )
  const started = performance.now()
  const comparison = compareScans(results, results)
  assert.equal(comparison.seasons.filter(entry => entry.previous === entry.current).length, results.length)
  assert.equal(comparison.seasonOf(resultItem({ arr: 'Radarr', title: 'Unknown', season: 0 })), undefined)
  assert.ok(performance.now() - started < 1000, 'Matching a large library must not be quadratic')
})

test('a scan hands one comparison to release changes, history and notifications', async () => {
  resetRuntimeForTests()
  const previous = season({ arr: 'Sonarr' })
  await seedResults([previous])
  const received: ScanComparison[] = []
  let notified: ResultItem[] = []
  try {
    await createScanService({
      seadexBest: async () => new Map(),
      localItems: async () => [],
      loadUserRules: () => ({ mappings: {}, exclusions: [] }),
      onScanFinished: () => {},
      syncArrTags: async () => ({ updated: 0, errors: {} }) as never,
      settleImports: () => 0,
      recordReleaseChanges: async comparison => {
        received.push(comparison)
      },
      recordScanHistory: async comparison => {
        received.push(comparison)
        return {} as never
      },
      autoNotifyNew: async (_config, results, comparison) => {
        notified = results
        received.push(comparison)
        return 0
      },
    }).run(DEFAULT_CONFIG)
    await scanCoordinator().postScanSettled()
    assert.equal(received.length, 3)
    assert.ok(received.every(comparison => comparison === received[0]))
    assert.deepEqual(notified, currentResults().results, 'Notifications read the scan results they are given')
    assert.equal(received[0].removed[0]?.title, previous.title, 'The title no longer in Sonarr was removed')
  } finally {
    resetRuntimeForTests()
  }
})

test('seasons that share an identity are each matched to one previous season, in order', () => {
  const first = season({ key: 'first', best_group: 'One' })
  const second = season({ key: 'second', best_group: 'Two' })
  const comparison = compareScans([first, second], [first, second])
  assert.deepEqual(
    comparison.seasons.map(entry => entry.previous),
    [first, second],
    'The previous results compared with themselves change nothing',
  )
  assert.deepEqual(comparison.removed, [])
  assert.deepEqual(compareScans([first, second], [first]).removed, [second])
})

test('a part stops being available only when SeaDex stops offering it, not when the preferences rule it out', () => {
  const lines = (previous: ResultItem, current: ResultItem) => {
    const { releaseChanges, libraryChanges } = compareScans([previous], [current]).seasons[0]
    return { seadex: releaseChanges.map(change => change.description), library: libraryChanges }
  }
  const listed = season({ parts: [{}] })
  const unlisted = season({ status: 'missing', releases: [], parts: [{ outcome: 'not_listed' }] })
  assert.deepEqual(lines(listed, unlisted), {
    seadex: ['Best release removed: Best', 'No longer available on SeaDex'],
    library: [],
  })
  assert.deepEqual(lines(unlisted, listed), { seadex: ['New best release: Best', 'Now covered'], library: [] })
  assert.deepEqual(
    [compareScans([listed], [unlisted]), compareScans([unlisted], [listed])].map(({ seasons }) =>
      seasons[0].releaseChanges.map(({ kind, part }) => [kind, part]),
    ),
    [
      [
        ['removed', ''],
        ['removed', ''],
      ],
      [
        ['best', ''],
        ['updated', ''],
      ],
    ],
  )
  const ruledOut = season({ status: 'missing', best_group: null, parts: [{ outcome: 'outside_preferences' }] })
  assert.deepEqual(lines(unlisted, ruledOut), {
    seadex: ['New best release: Best', 'Now covered'],
    library: ['No listed release fits your release preferences'],
  })
  assert.deepEqual(lines(listed, ruledOut), {
    seadex: [],
    library: ['No listed release fits your release preferences'],
  })
  assert.deepEqual(lines(ruledOut, listed), { seadex: [], library: [] })
  const split = (outcomes: PartFixture['outcome'][]) =>
    season({
      status: 'partial',
      releases: [release('Best', { part: 'Cour 1' })],
      parts: outcomes.map((outcome, index) => ({ key: `Cour ${index + 1}`, outcome })),
    })
  assert.deepEqual(
    lines(split(['listed', 'listed', 'listed']), split(['outside_preferences', 'no_releases', 'listed'])),
    { seadex: ['No longer available on SeaDex'], library: ['No listed release fits your release preferences'] },
  )
  assert.deepEqual(
    lines(split(['outside_preferences', 'listed', 'listed']), split(['outside_preferences', 'no_releases', 'listed'])),
    { seadex: ['No longer available on SeaDex'], library: [] },
    'A part already outside the preferences is not announced again',
  )
})

test('files that stop matching a listed release are a change in the library, not on SeaDex', () => {
  const mismatched = season({ status: 'upgrade', releases: [release('Best', { ownership: 'mismatched' })] })
  const [compared] = compareScans([season({ status: 'upgrade', have: ['Weekly'] })], [mismatched]).seasons
  assert.deepEqual(compared.releaseChanges, [])
  assert.deepEqual(compared.libraryChanges, ['Your Best files differ from the listed release'])
  assert.deepEqual(compareScans([mismatched], [mismatched]).seasons[0].libraryChanges, [])
})

test('a target the preferences or the files move is not recorded as a changed best release', () => {
  const releases = (target: string) => ['Remux', 'Encode'].map(group => release(group, { target: group === target }))
  const picks = (group: string) => season({ status: 'upgrade', best_group: group, releases: releases(group) })
  for (const settingsChanged of [true, false]) {
    const comparison = compareScans([picks('Remux')], [picks('Encode')], { settingsChanged })
    assert.deepEqual(comparison.seasons[0].newBest, [])
    assert.deepEqual(buildScanHistoryEntry(comparison, 'today').changes, [])
  }
})

test('only a group SeaDex newly marks best counts as a new best release', () => {
  const newBest = (previous: Release[], current: Release[]) =>
    compareScans([season({ releases: previous })], [season({ releases: current })]).seasons[0].newBest
  const [best, other] = [release('Best'), release('Other')]
  const alternative = release('Other', { kind: 'alt' })
  assert.deepEqual(newBest([best, alternative], [best, other]), ['Other'])
  assert.deepEqual(newBest([best, other], [best]), [], 'A best release taken away leaves no new one')
  assert.deepEqual(newBest([best], [best, alternative]), [])
  assert.deepEqual(newBest([best], [release('BEST', { info_hashes: ['f'.repeat(40)] })]), [], 'A replaced torrent')
  assert.deepEqual(newBest([], [best]), ['Best'])
})

test('scan history records a season with an unconfirmed match as needing review', () => {
  const unmatched = season({ status: 'missing', match_status: 'unmatched', releases: [] })
  const entry = buildScanHistoryEntry(compareScans([], [unmatched]), '2026-12-06 10:00:00')
  assert.equal(entry.changes[0]?.to, 'review')
  assert.deepEqual(entry.counts, { review: 1 })
})

test('gaining or losing the AniList match is no SeaDex change', () => {
  const unmatched = season({
    match_status: 'unmatched',
    status: 'missing',
    best_group: null,
    releases: [],
    notes: 'No AniList season match was found. Review the title mapping before downloading.',
  })
  for (const [previous, current] of [
    [unmatched, season({ status: 'upgrade', have: ['Old'] })],
    [season(), unmatched],
  ]) {
    const [compared] = compareScans([previous], [current]).seasons
    assert.deepEqual([compared.releaseChanges, compared.newBest, compared.regression], [[], [], null])
  }
})

test('a match corrected by hand from one anime to another is no SeaDex change and no regression', () => {
  const matched = (id: number, group: string, changes: SeasonFields = {}) =>
    season({ anilist_id: id, best_group: group, parts: [{ anilistId: id }], releases: [release(group)], ...changes })
  const wrong = matched(42, 'Wrong')
  const corrected = matched(77, 'Right', { status: 'upgrade', local_size: 2000 })
  const compared = (previous: ResultItem, current: ResultItem) => {
    const [found] = compareScans([previous], [current]).seasons
    return [found.rematchedByHand, found.releaseChanges.length > 0, found.newBest, found.regression]
  }
  const silent = [true, false, [], null]
  const title = { mapping_override: true }
  const oneSeason = { season_mapping_override: true }
  assert.deepEqual(compared(wrong, { ...corrected, ...title, manual_match: [77] }), silent)
  assert.deepEqual(compared(wrong, { ...corrected, ...oneSeason, manual_match: [77] }), silent)
  assert.deepEqual(compared({ ...wrong, ...title, manual_match: [42] }, corrected), silent, 'The match was restored')

  const reported = [false, true, ['Right'], null]
  assert.deepEqual(compared(wrong, corrected), reported, 'The app found another entry itself')
  const chosen = { ...title, manual_match: [42] }
  assert.deepEqual(compared({ ...wrong, ...chosen }, { ...corrected, ...chosen }), reported, 'The choice is the same')
  assert.deepEqual(
    compared({ ...wrong, ...title }, { ...corrected, ...title, manual_match: [77] }),
    reported,
    'Results of 3.8.0 do not say which entry was chosen',
  )
})
