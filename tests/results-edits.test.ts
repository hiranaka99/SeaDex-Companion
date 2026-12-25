import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ReleaseChange, ResultsMutation } from '../shared/contracts.js'
import {
  createResultsEdits,
  type Notice,
  type ResultsEdits,
  type ResultsEditsPorts,
} from '../frontend/src/results-edits.js'
import type { ResultItem } from '../frontend/src/types.js'
import { groupResults } from '../frontend/src/utils.js'
import { librarySeason, type SeasonFields } from './support/results.js'

interface Pending {
  name: string
  args: unknown[]
  answer: (value?: unknown) => void
  refuse: (error: Error) => void
}

const ANSWERED: ResultsMutation = { ok: true, previous_results_revision: 'r1', results_revision: 'r2' }

function library(initial: ResultItem[], startRescan: () => Promise<boolean> = async () => true) {
  let shown = initial
  const sent: Pending[] = []
  const notices: Notice[] = []
  const rescans: string[] = []
  let kept = 0
  const call =
    (name: string) =>
    (...args: unknown[]) =>
      new Promise<never>((resolve, reject) => {
        sent.push({ name, args, answer: value => resolve((value ?? ANSWERED) as never), refuse: reject })
      })
  const ports: ResultsEditsPorts = {
    results: async (patch, send) => {
      const previous = shown
      const patched = patch(previous)
      shown = patched
      try {
        return await send()
      } catch (error) {
        if (shown === patched) shown = previous
        throw error
      }
    },
    api: {
      setExclusion: call('setExclusion'),
      setMappingOverride: call('setMappingOverride'),
      setSeasonMappingOverride: call('setSeasonMappingOverride'),
      reviewReleaseChanges: call('reviewReleaseChanges'),
      restoreReleaseChanges: call('restoreReleaseChanges'),
    },
    notify: notice => notices.push(notice),
    rescan: libraryKey => {
      rescans.push(libraryKey)
      return startRescan()
    },
    keepFocus: () => void (kept += 1),
  }
  const edits = createResultsEdits(ports)
  const last = () => sent.at(-1)!
  return { edits, shown: () => shown, sent, last, notices, rescans, focusKept: () => kept }
}

const settled = () => new Promise(resolve => setImmediate(resolve))

const season = (fields: SeasonFields = {}): ResultItem =>
  librarySeason({
    key: 'show',
    library_key: 'Sonarr:show',
    arr: 'Sonarr',
    title: 'Show',
    season: 1,
    status: 'upgrade',
    anilist_id: 1,
    ...fields,
  })

test('ignoring a season shows at once, is busy until the server answers, and then says what it did', async () => {
  const shown = season({ parts: [{ key: 'Cour 1' }, { key: 'Cour 2' }] })
  const { edits, shown: results, last, notices } = library([shown])

  const done = edits.send({ type: 'ignore', season: shown, part: '', ignored: true })
  assert.equal(results()[0].excluded, true, 'The rule shows before the server answers')
  assert.deepEqual(edits.getSnapshot().ignoring, { season: 'show', part: '' })
  assert.deepEqual([last().name, last().args], ['setExclusion', ['Sonarr:show', 1, '', true, 'always']])
  assert.deepEqual(notices, [])

  last().answer({ ...ANSWERED, excluded: true })
  await done
  assert.equal(edits.getSnapshot().ignoring, null)
  assert.deepEqual(notices, [{ message: 'S01 ignored', tone: 'success' }])
})

test('an ignore rule the server refuses is taken back, and the notice says why', async () => {
  const shown = season({ parts: [{ key: 'Cour 1' }, { key: 'Cour 2' }] })
  const { edits, shown: results, last, notices } = library([shown])

  const done = edits.send({ type: 'ignore', season: shown, part: 'Cour 2', ignored: true })
  assert.deepEqual(
    results()[0].parts?.map(part => [part.label, part.ignored ?? false]),
    [
      ['Cour 1', false],
      ['Cour 2', true],
    ],
    'Only the part shows ignored, before the server answers',
  )
  last().refuse(new Error('Rules could not be saved'))
  await done
  assert.equal(results()[0], shown, 'The results go back to what they were')
  assert.equal(edits.getSnapshot().ignoring, null)
  assert.deepEqual(notices, [{ message: 'Could not update the ignore: Rules could not be saved', tone: 'error' }])
})

test('one ignore rule is on its way at a time; once it has answered, the next can be set', async () => {
  const shown = season({ parts: [{ key: 'Cour 1' }, { key: 'Cour 2' }] })
  const { edits, sent, last, notices } = library([shown])
  const seen: unknown[] = []
  edits.subscribe(() => seen.push(edits.getSnapshot().ignoring))

  const first = edits.send({ type: 'ignore', season: shown, part: 'Cour 1', ignored: true })
  await edits.send({ type: 'ignore', season: shown, part: 'Cour 2', ignored: true })
  assert.equal(sent.length, 1, 'A rule sent while another is on its way is not sent')
  last().answer()
  await first
  const second = edits.send({ type: 'ignore', season: shown, part: 'Cour 1', ignored: false })
  last().answer()
  await second
  assert.deepEqual(
    sent.map(request => request.args),
    [
      ['Sonarr:show', 1, 'Cour 1', true, 'always'],
      ['Sonarr:show', 1, 'Cour 1', false],
    ],
  )
  assert.deepEqual(seen, [{ season: 'show', part: 'Cour 1' }, null, { season: 'show', part: 'Cour 1' }, null])
  assert.deepEqual(
    notices.map(notice => notice.message),
    ['Cour 1 ignored', 'Cour 1 restored'],
  )
})

test('an ignore until SeaDex changes shows its kind at once, and says so once the server answers', async () => {
  const shown = season({ parts: [{ key: 'Cour 1' }, { key: 'Cour 2' }] })
  const { edits, shown: results, last, notices } = library([shown])

  const done = edits.send({
    type: 'ignore',
    season: shown,
    part: 'Cour 1',
    ignored: true,
    kind: 'until_targets_change',
  })
  const part = results()[0].parts?.find(record => record.label === 'Cour 1')
  assert.deepEqual([part?.ignored, part?.ignore_kind], [true, 'until_targets_change'], 'The kind shows at once')
  assert.deepEqual(last().args, ['Sonarr:show', 1, 'Cour 1', true, 'until_targets_change'])
  last().answer({ ...ANSWERED, excluded: true })
  await done
  assert.deepEqual(notices, [{ message: 'Cour 1 ignored until SeaDex changes', tone: 'success' }])
})

test('switching the kind of an ignore the server refuses takes the switch back', async () => {
  const shown = season({ parts: [{ key: '' }] })
  const ignored = { ...shown, excluded: true, ignore_kind: 'always' as const }
  const { edits, shown: results, last, notices } = library([ignored])

  const done = edits.send({ type: 'ignore', season: ignored, part: '', ignored: true, kind: 'until_targets_change' })
  assert.equal(results()[0].ignore_kind, 'until_targets_change', 'The switch shows at once')
  last().refuse(new Error('SeaDex lists no target for this to change, so it can only be ignored always'))
  await done
  assert.equal(results()[0], ignored, 'The ignore goes back to always')
  assert.deepEqual(notices, [
    {
      message:
        'Could not update the ignore: SeaDex lists no target for this to change, so it can only be ignored always',
      tone: 'error',
    },
  ])
})

test('a season saved before results named their library item cannot be ignored, and sends nothing', async () => {
  const shown = season({ library_key: undefined })
  const { edits, sent, notices } = library([shown])
  await edits.send({ type: 'ignore', season: shown, part: '', ignored: true })
  assert.deepEqual([sent.length, notices.length, edits.getSnapshot().ignoring], [0, 0, null])
})

const change = (id: string, detected_at: string): ReleaseChange => ({
  id,
  detected_at,
  kind: 'best',
  description: `Change ${id}`,
})

const withChanges = (): ResultItem[] => [
  { ...season(), unseen_changes: [change('a', '2026-01-01T00:00:00Z'), change('b', '2026-01-02T00:00:00Z')] },
  { ...season({ key: 'show-2', season: 2 }), unseen_changes: [change('c', '2026-01-03T00:00:00Z')] },
  {
    ...season({ key: 'other', library_key: 'Sonarr:other', title: 'Other', anilist_id: 2 }),
    unseen_changes: [change('d', '2026-01-04T00:00:00Z')],
  },
]
const unseenIds = (results: ResultItem[]) => results.map(result => (result.unseen_changes || []).map(({ id }) => id))

test('changes marked reviewed leave at once, the library is busy until the server answers, and Undo puts them back', async () => {
  const shown = withChanges()
  const { edits, shown: results, sent, last, notices } = library(shown)

  const done = edits.send({ type: 'mark-reviewed', ids: ['a', 'c'] })
  assert.deepEqual(unseenIds(results()), [['b'], [], ['d']], 'The changes leave before the server answers')
  assert.equal(results()[2], shown[2], 'A title with no reviewed change keeps its result')
  assert.equal(edits.getSnapshot().markingReviewed, true)
  assert.deepEqual([last().name, last().args], ['reviewReleaseChanges', [['a', 'c']]])
  last().answer({ ...ANSWERED, reviewed: 2 })
  await done
  assert.equal(edits.getSnapshot().markingReviewed, false)
  const [marked] = notices
  assert.deepEqual(
    [marked.message, marked.tone, marked.durationMs, marked.action?.label],
    ['2 changes marked reviewed', 'success', 12_000, 'Undo'],
  )

  marked.action!.onClick()
  assert.deepEqual(unseenIds(results()), [['a', 'b'], ['c'], ['d']], 'Undo shows the changes again at once')
  assert.deepEqual(
    [last().name, last().args],
    [
      'restoreReleaseChanges',
      [
        [
          { key: '["Sonarr:show",1]', change: change('a', '2026-01-01T00:00:00Z') },
          { key: '["Sonarr:show",2]', change: change('c', '2026-01-03T00:00:00Z') },
        ],
      ],
    ],
  )
  last().answer({ ...ANSWERED, restored: 2 })
  await settled()
  assert.equal(sent.length, 2)
  assert.deepEqual(notices.at(-1), { message: 'Changes are unseen again', tone: 'success' })
})

test('one batch of changes is marked reviewed at a time, and marking no changes sends nothing', async () => {
  const { edits, sent, last } = library(withChanges())
  await edits.send({ type: 'mark-reviewed', ids: [] })
  assert.deepEqual([sent.length, edits.getSnapshot().markingReviewed], [0, false])

  const first = edits.send({ type: 'mark-reviewed', ids: ['a'] })
  await edits.send({ type: 'mark-reviewed', ids: ['d'] })
  assert.equal(sent.length, 1, 'Changes sent while others are being marked reviewed are not sent')
  last().answer()
  await first
  const second = edits.send({ type: 'mark-reviewed', ids: ['d'] })
  assert.equal(sent.length, 2, 'Once answered, the next changes are sent')
  last().answer()
  await second
})

test('changes the server refuses to mark reviewed come back, and the notice says why; so does a refused Undo', async () => {
  const shown = withChanges()
  const { edits, shown: results, last, notices } = library(shown)

  const refused = edits.send({ type: 'mark-reviewed', ids: ['d'] })
  last().refuse(new Error('Changes could not be saved'))
  await refused
  assert.equal(results(), shown, 'The changes are unseen again')
  assert.equal(edits.getSnapshot().markingReviewed, false)
  assert.deepEqual(notices, [{ message: 'Could not mark changes reviewed: Changes could not be saved', tone: 'error' }])

  const marked = edits.send({ type: 'mark-reviewed', ids: ['d'] })
  last().answer()
  await marked
  notices.at(-1)!.action!.onClick()
  last().refuse(new Error('Changes could not be restored'))
  await settled()
  assert.deepEqual(unseenIds(results()), [['a', 'b'], ['c'], []], 'A refused Undo leaves the changes reviewed')
  assert.deepEqual(notices.at(-1), { message: 'Could not undo: Changes could not be restored', tone: 'error' })
})

test('marking changes reviewed keeps focus in the library as the changes leave, since the button that sent it may go with them', async () => {
  const { edits, last, focusKept } = library(withChanges())
  const done = edits.send({ type: 'mark-reviewed', ids: ['a'] })
  assert.equal(focusKept(), 1)
  last().answer()
  await done
  const ignored = edits.send({ type: 'ignore', season: season(), part: '', ignored: true })
  last().answer()
  await ignored
  assert.equal(focusKept(), 1, 'An ignore rule leaves its button in place')
})

test("correcting a season's match opens on that season, saves it for that season and rescans the title", async () => {
  const first = season()
  const second = season({ key: 'show-2', season: 2 })
  const { edits, last, notices, rescans } = library([first, second])

  await edits.send({ type: 'correct-match', card: 'card', result: second, season: 2 })
  assert.deepEqual(edits.getSnapshot().correction, { card: 'card', result: second, season: 2 })
  const saved = edits.send({ type: 'apply-match', anilistIds: [42, 43] })
  assert.deepEqual([last().name, last().args], ['setSeasonMappingOverride', ['Sonarr:show', 2, [42, 43]]])
  assert.deepEqual(
    edits.getSnapshot().correction,
    { card: 'card', result: second, season: 2 },
    'Open while it is saved',
  )
  last().answer({ ok: true, season: 2, anilist_ids: [42, 43] })
  await saved
  assert.equal(edits.getSnapshot().correction, null)
  assert.deepEqual(notices, [{ message: 'AniList match saved for Season 2; rescanning this title', tone: 'success' }])
  assert.deepEqual(rescans, ['Sonarr:show'])
})

test("correcting the title's match saves its first AniList entry for the title; clearing it restores automatic matching", async () => {
  const first = season()
  const { edits, sent, notices, rescans } = library([first])

  await edits.send({ type: 'correct-match', card: 'card', result: first, season: null })
  const saved = edits.send({ type: 'apply-match', anilistIds: [42, 43] })
  sent.at(-1)!.answer({ ok: true, anilist_id: 42 })
  await saved
  await edits.send({ type: 'correct-match', card: 'card', result: first, season: null })
  const cleared = edits.send({ type: 'apply-match', anilistIds: null })
  sent.at(-1)!.answer({ ok: true, anilist_id: null })
  await cleared
  assert.deepEqual(
    sent.map(request => [request.name, request.args]),
    [
      ['setMappingOverride', ['Sonarr:show', 42]],
      ['setMappingOverride', ['Sonarr:show', null]],
    ],
  )
  assert.deepEqual(
    notices.map(notice => notice.message),
    ['AniList match saved; rescanning this title', 'Automatic AniList matching restored; rescanning this title'],
  )
  assert.deepEqual(rescans, ['Sonarr:show', 'Sonarr:show'])
})

test('titles that share a card each have their match saved, rescanned and restored under their own library key', async () => {
  const shared = { group_id: 42, anilist_id: 42 }
  const series = season({ ...shared, library_key: 'Sonarr:item3' })
  const movie = (id: number) =>
    season({ ...shared, key: `movie-${id}`, library_key: `Radarr:item${id}`, arr: 'Radarr', season: 0 })
  const cards = groupResults([series, movie(7), movie(8)])
  assert.deepEqual(
    cards.map(card => card.key),
    ['42'],
  )
  const { edits, sent, rescans } = library(cards[0].seasons)
  for (const { seasons } of cards[0].titles)
    for (const anilistIds of [[9], null]) {
      await edits.send({ type: 'correct-match', card: '42', result: seasons[0], season: null })
      const saved = edits.send({ type: 'apply-match', anilistIds })
      sent.at(-1)!.answer()
      await saved
    }
  assert.deepEqual(
    sent.map(request => [request.name, request.args]),
    ['Sonarr:item3', 'Radarr:item7', 'Radarr:item8'].flatMap(key => [
      ['setMappingOverride', [key, 9]],
      ['setMappingOverride', [key, null]],
    ]),
  )
  assert.deepEqual([...new Set(rescans)], ['Sonarr:item3', 'Radarr:item7', 'Radarr:item8'])
})

async function applyMatches(edits: ResultsEdits, last: () => Pending, first: ResultItem) {
  for (const anilistIds of [[42], null]) {
    await edits.send({ type: 'correct-match', card: 'card', result: first, season: 1 })
    const saved = edits.send({ type: 'apply-match', anilistIds })
    last().answer()
    await saved
    assert.equal(edits.getSnapshot().correction, null, 'The match is saved, so its correction closes')
  }
}

test('a match corrected or restored while a scan runs is saved and shows after the next scan', async () => {
  const first = season()
  const { edits, last, notices } = library([first], async () => false)
  await applyMatches(edits, last, first)
  assert.deepEqual(notices, [
    { message: 'AniList match saved for Season 1; the new match shows after the next scan', tone: 'success' },
    { message: 'Automatic AniList matching restored; the new match shows after the next scan', tone: 'success' },
  ])
})

test('a match stays saved when the server refuses to rescan its title, and the notice gives the reason', async () => {
  const first = season()
  const { edits, last, notices } = library([first], async () => Promise.reject(new Error('Unknown library key')))
  await applyMatches(edits, last, first)
  assert.deepEqual(notices, [
    {
      message:
        'AniList match saved for Season 1; the new match shows after the next scan. Could not rescan this title now: Unknown library key',
      tone: 'error',
    },
    {
      message:
        'Automatic AniList matching restored; the new match shows after the next scan. Could not rescan this title now: Unknown library key',
      tone: 'error',
    },
  ])
})

test('a match the server refuses stays open and rejects with the reason, and nothing is rescanned', async () => {
  const first = season()
  const { edits, last, notices, rescans } = library([first])
  await edits.send({ type: 'correct-match', card: 'card', result: first, season: 1 })
  const saved = edits.send({ type: 'apply-match', anilistIds: [42] })
  last().refuse(new Error('AniList entry not found'))
  await assert.rejects(saved, /AniList entry not found/)
  assert.deepEqual(edits.getSnapshot().correction, { card: 'card', result: first, season: 1 })
  assert.deepEqual([notices, rescans], [[], []])

  await edits.send({ type: 'close-match', card: 'another card' })
  assert.deepEqual(
    edits.getSnapshot().correction,
    { card: 'card', result: first, season: 1 },
    "Another card's closing keeps it",
  )
  await edits.send({ type: 'close-match' })
  assert.equal(edits.getSnapshot().correction, null)
})

test('a title saved before results named their library item asks for a new scan before its match is corrected', async () => {
  const first = season({ library_key: undefined })
  const { edits, sent } = library([first])
  await edits.send({ type: 'correct-match', card: 'card', result: first, season: null })
  await assert.rejects(
    edits.send({ type: 'apply-match', anilistIds: [42] }),
    /Run a new scan before correcting this match/,
  )
  assert.equal(sent.length, 0)
})
