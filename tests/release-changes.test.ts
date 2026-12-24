import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { releaseResultIdentity } from '../shared/release-changes.js'
import {
  loadReleaseChanges,
  recordReleaseChanges,
  restoreReleaseChanges,
  reviewReleaseChanges,
  unseenReleaseChanges,
} from '../server/release-changes.js'
import { normalizeResults } from '../server/result-model.js'
import { buildScanHistoryEntry, loadScanHistory, recordScanHistory } from '../server/history.js'
import { compareScans } from '../server/scan-comparison.js'
import { listingChanges } from '../server/seadex-listing.js'
import { groupResults } from '../frontend/src/utils.js'
import {
  groupReleaseChanges,
  latestReleaseChange,
  withChangesRestored,
  withChangesReviewed,
} from '../frontend/src/release-changes.js'
import type { Release, ResultItem } from '../shared/contracts.js'
import { seasonResult, type SeasonFields } from './support/results.js'
import { libraryResults } from '../server/results-view.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { committedResults } from '../server/current-results.js'
import { RELEASE_CHANGES_FILE, RESULTS_FILE } from '../server/paths.js'
import { scanCoordinator } from '../server/scan-coordinator.js'
import { createScanService } from '../server/scan.js'
import { stubAniList } from './support/anilist.js'
import { failingWrites } from './support/failing-writes.js'
import { heldTitle, isolateScans, seasonCandidate } from './support/scanned-library.js'
import { seadexEntry } from './support/seadex-entry.js'

const changesOf = (previous: ResultItem, current: ResultItem) =>
  listingChanges(previous, current, { publicOnly: false, settingsChanged: false }).changes

function withReleaseChanges(results: ResultItem[], file: string): ResultItem[] {
  const changes = loadReleaseChanges(file)
  return results.map(result => ({ ...result, unseen_changes: unseenReleaseChanges(changes, result) || [] }))
}

const release = (overrides: Partial<Release> = {}): Release => ({
  kind: 'best',
  releaseGroup: 'Group A',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 100,
  info_hashes: ['a'.repeat(40)],
  torrent_available: true,
  ...overrides,
})
const result = (overrides: SeasonFields = {}): ResultItem =>
  normalizeResults([
    seasonResult({
      key: 'Sonarr:1:1:Group A',
      library_key: 'Sonarr:item1',
      title: 'Example anime',
      arr: 'Sonarr',
      season: 1,
      status: 'upgrade',
      best_group: 'Group A',
      anilist_id: 1,
      releases: [release()],
      ...overrides,
    }),
  ]).map(item => ({ ...item, ...(overrides.unseen_changes ? { unseen_changes: overrides.unseen_changes } : {}) }))[0]
const alternative = release({ kind: 'alt', releaseGroup: 'Group B', info_hashes: ['b'.repeat(40)] })
const fixture = async (run: (file: string) => void | Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'seadex-release-changes-'))
  try {
    await run(join(dir, 'changes.json'))
  } finally {
    assert.equal(
      resolve(dir).startsWith(resolve(tmpdir()) + '\\') || resolve(dir).startsWith(resolve(tmpdir()) + '/'),
      true,
    )
    rmSync(dir, { recursive: true, force: true })
  }
}

test('alternative-only additions, updates, and removals are detected with unchanged upgrade status', () => {
  const old = result(),
    added = result({ releases: [release(), alternative] })
  assert.equal(changesOf(old, added)[0].kind, 'alternative')
  assert.match(changesOf(old, added)[0].description, /Group B.*1080p/)
  const edited = result({
    releases: [release(), { ...alternative, quality: '2160p', tags: ['Dual audio'], info_hashes: ['c'.repeat(40)] }],
  })
  assert.match(changesOf(added, edited)[0].description, /1080p → 2160p.*Torrent changed.*Tags/)
  assert.deepEqual(
    changesOf(added, old).map(change => change.kind),
    ['removed'],
  )
  assert.equal(buildScanHistoryEntry(compareScans([old], [added]), 'today').changes[0].type, 'changed')
})

test("a group's second release on the same tracker is a new listing, not an edit of the first", () => {
  const large = release({ releaseGroup: 'Group A', info_hashes: ['a'.repeat(40)], size: 200 })
  const small = release({ kind: 'alt', releaseGroup: 'Group A', info_hashes: ['b'.repeat(40)], size: 100 })
  const before = result({ releases: [large] })
  const after = result({ releases: [small, large] })
  assert.deepEqual(
    changesOf(before, after).map(change => [change.kind, change.description]),
    [['alternative', 'New alternative: Group A (Nyaa) · 1080p']],
  )
  assert.deepEqual(changesOf(after, after), [], 'Listing both releases again changes nothing')
  assert.deepEqual(
    changesOf(after, before).map(change => [change.kind, change.description]),
    [['removed', 'Alternative removed: Group A (Nyaa)']],
  )
})

test('best replacement shows before and after, while a same-group replacement still records its new torrent', () => {
  const old = result()
  const next = result({ key: 'new-key', best_group: 'Group B', releases: [release({ releaseGroup: 'Group B' })] })
  assert.deepEqual(changesOf(old, next), [
    {
      kind: 'best',
      part: '',
      description: 'Best release changed: Group A → Group B',
      release_replacement: { previous: 'Group A (Nyaa)', next: 'Group B (Nyaa)', torrent_changed: false },
    },
  ])
  assert.match(
    changesOf(old, result({ releases: [release({ info_hashes: ['d'.repeat(40)] })] }))[0].description,
    /Torrent changed/,
  )
})

test('ownership, selected scope, ordering, whitespace, and case do not create release alerts', () => {
  const old = result({
    releases: [release({ info_hashes: ['a'.repeat(40), 'b'.repeat(40)], tags: ['TV', 'Dual audio'] }), alternative],
  })
  const next = result({
    status: 'best',
    have: ['Group A'],
    local_size: 999,
    releases: [
      alternative,
      release({
        releaseGroup: 'group a',
        tracker: 'nyaa',
        quality: ' 1080p ',
        tags: ['dual audio', 'tv'],
        info_hashes: ['B'.repeat(40), 'A'.repeat(40)],
        selected_files: ['01.mkv'],
      }),
    ],
  })
  assert.deepEqual(changesOf(old, next), [])
})

test('cour changes retain their affected part and notes/coverage edits remain visible', () => {
  const old = result({
    releases: [release({ part: 'Cour 1' }), release({ part: 'Cour 2' })],
    parts: [{ key: 'Cour 1' }, { key: 'Cour 2' }, { key: 'Cour 3', outcome: 'no_releases' }],
  })
  const next = result({
    releases: [release({ part: 'Cour 1' }), release({ part: 'Cour 2', quality: '2160p' })],
    notes: 'Updated guidance',
  })
  const changes = changesOf(old, next)
  assert.equal(changes[0].part, 'Cour 2')
  assert(changes.some(change => change.description.includes('notes updated')))
  assert(changes.some(change => change.part === 'Cour 3' && change.description.includes('now covered')))
})

test('the unnamed part is reported after its season when it stops or starts being listed', () => {
  const listed = result({ parts: [{}] })
  const unlisted = result({ status: 'missing', best_group: null, releases: [], parts: [{ outcome: 'not_listed' }] })
  assert.deepEqual(changesOf(listed, unlisted), [
    { kind: 'removed', part: '', description: 'Best release removed: Group A' },
    { kind: 'removed', part: 'S01', description: 'S01 no longer available on SeaDex' },
  ])
  assert.deepEqual(changesOf(unlisted, listed), [
    { kind: 'best', part: '', description: 'New best release: Group A' },
    { kind: 'updated', part: 'S01', description: 'S01 now covered' },
  ])
})

test('a part without SeaDex notes reads the same in results saved before part records, with their placeholder', () => {
  const savedBefore = (notes: string, notesByPart: Record<string, string>, releases: Release[]) => {
    const { parts: _parts, ...saved } = seasonResult({ ...result(), notes, releases })
    return normalizeResults([{ ...saved, notes_by_part: notesByPart }])[0]
  }
  const saved = savedBefore('-', { '': '-' }, [release()])
  assert.deepEqual(changesOf(saved, result({ notes: '-', parts: [{}] })), [])
  const split = savedBefore('-', { 'Cour 1': '-', 'Cour 2': 'Use the BD.' }, [release()])
  assert.deepEqual(
    changesOf(
      split,
      result({ notes: 'Use the BD.', parts: [{ key: 'Cour 1' }, { key: 'Cour 2', notes: 'Use the BD.' }] }),
    ),
    [],
  )
})

test('history and unseen changes keep the same before/after data after a later scan', () =>
  fixture(async file => {
    const historyFile = file + '.history'
    const previousNote = 'Use the weekly releases.\nThe specials are separate.'
    const currentNote = 'Use the season batch.\nThe specials are separate.'
    const otherBest = release({
      part: 'Cour 1',
      releaseGroup: 'Unchanged recommendation',
      info_hashes: ['c'.repeat(40)],
    })
    const previous = result({
      releases: [release({ part: 'Cour 1' }), otherBest],
      parts: [{ key: 'Cour 1', notes: previousNote }, { key: 'Cour 2' }],
    })
    const current = result({
      status: 'best',
      best_group: 'Group B',
      parts: [
        { key: 'Cour 1', notes: currentNote },
        { key: 'Cour 2', notes: 'Special edition' },
      ],
      releases: [
        release({ part: 'Cour 1', releaseGroup: 'Group B', tracker: 'AB', info_hashes: ['b'.repeat(40)] }),
        otherBest,
      ],
    })
    const later = result({
      status: current.status,
      best_group: current.best_group,
      releases: current.releases,
      parts: [{ key: 'Cour 1', notes: 'Final guidance' }, { key: 'Cour 2' }],
    })
    await recordReleaseChanges(compareScans([previous], [current]), file, '2026-11-18T10:00:00Z')
    await recordScanHistory(compareScans([previous], [current]), '2026-11-18T10:00:00Z', historyFile)
    await recordReleaseChanges(compareScans([current], [later]), file, '2026-11-18T11:00:00Z')
    await recordScanHistory(compareScans([current], [later]), '2026-11-18T11:00:00Z', historyFile)
    const oldHistory = loadScanHistory(historyFile)[1].changes[0]
    assert.equal(oldHistory.type, 'resolved')
    const [replacement, editedNote, addedNote] = oldHistory.release_changes!
    assert.deepEqual(replacement.release_replacement, {
      previous: 'Group A (Nyaa)',
      next: 'Group B (AB)',
      torrent_changed: true,
    })
    assert.equal(editedNote.part, 'Cour 1')
    assert.deepEqual(editedNote.note_change, { previous: previousNote, next: currentNote })
    assert.deepEqual(addedNote.note_change, { previous: null, next: 'Special edition' })
    const unseen = withReleaseChanges([later], file)[0].unseen_changes!
    assert.deepEqual(unseen[0].release_replacement, replacement.release_replacement)
    assert.deepEqual(unseen[1].note_change, editedNote.note_change)
    assert.deepEqual(unseen.at(-1)?.note_change, { previous: 'Special edition', next: null })
    assert.equal(buildScanHistoryEntry(compareScans([later], [later]), 'unchanged').changes.length, 0)
  }))

test('first scan establishes a baseline and unseen events survive unchanged scans and reloads', () =>
  fixture(async file => {
    const old = result(),
      next = result({ releases: [release(), alternative] })
    await recordReleaseChanges(compareScans([], [old]), file)
    assert.deepEqual(withReleaseChanges([old], file)[0].unseen_changes, [])
    await recordReleaseChanges(compareScans([old], [next]), file, '2026-11-04T12:00:00.000Z')
    const saved = readFileSync(file, 'utf8')
    await recordReleaseChanges(compareScans([next], [next]), file)
    assert.equal(readFileSync(file, 'utf8'), saved)
    assert.equal(withReleaseChanges([next], file)[0].unseen_changes?.length, 1)
    assert.equal(Object.keys(loadReleaseChanges(file)).length, 1)
  }))

test('a scan keeps the stored list of every season it adds nothing to', () =>
  fixture(async file => {
    const second = { key: 'Sonarr:2:1:Group A', library_key: 'Sonarr:item2', anilist_id: 2 }
    const old = [result(), result(second)]
    const next = old.map(item => ({ ...item, releases: [release(), alternative] }))
    await recordReleaseChanges(compareScans(old, next), file)
    const before = loadReleaseChanges(file)
    const newest = [result({ releases: [release({ quality: '2160p' }), alternative] }), next[1]]
    await recordReleaseChanges(compareScans(next, newest), file)
    const after = loadReleaseChanges(file)
    assert.equal(after[releaseResultIdentity(newest[0])].length, 2)
    assert.equal(after[releaseResultIdentity(newest[1])], before[releaseResultIdentity(next[1])])
  }))

test('reviewing a snapshot never clears events from a later scan, and unchanged scans stay reviewed', () =>
  fixture(async file => {
    const old = result(),
      next = result({ releases: [release(), alternative] })
    await recordReleaseChanges(compareScans([old], [next]), file)
    const seen = withReleaseChanges([next], file)[0].unseen_changes!.map(change => change.id)
    const newest = result({ releases: [release({ quality: '2160p' }), alternative] })
    await recordReleaseChanges(compareScans([next], [newest]), file)
    assert.equal(await reviewReleaseChanges(seen, file), 1)
    const remaining = withReleaseChanges([newest], file)[0].unseen_changes!
    assert.equal(remaining.length, 1)
    assert.match(remaining[0].description, /2160p/)
    assert.equal(await reviewReleaseChanges(seen, file), 0)
    assert.equal(
      await reviewReleaseChanges(
        remaining.map(change => change.id),
        file,
      ),
      1,
    )
    await recordReleaseChanges(compareScans([newest], [newest]), file)
    assert.deepEqual(withReleaseChanges([newest], file)[0].unseen_changes, [])
  }))

test('undoing a review restores exactly the reviewed changes, once, beside newer ones', () =>
  fixture(async file => {
    const old = result(),
      next = result({ releases: [release(), alternative] })
    await recordReleaseChanges(compareScans([old], [next]), file)
    const reviewed = withReleaseChanges([next], file)[0].unseen_changes!
    const newest = result({ releases: [release({ quality: '2160p' }), alternative] })
    await recordReleaseChanges(compareScans([next], [newest]), file)
    assert.equal(
      await reviewReleaseChanges(
        reviewed.map(change => change.id),
        file,
      ),
      1,
    )
    const entries = reviewed.map(change => ({ key: releaseResultIdentity(newest), change }))
    assert.equal(await restoreReleaseChanges(entries, file), 1)
    assert.equal(await restoreReleaseChanges(entries, file), 0, 'A repeated undo adds nothing twice')
    const unseen = withReleaseChanges([newest], file)[0].unseen_changes!
    assert.equal(unseen.length, 2, 'The newer change stays and the reviewed one comes back')
    assert.ok(unseen.some(change => change.id === reviewed[0].id))
  }))

test('the library marks changes reviewed and undoes it as the server does, keeping every other title as it was', () =>
  fixture(async file => {
    const old = [result(), result({ key: 'Sonarr:2:1:Group A', library_key: 'Sonarr:item2', anilist_id: 2 })]
    const next = old.map(item => ({ ...item, releases: [release(), alternative] }))
    await recordReleaseChanges(compareScans(old, next), file, '2026-01-01T00:00:00.000Z')
    const newest = next.map(item => ({ ...item, releases: [release({ quality: '2160p' }), alternative] }))
    await recordReleaseChanges(compareScans(next, newest), file, '2026-01-02T00:00:00.000Z')
    const shown = libraryResults(withReleaseChanges(newest, file))
    const [first, second] = shown.map(item => item.unseen_changes!)
    assert.deepEqual([first.length, second.length], [2, 2])

    const ids = [first[0].id]
    await reviewReleaseChanges(ids, file)
    const reviewed = withChangesReviewed(shown, ids)
    assert.deepEqual(
      reviewed,
      libraryResults(withReleaseChanges(newest, file)),
      'The shown results match what the server reads',
    )
    assert.equal(reviewed[1], shown[1], 'A title with no reviewed change keeps its result')
    assert.equal(withChangesReviewed(reviewed, ids), reviewed, 'Reviewing nothing new keeps the results')

    const entries = [{ key: releaseResultIdentity(shown[0]), change: first[0] }]
    await restoreReleaseChanges(entries, file)
    const restored = withChangesRestored(reviewed, entries)
    assert.deepEqual(restored, withReleaseChanges(newest, file), 'Undo puts the change back where the server does')
    assert.deepEqual(restored, shown)
    assert.equal(restored[1], shown[1], 'A title with no restored change keeps its result')
    assert.equal(withChangesRestored(restored, entries), restored, 'A repeated undo adds nothing twice')
  }))

test('a title re-added under a new item ID keeps the release changes it had not reviewed', () =>
  fixture(async file => {
    const old = result(),
      next = result({ releases: [release(), alternative] })
    await recordReleaseChanges(compareScans([old], [next]), file)
    const unseen = withReleaseChanges([next], file)[0].unseen_changes!
    const readded = result({ library_key: 'Sonarr:item2', releases: [release(), alternative] })
    await recordReleaseChanges(compareScans([next], [readded]), file)
    assert.deepEqual(withReleaseChanges([readded], file)[0].unseen_changes, unseen)
    assert.deepEqual(Object.keys(loadReleaseChanges(file)), [releaseResultIdentity(readded)])
  }))

test('removed titles and cleared scan baselines prune stale events; malformed storage recovers', () =>
  fixture(async file => {
    const old = result(),
      next = result({ releases: [release(), alternative] })
    await recordReleaseChanges(compareScans([old], [next]), file)
    await recordReleaseChanges(compareScans([], [next]), file)
    assert.deepEqual(loadReleaseChanges(file), {})
    await recordReleaseChanges(compareScans([old], [next]), file)
    await recordReleaseChanges(compareScans([next], []), file)
    assert.deepEqual(loadReleaseChanges(file), {})
    writeFileSync(
      file,
      JSON.stringify({
        invalid: [null, {}, { id: 'x', kind: 'best', detected_at: 'invalid', description: 'Bad date' }],
      }),
    )
    assert.deepEqual(withReleaseChanges([next], file)[0].unseen_changes, [])
  }))

test('grouping counts an anime once across seasons and exposes its latest change for sorting', () => {
  const changes = [
    { id: 'a', kind: 'alternative' as const, description: 'New alternative', detected_at: '2026-11-04T12:00:00.000Z' },
  ]
  const groups = groupResults(
    libraryResults([
      result({ unseen_changes: changes }),
      result({
        key: 'season2',
        season: 2,
        unseen_changes: [{ ...changes[0], id: 'b', detected_at: '2026-11-04T13:00:00.000Z' }],
      }),
    ]),
  )
  assert.equal(groups.length, 1)
  assert.equal(groupReleaseChanges(groups[0]).length, 2)
  assert.equal(groupReleaseChanges(groups[0])[0].season.season, 2)
  assert.equal(latestReleaseChange(groups[0]), Date.parse('2026-11-04T13:00:00.000Z'))
})

describe('a scan that finds a SeaDex change on a full disk', () => {
  isolateScans({ beforeEach, afterEach })

  function changingSeason() {
    let releases = [seasonCandidate('Remux', 6, 'a')]
    let clock = 0
    const recorded: string[][] = []
    const service = createScanService({
      now: () => (clock += 60 * 60_000),
      seadexBest: async () => new Map([[42, seadexEntry(releases)]]),
      localItems: async () => [heldTitle(1, 'Show')],
      anilist: stubAniList({
        chain: [{ season: 1, id: 42, ids: [42], parts: [{ id: 42, episodeCount: 12 }], episodeCount: 12 }],
      }),
      onScanFinished: () => {},
      settleImports: () => 0,
      autoNotifyNew: async () => 0,
      recordScanHistory: async (comparison, runAt, _file, trigger, metadata) => {
        const entry = buildScanHistoryEntry(comparison, runAt, trigger, metadata)
        recorded.unshift(entry.changes.flatMap(change => change.details ?? []))
        return entry
      },
    })
    return {
      recorded,
      replaceBest() {
        releases = [seasonCandidate('Encode', 1.5, 'b')]
      },
      async scan() {
        await service.run(DEFAULT_CONFIG)
        return scanCoordinator().statusFields().error
      },
      unseen: () => committedResults().results[0].unseen_changes?.map(change => change.description),
    }
  }
  const replaced = 'Best release changed: Remux → Encode'

  test('marks nothing when its results are not saved, and the next scan marks the change once', async () => {
    const season = changingSeason()
    await season.scan()
    season.replaceBest()
    for (let scans = 0; scans < 2; scans++)
      await failingWrites(RESULTS_FILE, async () => assert.equal(await season.scan(), 'The disk is full'))
    assert.equal(committedResults().results[0].best_group, 'Remux')
    assert.deepEqual(season.unseen(), [])
    assert.equal(await season.scan(), null)
    assert.deepEqual(season.unseen(), [replaced])
  })

  test('still finishes and records history when only its unseen changes are not saved', async () => {
    const season = changingSeason()
    await season.scan()
    season.replaceBest()
    await failingWrites(RELEASE_CHANGES_FILE, async () => assert.equal(await season.scan(), null))
    assert.equal(committedResults().results[0].best_group, 'Encode')
    assert.deepEqual(season.unseen(), [])
    assert.deepEqual(season.recorded[0], [replaced])
  })
})
