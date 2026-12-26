import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  currentResultLookup,
  groupChanges,
  historyQueryMatcher,
  HISTORY_ROW_PAGE,
  summaryJumpLimit,
  historyDetails,
  changeTypeLabel,
  historyStatus,
  historyStatusText,
  pluralize,
  scanStatusTotals,
  scanTimes,
  sectionRows,
  onlyUpdates,
  scanChangeTotal,
  summarizeChanges,
  summarizeScan,
  upgradeSeasonCount,
  visitDigest,
} from '../frontend/src/history.js'
import { buildScanHistoryEntry } from '../server/history.js'
import { compareScans, withEndedIgnores, type ScanComparison } from '../server/scan-comparison.js'
import { displayTimeAgo } from '../frontend/src/datetime.js'
import { releaseChangeDetail } from '../frontend/src/release-changes.js'
import type { ResultItem, ScanHistoryChange, ScanHistoryEntry } from '../shared/contracts.js'
import { libraryItem, resultItem } from './support/results.js'

const change = (overrides: Partial<ScanHistoryChange> = {}): ScanHistoryChange => ({
  key: 'Sonarr:item1:2',
  title: 'Example anime',
  arr: 'Sonarr',
  season: 2,
  type: 'changed',
  from: 'upgrade',
  to: 'upgrade',
  best_group: '-ZR-',
  details: ['-ZR- (AB) · Torrent changed'],
  ...overrides,
})

test('library and history lead with the actual edit and keep its release identity separate', () => {
  assert.deepEqual(historyDetails(change()), [{ summary: 'Torrent updated', release: '-ZR- (AB)' }])
  assert.deepEqual(releaseChangeDetail('Group (Nyaa) · Quality: 1080p → 2160p; Torrent changed; Tags: tv → bd'), {
    summary: 'Quality: 1080p → 2160p · Torrent updated · Tags: tv → bd',
    release: 'Group (Nyaa)',
  })
  assert.deepEqual(releaseChangeDetail('New alternative: Group (Nyaa) · 1080p'), {
    summary: 'New alternative',
    release: 'Group (Nyaa) · 1080p',
  })
  assert.deepEqual(releaseChangeDetail('Best release changed: A → B'), {
    summary: 'Best release changed',
    release: 'A → B',
  })
  assert.deepEqual(releaseChangeDetail('SeaDex recommendation notes updated'), {
    summary: 'SeaDex recommendation notes updated',
  })
  assert.equal(
    historyDetails(change({ details: ['A (AB) · Torrent changed', 'B (Nyaa) · Release size changed'] })).length,
    2,
  )
})

test('history uses the library status names and only emphasizes a status that changed', () => {
  assert.equal(historyStatusText(change()), 'Upgrade available · unchanged')
  assert.equal(historyStatusText(change({ from: 'best', to: 'best' })), 'Best owned · unchanged')
  assert.equal(historyStatusText(change({ type: 'resolved', to: 'best' })), 'Upgrade available → Best owned')
  assert.equal(historyStatusText(change({ type: 'new', from: null })), 'Upgrade available')
  assert.equal(historyStatusText(change({ type: 'new', from: null, to: 'uncovered' })), 'Not on SeaDex')
  assert.equal(historyStatusText(change({ type: 'removed', to: null })), null)
  assert.deepEqual(historyStatus(change({ type: 'upgrade', from: 'best' })), {
    from: 'best',
    fromLabel: 'Best owned',
    to: 'upgrade',
    toLabel: 'Upgrade available',
    changed: true,
  })
  assert.equal(historyStatus(change({ type: 'new', from: null, to: 'uncovered' }))?.to, 'missing')
  assert.equal(historyStatusText(change({ type: 'new', from: null, to: 'review' })), 'Match needs review')
  assert.equal(historyStatusText(change({ from: 'uncovered', to: 'missing' })), 'Not on SeaDex · unchanged')
})

test("a scan's status counts read as the library names them, with older saved statuses merged in", () => {
  assert.deepEqual(scanStatusTotals({ upgrade: 2, best: 0, missing: 3, uncovered: 1, review: 1, unknown: 1 }), [
    { kind: 'upgrade', count: 2, label: 'Upgrade available' },
    { kind: 'missing', count: 4, label: 'Not on SeaDex' },
    { kind: 'review', count: 1, label: 'Match needs review' },
    { kind: 'unknown', count: 1, label: 'unknown' },
  ])
})

test('legacy history without details adds a line only when it names a release or a recommendation edit', () => {
  assert.deepEqual(historyDetails(change({ type: 'new', from: null, details: undefined })), [])
  assert.deepEqual(historyDetails(change({ type: 'removed', to: null, details: [] })), [])
  assert.deepEqual(historyDetails(change({ type: 'resolved', to: 'best', details: [] })), [])
  assert.deepEqual(historyDetails(change({ from: 'best', to: 'best', details: [] })), [
    { summary: 'Release recommendation updated', release: '-ZR-' },
  ])
  assert.deepEqual(historyDetails(change({ type: 'resolved', to: 'missing', details: [] })), [])
  assert.deepEqual(historyDetails(change({ type: 'upgrade', from: 'best', details: [] })), [
    { summary: 'Upgrade to', release: '-ZR-' },
  ])
  assert.deepEqual(historyDetails(change({ type: 'upgrade', from: 'best', best_group: null, details: [] })), [])
})

test('long runs of bare library additions and removals fold into one group behind the changes that matter', () => {
  const removed = Array.from({ length: 6 }, (_, index) =>
    change({ key: 'gone' + index, title: 'Gone ' + index, type: 'removed', to: null, details: [] }),
  )
  const rows = groupChanges([
    ...removed,
    change({ key: 'added', type: 'new', from: null, details: [] }),
    change({ key: 'upgrade', type: 'upgrade', from: 'best', to: 'upgrade', details: [] }),
    change({ key: 'edited' }),
  ])
  assert.deepEqual(
    rows.map(row => (row.kind === 'group' ? row.type + ':' + row.changes.length : row.change.key)),
    ['upgrade', 'edited', 'added', 'removed:6'],
  )
  assert.deepEqual(
    sectionRows(rows).map(section => section.type + ':' + section.rows.length),
    ['upgrade:1', 'changed:1', 'new:1', 'removed:1'],
    'Each change type gets one section, in reading order',
  )
  const few = groupChanges(removed.slice(0, 4))
  assert.equal(few.length, 4, 'Short runs stay as individual rows')
  const detailed = groupChanges([
    ...removed,
    change({ key: 'gone-detail', type: 'removed', to: null, details: ['Group (Nyaa) · Torrent changed'] }),
  ])
  assert.equal(
    detailed.filter(row => row.kind === 'change').length,
    1,
    'Removals that carry release details are never folded away',
  )
})

test('titles a scan adds fold into one group, but for one whose ignore ended', () => {
  const added = Array.from({ length: 6 }, (_, index) =>
    resultItem({ library_key: `Sonarr:item${index}`, season: 1, title: `Show ${index}`, arr: 'Sonarr' }),
  )
  const compared = compareScans([resultItem({ title: 'Other', arr: 'Sonarr' })], added)
  const comparison = withEndedIgnores(compared, [
    { season: added[5], description: 'S01 no longer ignored: its target changed', ignore: { part: '' } },
  ])
  const rows = (seasons: ScanComparison) =>
    groupChanges(buildScanHistoryEntry(seasons, 'today').changes).map(row =>
      row.kind === 'group' ? row.type + ':' + row.changes.length : row.change.title,
    )
  assert.deepEqual(rows(compared), ['new:6', 'Other'])
  assert.deepEqual(rows(comparison), ['Show 5', 'new:5', 'Other'])
  assert.equal(rows(compareScans([resultItem({ title: 'Other' })], added.slice(0, 4))).length, 5)
})

test('scan summaries lead with actionable change types and pluralize counts', () => {
  const changes = [
    change({ type: 'removed' }),
    change({ type: 'upgrade' }),
    change({ type: 'removed' }),
    change({ type: 'resolved' }),
  ]
  assert.deepEqual(
    summarizeChanges(changes).map(item => item.count + ' ' + item.label),
    ['1 upgrade available', '1 resolved', '2 removed'],
  )
  assert.deepEqual(Object.values(changeTypeLabel), [
    'No longer best',
    'Upgrade available',
    'Resolved',
    'Updated',
    'Added',
    'Removed',
  ])
  assert.equal(pluralize(1, 'title'), '1 title')
  assert.equal(pluralize(3, 'title'), '3 titles')
})

test('history search matches titles and season tokens', () => {
  const matches = (query: string) => historyQueryMatcher(query)!(change())
  assert.equal(matches('  EXAMPLE '), true)
  assert.equal(matches('s02'), true)
  assert.equal(matches('Season 2'), true)
  assert.equal(matches('season2'), true)
  assert.equal(matches('s03'), false)
  assert.equal(matches('other'), false)
})

test('history search matches the release groups a change names, not the words around them', () => {
  const found = (query: string, details: string[], best_group: string | null = null) =>
    historyQueryMatcher(query)!(change({ details, best_group }))
  assert.equal(found('-zr', [], '-ZR-'), true, 'The best release when the change was found')
  const named: [string, string[]][] = [
    ['Best release changed: LostYears, Kulot → Arid', ['lostyears', 'kulot', 'arid']],
    ['New alternative: LostYears (Nyaa) · 1080p', ['lostyears']],
    ['Best release removed: LostYears (AB)', ['lostyears']],
    ['LostYears (Nyaa) · Torrent changed; Tags: tv → bd', ['lostyears']],
    ['Your files changed: none → LostYears', ['lostyears']],
    ['Your LostYears, Arid files differ from the listed release', ['lostyears', 'arid']],
  ]
  for (const [detail, groups] of named)
    for (const group of groups) assert.equal(found(group, [detail]), true, `${group} in: ${detail}`)
  const words = ['best', 'release', 'changed', 'files', 'torrent', 'nyaa', 'ab)', '1080p', 'tags', 'none', '→']
  for (const [detail] of named)
    for (const word of words) assert.equal(found(word, [detail]), false, `${word} in: ${detail}`)
  assert.equal(found('seadex', ["S01 no longer ignored: SeaDex's target changed"]), false)
  assert.equal(historyQueryMatcher('arid')!(change({ details: undefined, best_group: null })), false)
})

test('a search is read once into a matcher, and a blank one filters nothing', () => {
  const changes = [
    change(),
    change({ key: 'other', title: 'Other show', season: 3 }),
    change({ key: 'movie', title: 'Example movie', season: 0 }),
  ]
  assert.equal(historyQueryMatcher(''), null)
  assert.equal(historyQueryMatcher('  '), null, 'A blank search filters nothing')
  assert.deepEqual(changes.map(historyQueryMatcher('S03')!), [false, true, false])
  assert.deepEqual(changes.map(historyQueryMatcher(' example ')!), [true, false, true])
})

test('scan summaries count every change type in one pass over the changes', () => {
  const types = ['removed', 'new', 'upgrade', 'changed', 'unknown', 'removed', 'regression', 'resolved', 'removed']
  const changes = types.map((type, index) => change({ key: 'k' + index, type: type as ScanHistoryChange['type'] }))
  let reads = 0
  const counted = new Proxy(changes, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) reads++
      return Reflect.get(target, property, receiver)
    },
  })
  assert.deepEqual(
    summarizeChanges(counted).map(item => item.type + ':' + item.count),
    ['regression:1', 'upgrade:1', 'resolved:1', 'changed:1', 'new:1', 'removed:3'],
    'Unknown types are left out and the rest keep the reading order',
  )
  assert.equal(reads, changes.length, 'Each change is read once')
})

test('a scan whose entry leaves changes out is summarized by its full counts, and an older one by its list', () => {
  const scan: ScanHistoryEntry = {
    id: 'long',
    run_at: '2026-11-22 10:00:00',
    counts: {},
    change_counts: { new: 40, changed: 1, upgrade: 1 },
    changes: [
      change({ key: 'u', type: 'upgrade' }),
      change({ key: 'c' }),
      change({ key: 'n', type: 'new', from: null }),
    ],
  }
  const labels = (summary: ReturnType<typeof summarizeScan>) => summary.map(item => item.count + ' ' + item.label)
  assert.deepEqual(labels(summarizeScan(scan)), ['1 upgrade available', '1 updated', '40 added'])
  assert.equal(scanChangeTotal(scan), 42)
  assert.deepEqual(labels(visitDigest([scan], null)!.other), ['1 updated', '40 added'])
  const { change_counts: _, ...older } = scan
  assert.deepEqual(labels(summarizeScan(older)), ['1 upgrade available', '1 updated', '1 added'])
  assert.equal(scanChangeTotal(older), 3)
  assert.deepEqual(labels(visitDigest([older], null)!.other), ['1 updated', '1 added'])
})

test('a scan that lists only updates is not a quiet one when it also left out other changes', () => {
  const updates = { id: 'updates', run_at: '2026-11-22 10:00:00', counts: {}, changes: [change()] }
  assert.equal(onlyUpdates(updates), true)
  assert.equal(onlyUpdates({ ...updates, change_counts: { changed: 1 } }), true)
  assert.equal(onlyUpdates({ ...updates, change_counts: { changed: 1, new: 1 } }), false)
  assert.equal(onlyUpdates({ ...updates, changes: [], change_counts: {} }), true)
})

test('a summary count shows its section and one page of it, never every row', () => {
  const upgrades = Array.from({ length: 30 }, (_, index) => change({ key: 'u' + index, type: 'upgrade' }))
  const updated = Array.from({ length: 200 }, (_, index) => change({ key: 'c' + index }))
  const added = Array.from({ length: 100 }, (_, index) =>
    change({ key: 'n' + index, type: 'new', from: null, details: ['Group (Nyaa) · Torrent changed'] }),
  )
  const rows = groupChanges([...added, ...updated, ...upgrades])
  assert.equal(HISTORY_ROW_PAGE, 40)
  assert.equal(summaryJumpLimit(rows, 'upgrade', 40), 40, 'A section already shown keeps the limit')
  assert.equal(summaryJumpLimit(rows, 'changed', 40), 40, 'A section that starts within the limit keeps it')
  assert.equal(summaryJumpLimit(rows, 'new', 40), 230 + 40, 'The rows before the section and one page of it')
  assert.equal(summaryJumpLimit(rows, 'new', 300), 300, 'A larger limit is never shrunk')
  assert.equal(summaryJumpLimit(rows.slice(0, 250), 'new', 40), 250, 'Never past the last row')
  assert.equal(summaryJumpLimit(rows, 'removed', 40), 40, 'A type with no section keeps the limit')
})

test('a change finds its current library result by key, library item, then source and title', () => {
  const byKey = libraryItem({ key: 'Sonarr:item1:2', arr: 'Sonarr', title: 'Example anime', season: 2 })
  const byLibrary = libraryItem({
    key: 'moved',
    library_key: 'Sonarr:lib:7',
    arr: 'Sonarr',
    title: 'Renamed',
    season: 1,
  })
  const byTitle = libraryItem({ key: 'retitled', arr: 'Sonarr', title: 'Example anime', season: 3 })
  const movie = libraryItem({ key: 'movie', arr: 'Radarr', title: 'Example anime', season: null })
  const lookup = currentResultLookup([byKey, byLibrary, byTitle, movie])
  assert.equal(lookup(change()), byKey)
  assert.equal(lookup(change({ key: 'gone', library_key: 'Sonarr:lib:7', season: 1 })), byLibrary)
  assert.equal(lookup(change({ key: 'gone', library_key: 'Sonarr:lib:7', title: 'Unknown', season: 2 })), undefined)
  assert.equal(lookup(change({ key: 'gone', season: 3 })), byTitle)
  assert.equal(lookup(change({ key: 'gone', arr: 'Sonarr:', title: 'anime', season: 3 })), undefined)
  assert.equal(lookup(change({ key: 'gone', arr: 'Radarr', season: 0 })), undefined, 'A movie result has no season')
})

test('a change finds a title by name within its own library instance only', () => {
  const uhd = { instance: 'uhd', instance_name: 'Sonarr 4K' }
  const held = (fields: Partial<ResultItem>) =>
    libraryItem({ key: 'current', arr: 'Sonarr', title: 'Example anime', season: 2, ...fields })
  const inUhd = held({ library_key: 'Sonarr@uhd:item9', ...uhd })
  const removed = change({ library_key: 'Sonarr@uhd:item5', arr: 'Sonarr 4K' })
  assert.equal(currentResultLookup([inUhd])(removed), inUhd, 'A title added again has a new item ID')
  assert.equal(currentResultLookup([inUhd])(change({ library_key: 'Sonarr:item5' })), undefined)
  assert.equal(currentResultLookup([held({ library_key: 'Sonarr:item9' })])(removed), undefined)
})

test('scan times name the day and the recent age', () => {
  const now = new Date(2026, 10, 22, 18, 0, 0)
  assert.deepEqual(
    [scanTimes('2026-11-22 17:30:00', now).dayLabel, scanTimes('2026-11-22 17:30:00', now).age],
    ['Today', '30 min ago'],
  )
  assert.equal(scanTimes('2026-11-21 23:00:00', now).dayLabel, 'Yesterday')
  assert.equal(scanTimes('2026-11-21 23:00:00', now).age, null, 'Only today carries an age')
  assert.equal(scanTimes('2026-11-22 07:00:00', now).age, '11 h ago')
  const almostTwoHours = new Date(2026, 10, 22, 16, 1, 0)
  assert.equal(scanTimes('2026-11-22 16:01:00', now).age, '1 h ago')
  assert.equal(displayTimeAgo(almostTwoHours.toISOString(), now.getTime()), '1 h ago', 'The library shows the same age')
  assert.equal(scanTimes('2026-11-10 09:00:00', now).age, null)
  assert.equal(scanTimes('not a date', now).dayKey, 'unknown')
})

test('the visit digest nets each title across the scans since the last visit', () => {
  const scan = (id: string, changes: ScanHistoryChange[], extra: Partial<ScanHistoryEntry> = {}): ScanHistoryEntry => ({
    id,
    run_at: '2026-11-22 10:00:00',
    counts: {},
    changes,
    ...extra,
  })
  const scans = [
    scan('newest', [
      change({ key: 'flip', type: 'resolved', from: 'upgrade', to: 'best' }),
      change({ key: 'kept', type: 'changed', from: 'upgrade', to: 'upgrade' }),
    ]),
    scan('failed', [], { outcome: 'failed', error: 'Catalog unavailable' }),
    scan('middle', [
      change({ key: 'flip', type: 'upgrade', from: 'best', to: 'upgrade' }),
      change({ key: 'kept', type: 'upgrade', from: 'best', to: 'upgrade' }),
      change({ key: 'added', type: 'new', from: null, to: 'missing' }),
    ]),
    scan('seen', [change({ key: 'old', type: 'upgrade', from: 'best', to: 'upgrade' })]),
  ]
  const digest = visitDigest(scans, 'seen')!
  assert.equal(digest.scope, 'since-visit')
  assert.deepEqual(
    digest.scans.map(entry => entry.id),
    ['newest', 'failed', 'middle'],
  )
  assert.deepEqual(
    digest.upgrades.map(entry => entry.key),
    ['kept'],
    'A title still upgradable after a later edit counts as an upgrade',
  )
  assert.deepEqual(
    digest.resolved.map(entry => entry.key),
    ['flip'],
    'A title upgraded and then resolved counts once, as resolved',
  )
  assert.deepEqual(
    digest.attention.map(entry => entry.id),
    ['failed'],
  )
  assert.deepEqual(
    digest.other.map(item => item.count + ' ' + item.label),
    ['1 added'],
  )
  assert.equal(visitDigest(scans, null)!.scope, 'latest', 'A first visit summarizes the latest scan')
  assert.deepEqual(
    visitDigest(scans, 'newest')!.scans.map(entry => entry.id),
    ['newest'],
    'With nothing new, the digest summarizes the latest scan',
  )
  assert.equal(visitDigest(scans, 'expired')!.scans.length, 4, 'A visit older than the history covers all of it')
  assert.equal(visitDigest([], 'seen'), null)
})

test('a partial season recorded as an upgrade stays in the digest while it still has one', () => {
  const scans: ScanHistoryEntry[] = [
    {
      id: 'newest',
      run_at: '2026-11-22 10:00:00',
      counts: {},
      changes: [change({ key: 'partial', type: 'upgrade', from: 'partial', to: 'upgrade' })],
    },
  ]
  const partial = (upgrade: boolean) => () =>
    libraryItem({ key: 'partial', status: 'partial', upgrade_available: upgrade, anilist_id: 1 })
  assert.deepEqual(
    visitDigest(scans, null, partial(true))!.upgrades.map(entry => entry.key),
    ['partial'],
    'The partial season still has an upgrade',
  )
  assert.deepEqual(visitDigest(scans, null, partial(false))!.upgrades, [], 'Its upgrade is gone')
  assert.deepEqual(visitDigest(scans, null, () => undefined)!.upgrades, [], 'It left the library')
})

test('the upgrade count counts every season with an upgrade available, partial ones too', () => {
  assert.equal(
    upgradeSeasonCount([
      libraryItem({ key: 'upgrade', status: 'upgrade', anilist_id: 1 }),
      libraryItem({ key: 'partial', status: 'partial', upgrade_available: true, anilist_id: 2 }),
      libraryItem({ key: 'partial-only', status: 'partial', anilist_id: 3 }),
      libraryItem({ key: 'best', status: 'best', anilist_id: 4 }),
    ]),
    2,
  )
})

test('history leaves ignored upgrades out of its upgrade list and count, as the library does', () => {
  const ignored = libraryItem({ key: 'to-love-ru:1', status: 'upgrade', excluded: true, anilist_id: 1 })
  const wanted = libraryItem({ key: 'to-love-ru:2', season: 2, status: 'upgrade', anilist_id: 2 })
  const scans: ScanHistoryEntry[] = [
    {
      id: 'newest',
      run_at: '2026-11-22 10:00:00',
      counts: {},
      changes: [
        change({ key: 'to-love-ru:1', season: 1, type: 'upgrade', from: 'best', to: 'upgrade' }),
        change({ key: 'to-love-ru:2', season: 2, type: 'upgrade', from: 'best', to: 'upgrade' }),
      ],
    },
  ]
  const current = new Map([ignored, wanted].map(result => [result.key, result]))
  assert.deepEqual(
    visitDigest(scans, null, entry => current.get(entry.key))!.upgrades.map(entry => entry.key),
    ['to-love-ru:2'],
  )
  assert.equal(upgradeSeasonCount([ignored, wanted]), 1)
})
