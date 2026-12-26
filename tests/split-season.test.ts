import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Release, ResultItem } from '../shared/contracts.js'
import {
  linkSplitSeasons,
  seasonAlone,
  splitSiblings,
  wholeRelease,
  wholeReleaseOf,
  wholeTransfer,
} from '../shared/split-season.js'
import { mapEpisodes } from '../server/episode-map.js'
import { normalizeResults } from '../server/result-model.js'
import { replaySplitCatalog } from './support/seadex-replay.js'

const HASH = 'a'.repeat(40)
const FILES = [1, 2, 3, 4, 5, 6].map(number => ({ name: `Bleach - ${String(number).padStart(3, '0')}.mkv`, length: 1 }))

const listing = (season: number, changes: Partial<Release> = {}): Release => ({
  kind: 'best',
  releaseGroup: 'Group',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 2,
  info_hashes: [HASH],
  torrent_available: true,
  selected_files: FILES.slice((season - 1) * 2, season * 2).map(file => file.name),
  torrent_files: [{ hash: HASH, files: FILES }],
  ...changes,
})

const splitSeason = (season: number, changes: Partial<ResultItem> = {}, release: Partial<Release> = {}) =>
  ({
    key: `bleach-${season}`,
    arr: 'Sonarr',
    title: 'Bleach',
    season,
    split_seasons: [1, 2, 3],
    library_key: 'Sonarr:item30',
    status: 'upgrade',
    have: [],
    releases: [listing(season, release)],
    ...changes,
  }) as unknown as ResultItem

const wholeOf = (results: ResultItem[], season: number) =>
  results.find(result => result.season === season)!.releases[0].whole_release

test('a release listed on several split seasons names them all, and those that hold it', () => {
  const linked = linkSplitSeasons([
    splitSeason(1, { have: ['Group'] }, { ownership: 'named' }),
    splitSeason(2),
    splitSeason(3),
  ])
  for (const season of [1, 2, 3]) assert.deepEqual(wholeOf(linked, season), { seasons: [1, 2, 3], held: [1] })
})

test('only the same release on the same title in the same instance is linked', () => {
  const otherInstance = splitSeason(3, { key: 'other-3', library_key: 'Sonarr@uhd:item30' })
  const otherRelease = splitSeason(2, {}, { releaseGroup: 'Other' })
  const linked = linkSplitSeasons([splitSeason(1), otherRelease, otherInstance])
  assert.equal(wholeOf(linked, 1), undefined)
  assert.deepEqual(splitSiblings([splitSeason(1), splitSeason(2), otherInstance])(splitSeason(1), listing(1)), [
    { key: 'bleach-2', release: 0 },
  ])
  const unsplit = splitSeason(4, { split_seasons: undefined })
  assert.deepEqual(splitSiblings([splitSeason(1), unsplit])(splitSeason(1), listing(1)), [])
})

test('a release that misfits the episode order on any split season offers no whole release on any', () => {
  const misfit = { excluded_by: 'Does not fit', excluded_kind: 'episode_order' as const }
  const linked = linkSplitSeasons([splitSeason(1), splitSeason(2, {}, misfit), splitSeason(3)])
  for (const season of [1, 2, 3]) assert.equal(wholeOf(linked, season), undefined)
  const preferred = { excluded_by: 'Not your quality', excluded_kind: 'preferences' as const }
  const kept = linkSplitSeasons([splitSeason(1), splitSeason(2, {}, preferred), splitSeason(3)])
  assert.deepEqual(wholeOf(kept, 1)?.seasons, [1, 2, 3])
})

test("a large library's split seasons are linked promptly, each to its own title's seasons", () => {
  const titles = 2000
  const results = Array.from({ length: titles }, (_, title) =>
    [1, 2, 3, 4].map(season =>
      splitSeason(
        season,
        { key: `title-${title}-${season}`, library_key: `Sonarr:item${title}`, split_seasons: [1, 2, 3, 4] },
        {},
      ),
    ),
  ).flat()
  for (const result of results)
    result.releases = ['A', 'B', 'C', 'D', 'E', 'F'].map(group => listing(result.season!, { releaseGroup: group }))
  const started = performance.now()
  const linked = linkSplitSeasons(results)
  const elapsed = performance.now() - started
  assert.equal(linked.length, titles * 4)
  for (const result of linked)
    for (const release of result.releases) assert.deepEqual(release.whole_release, { seasons: [1, 2, 3, 4], held: [] })
  assert.ok(elapsed < 1000, `${linked.length} split seasons linked in ${Math.round(elapsed)} ms`)
})

test('linking again replaces what was saved, so saved results offer only what the current rules allow', () => {
  const stale = { whole_release: { seasons: [1, 2, 3], held: [3] } }
  const saved = [
    splitSeason(1, {}, stale),
    splitSeason(2, {}, { ...stale, excluded_by: 'Does not fit', excluded_kind: 'episode_order' }),
    splitSeason(3, {}, stale),
  ]
  const loaded = normalizeResults(JSON.parse(JSON.stringify(saved)))
  for (const season of [1, 2, 3]) assert.equal(wholeOf(loaded, season), undefined)
  const fitting = normalizeResults(
    JSON.parse(JSON.stringify([saved[0], splitSeason(2, { have: ['Group'] }, { ownership: 'named' }), saved[2]])),
  )
  assert.deepEqual(wholeOf(fitting, 1), { seasons: [1, 2, 3], held: [2] })
  assert.deepEqual(linkSplitSeasons(fitting), fitting, 'linking is idempotent')
})

test('a row offers its whole release only on a split season, and a season alone does not go over Usenet', () => {
  const [season] = linkSplitSeasons([splitSeason(1, { have: ['Group'] }, { ownership: 'named' }), splitSeason(2)])
  const release = season.releases[0]
  assert.deepEqual(wholeReleaseOf(season, release), { seasons: [1, 2], held: [1], everyHeld: false })
  assert.equal(wholeReleaseOf({ ...season, split_seasons: undefined }, release), null)
  assert.equal(wholeReleaseOf(season, { ...release, whole_release: undefined }), null)
  assert.equal(wholeReleaseOf(season, { whole_release: { seasons: [1, 2], held: [1, 2] } })?.everyHeld, true)

  assert.equal(seasonAlone(season, release, 'torrent'), true)
  assert.equal(seasonAlone(season, release, 'usenet'), false)
  assert.equal(seasonAlone(season, { ...release, whole_release: undefined }, 'usenet'), true)
})

test('a transfer without a file scope is the whole release', () => {
  assert.equal(wholeTransfer({}), true)
  assert.equal(wholeTransfer({ scope: [] }), true)
  assert.equal(wholeTransfer({ scope: [FILES[0].name] }), false)
})

test('a release of one torrent per stretch of episodes is one whole release of all its torrents', async () => {
  const upload = (hash: string, from: number) => ({
    infoHash: hash,
    releaseGroup: 'Group',
    tracker: 'Nyaa',
    isBest: true,
    files: [from, from + 1, from + 2].map(episode => ({
      name: `[Group] Show - ${String(episode).padStart(3, '0')} [1080p].mkv`,
      length: 100 + episode,
    })),
  })
  const items = [{ alID: 500, notes: '', expand: { trs: [upload(HASH, 1), upload('b'.repeat(40), 4)] } }]
  const { results, violations } = await replaySplitCatalog(items, { alid: 500, seasons: [3, 3] })
  assert.deepEqual(violations, [])
  const [first, second] = results.map(result => result.releases[0])
  assert.deepEqual(first.info_hashes, [HASH])
  assert.deepEqual(second.info_hashes, ['b'.repeat(40)])
  for (const release of [first, second]) {
    assert.deepEqual(release.whole_release, { seasons: [1, 2], held: [] })
    const whole = wholeRelease(release)
    assert.deepEqual([...whole.info_hashes].sort(), [HASH, 'b'.repeat(40)])
    assert.equal(whole.size, 6 * 100 + 21)
    assert.equal(whole.selected_files, undefined)
  }
})

test('a split season lists no release that holds none of its episodes, or whose episodes cannot be read', async () => {
  const release = (infoHash: string, releaseGroup: string, names: string[]) => ({
    infoHash,
    releaseGroup,
    tracker: 'Nyaa',
    isBest: true,
    files: names.map(name => ({ name: `[${releaseGroup}] ${name}.mkv`, length: 100 })),
  })
  const episodes = (last: number) => Array.from({ length: last }, (_, index) => `Show - 0${index + 1}`)
  const trs = [
    release(HASH, 'Full', episodes(6)),
    release('b'.repeat(40), 'Early', episodes(4)),
    release('c'.repeat(40), 'Unread', ['Show Collection']),
  ]
  const { results, violations } = await replaySplitCatalog([{ alID: 500, notes: '', expand: { trs } }], {
    alid: 500,
    seasons: [3, 2, 1],
  })
  assert.deepEqual(violations, [])
  assert.deepEqual(
    results.map(result => result.releases.map(({ releaseGroup }) => releaseGroup).sort()),
    [['Early', 'Full'], ['Early', 'Full'], ['Full']],
  )
})

test('a release labelled as a later split season is listed for that season alone, however long it is', async () => {
  const release = (infoHash: string, releaseGroup: string, isBest: boolean, names: string[]) => ({
    infoHash,
    releaseGroup,
    tracker: 'Nyaa',
    isBest,
    files: names.map(name => ({ name: `[${releaseGroup}] ${name}.mkv`, length: 100 })),
  })
  const labelled = (season: number, count: number) =>
    Array.from({ length: count }, (_, index) => `Show - S0${season}E0${index + 1}`)
  const absolute = Array.from({ length: 9 }, (_, index) => `Show - 0${index + 1}`)
  const trs = [
    release(HASH, 'Whole', false, absolute),
    release('b'.repeat(40), 'Partial', true, labelled(2, 2)),
    release('c'.repeat(40), 'Second', true, labelled(2, 4)),
    release('d'.repeat(40), 'Third', true, labelled(3, 2)),
    release('e'.repeat(40), 'RunsOn', false, labelled(1, 9)),
  ]
  const { results, violations } = await replaySplitCatalog([{ alID: 500, notes: '', expand: { trs } }], {
    alid: 500,
    seasons: [3, 4, 2],
  })
  assert.deepEqual(violations, [])
  assert.deepEqual(
    results.map(result => result.releases.map(({ releaseGroup }) => releaseGroup).sort()),
    [
      ['RunsOn', 'Whole'],
      ['Partial', 'RunsOn', 'Second', 'Whole'],
      ['RunsOn', 'Third', 'Whole'],
    ],
  )
})

test('a split entry whose release labels its own season number is still counted from its first episode', () => {
  const episodes = [12, 12, 12, 12].flatMap((count, season) =>
    Array.from({ length: count }, (_, index) => ({
      season: season + 1,
      episode: index + 1,
      absolute: season * 12 + index + 1,
    })),
  )
  const files = Array.from({ length: 24 }, (_, index) => ({
    name: `Show - S02E${String(index + 1).padStart(2, '0')}.mkv`,
    length: 1,
  }))
  const anchored = (season: number, other: number) =>
    mapEpisodes({
      files,
      episodes,
      anchor: { season, episodes: Array.from({ length: 12 }, (_, index) => index + 1), entryStart: 25 },
      alsoListedFor: [{ season: other }],
    }).taken
  assert.deepEqual(anchored(3, 4), files.slice(0, 12))
  assert.deepEqual(anchored(4, 3), files.slice(12))
})

test('a partial episode selection never reopens a whole release forbidden by another split season', () => {
  const first = splitSeason(
    1,
    {},
    {
      episode_selection: { covered: [1, 2], held: [1], target: [1, 2], wanted: [2], scope: 'narrowed' },
      selected_files: [FILES[1].name],
    },
  )
  const second = splitSeason(2, {}, { excluded_by: 'Wrong numbering', excluded_kind: 'episode_order' })
  const [linked] = linkSplitSeasons([first, second])
  assert.equal(wholeReleaseOf(linked, linked.releases[0]), null)
  const [safe] = linkSplitSeasons([first, splitSeason(2)])
  assert.deepEqual(wholeReleaseOf(safe, safe.releases[0])?.seasons, [1, 2])
})
