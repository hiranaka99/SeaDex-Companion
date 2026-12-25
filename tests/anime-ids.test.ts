import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAniList, type AniListTitleRequest } from '../server/anilist.js'
import { createSeriesIds, firstSeasonIds } from '../server/anime-ids.js'
import type { JsonObject } from '../server/types.js'
import { metadataPages, parseGraphQL } from './support/anilist.js'

const DAY = 24 * 60 * 60_000

const listed = (tvdb_id: number, anilist_id: number, extra: JsonObject = {}): JsonObject => ({
  type: 'TV',
  tvdb_id,
  anilist_id,
  season: { tvdb: 1 },
  ...extra,
})

const media = (id: number, extra: JsonObject = {}): JsonObject => ({
  id,
  type: 'ANIME',
  format: 'TV',
  episodes: 12,
  title: { romaji: `Anime ${id}` },
  relations: { edges: [] },
  ...extra,
})

const series = (title: string, tvdbId?: number): AniListTitleRequest => ({
  title,
  kind: 'series',
  tvdbId,
  requiredSeasons: [1],
})

function temporaryDirectory(t: { after(fn: () => void): void }): string {
  const directory = mkdtempSync(join(tmpdir(), 'anime-ids-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function anilistFixture(answers: {
  found?: Record<string, number | number[]>
  read?: (id: number) => JsonObject | null
}) {
  const sent: Array<string | number[]> = []
  const fetch = async (_url: string, init?: RequestInit) => {
    const { variables, pages } = parseGraphQL(init)
    if (!pages.length) {
      sent.push(String(variables.t))
      const ids = [answers.found?.[String(variables.t)] ?? []].flat()
      return Response.json({ data: { Page: { media: ids.map(id => answers.read?.(id) ?? media(id)) } } })
    }
    sent.push(...pages)
    const read = answers.read ?? media
    const known = pages.map(ids => ids.filter(id => read(id)))
    return Response.json({ data: metadataPages(known, id => read(id)!) })
  }
  return { sent, fetch }
}

test('a TVDB ID leads to the one entry that starts its first season, a TV entry before a web series', () => {
  const ids = firstSeasonIds([
    listed(1, 10),
    listed(1, 11, { season: { tvdb: 2 } }),
    listed(1, 12, { episode_offset: { tvdb: 12 } }),
    listed(1, 13, { type: 'OVA' }),
    listed(2, 20, { type: 'ONA' }),
    listed(3, 30, { type: 'ONA' }),
    listed(3, 31),
    listed(4, 40),
    listed(4, 41),
    listed(5, 50, { type: 'ONA' }),
    listed(5, 51),
    listed(5, 52),
    listed(6, 60, { season: undefined }),
    listed(8, 80, { type: 'ONA' }),
    listed(8, 81, { season: { tvdb: 2 } }),
    listed(8, 82, { season: { tvdb: 2 }, episode_offset: { tvdb: 12 } }),
    listed(8, 83, { type: 'ONA', season: { tvdb: 3 } }),
    listed(9, 90, { season: { tvdb: 2 } }),
    { type: 'TV', tvdb_id: 7, season: { tvdb: 1 } },
    null,
  ])
  assert.deepEqual(
    [...ids].sort(([left], [right]) => left - right),
    [
      [1, [10]],
      [2, [20]],
      [3, [31]],
      [8, [80, 81]],
    ],
    'Beside a web series, the later TV entries stay in question',
  )
  assert.equal(firstSeasonIds({ message: 'not a list' }).size, 0)
})

test('the list is downloaded once a week, kept over a restart, and a failed refresh keeps the saved one', async t => {
  const file = join(temporaryDirectory(t), 'anime_ids.json')
  let clock = 100 * DAY
  let downloads = 0
  let answer = () => Response.json([listed(1, 10)])
  const start = () =>
    createSeriesIds({
      file,
      now: () => clock,
      fetch: async () => {
        downloads++
        return answer()
      },
    })
  const first = start()
  assert.deepEqual([...(await first())], [[1, [10]]])
  await first()
  assert.deepEqual([...(await start()())], [[1, [10]]])
  assert.equal(downloads, 1)

  clock += 7 * DAY
  const restarted = start()
  for (const failure of [new Response('', { status: 503 }), new Response('not JSON'), Response.json([])]) {
    answer = () => failure
    assert.deepEqual([...(await restarted())], [[1, [10]]])
  }
  assert.equal(downloads, 4)
  answer = () => Response.json([listed(1, 11)])
  assert.deepEqual([...(await restarted())], [[1, [11]]])
  assert.deepEqual([...(await start()())], [[1, [11]]])
  assert.equal(downloads, 5)
})

test('a list an earlier version saved, which names one entry a series, is downloaded again', async t => {
  const file = join(temporaryDirectory(t), 'anime_ids.json')
  writeFileSync(file, JSON.stringify({ fetched_at: 100 * DAY, ids: [[1, 9]] }))
  const seriesIds = createSeriesIds({ file, now: () => 100 * DAY, fetch: async () => Response.json([listed(1, 10)]) })
  assert.deepEqual([...(await seriesIds())], [[1, [10]]])
})

test('without a list or a saved copy no series has an ID, and the download is tried again', async t => {
  let downloads = 0
  const seriesIds = createSeriesIds({
    file: join(temporaryDirectory(t), 'anime_ids.json'),
    fetch: async () => {
      downloads++
      throw new Error('offline')
    },
  })
  assert.equal((await seriesIds()).size, 0)
  assert.equal((await seriesIds()).size, 0)
  assert.equal(downloads, 2)
})

test('series with a known TVDB ID are matched in one metadata request, and only the others are searched', async () => {
  const { sent, fetch } = anilistFixture({
    found: { Unlisted: 90, Removed: 91, 'Now a movie': 92, Shared: 93, 'No ID': 94 },
    read: id => (id === 11 ? null : media(id, id === 12 ? { format: 'MOVIE' } : {})),
  })
  const anilist = createAniList({
    now: () => 1_000_000,
    sleep: async () => {},
    fetch,
    seriesIds: async () =>
      new Map([
        [1, [10]],
        [2, [11]],
        [3, [12]],
        [4, [13]],
        [5, [14]],
      ]),
  })
  const requests = [
    series('Known', 1),
    series('Unlisted', 99),
    series('Removed', 2),
    series('Now a movie', 3),
    series('Shared', 4),
    series('Shared', 5),
    series('No ID'),
  ]
  const looked: Array<[string, number, number]> = []
  await anilist.warm(requests, (...progress) => looked.push(progress))
  assert.deepEqual(sent.slice(0, 6), [[10, 11, 12], 'Unlisted', 'Removed', 'Now a movie', 'Shared', 'No ID'])
  assert.deepEqual(looked[0], ['Unlisted', 0, 5])
  assert.equal(looked.length, 5)
  const groups = []
  for (const request of requests) groups.push((await anilist.resolveTitle(request)).groupId)
  assert.deepEqual(groups, [10, 90, 91, 92, 93, 93, 94])
})

test('a title already matched keeps its match and needs no list', async () => {
  const { sent, fetch } = anilistFixture({ found: { Show: 90 } })
  let loads = 0
  const anilist = createAniList({
    now: () => 1_000_000,
    sleep: async () => {},
    fetch,
    seriesIds: async () => {
      loads++
      return new Map([[1, [10]]])
    },
  })
  await anilist.warm([series('Show')])
  assert.equal(loads, 0, 'A series without a TVDB ID needs no list')
  const asked = sent.length
  await anilist.warm([series('Show', 1)])
  assert.equal((await anilist.resolveTitle(series('Show', 1))).groupId, 90)
  assert.equal(loads, 0)
  assert.equal(sent.length, asked)
})

test('a title without a match is searched again after three days, also over a restart', async t => {
  const cacheFile = join(temporaryDirectory(t), 'anilist_cache.json')
  const found: Record<string, number> = {}
  const { sent, fetch } = anilistFixture({ found })
  let clock = 100 * DAY
  const start = () => createAniList({ cacheFile, now: () => clock, sleep: async () => {}, fetch })
  const scan = async (anilist: ReturnType<typeof start>) => {
    const looked: string[] = []
    await anilist.warm([series('Nowhere')], title => looked.push(title))
    const { groupId } = await anilist.resolveTitle(series('Nowhere'))
    await anilist.save()
    return { looked, groupId }
  }
  assert.deepEqual(await scan(start()), { looked: ['Nowhere'], groupId: null })
  assert.deepEqual(sent, ['Nowhere'])
  found.Nowhere = 5
  clock += 3 * DAY - 1
  assert.deepEqual(await scan(start()), { looked: [], groupId: null })
  assert.deepEqual(sent, ['Nowhere'])
  clock += 1
  assert.deepEqual(await scan(start()), { looked: ['Nowhere'], groupId: 5 })
  assert.deepEqual(sent, ['Nowhere', 'Nowhere', [5]])
})

test('a 404 is not remembered as a title without a match', async () => {
  let searches = 0
  const anilist = createAniList({
    now: () => 1_000_000,
    sleep: async () => {},
    fetch: async () => {
      searches++
      return new Response('', { status: 404 })
    },
  })
  await anilist.warm([series('Show')])
  await anilist.warm([series('Show')])
  assert.equal(searches, 2)
})

function removalFixture(match: {
  found: Record<string, number | number[]>
  tvdbIds?: [number, number[]][]
  entries?: Record<number, JsonObject>
}) {
  const removed = new Set<number>()
  const state = { clock: 100 * DAY, failing: false }
  const { sent, fetch } = anilistFixture({
    found: match.found,
    read: id => (removed.has(id) ? null : media(id, match.entries?.[id])),
  })
  const anilist = createAniList({
    now: () => state.clock,
    sleep: async () => {},
    fetch: async (url, init) =>
      state.failing && parseGraphQL(init).pages.length ? new Response('', { status: 503 }) : fetch(url, init),
    seriesIds: async () => new Map(match.tvdbIds),
  })
  const scan = async (request = series('Show')) => {
    sent.length = 0
    await anilist.warm([request])
    const { chain, groupId } = await anilist.resolveTitle(request)
    return { ids: chain.map(entry => entry.id), groupId, searched: sent.filter(asked => typeof asked === 'string') }
  }
  return { removed, state, sent, scan }
}

test('a title whose AniList entry was removed is searched again on the scan that finds out', async () => {
  const found: Record<string, number> = { Show: 10 }
  const { removed, state, scan } = removalFixture({ found })
  for (const request of [series('Show'), { ...series('Show'), kind: 'movie' as const }]) {
    found.Show = 10
    removed.clear()
    assert.deepEqual(await scan(request), { ids: [10], groupId: 10, searched: ['Show'] })
    found.Show = 11
    removed.add(10)
    state.clock += DAY
    assert.deepEqual(await scan(request), { ids: [11], groupId: 11, searched: ['Show'] })
    state.clock += DAY
    assert.deepEqual(await scan(request), { ids: [11], groupId: 11, searched: [] })
  }
})

test('a series whose AniList entry was removed is matched by its TVDB ID before it is searched', async () => {
  const tvdbIds: [number, number[]][] = [[1, [10]]]
  const { removed, state, scan } = removalFixture({ found: { Show: 12 }, tvdbIds })
  assert.deepEqual(await scan(series('Show', 1)), { ids: [10], groupId: 10, searched: [] })
  removed.add(10)
  tvdbIds[0] = [1, [11]]
  state.clock += DAY
  assert.deepEqual(await scan(series('Show', 1)), { ids: [11], groupId: 11, searched: [] })
})

test('a movie whose AniList entry was removed is matched to the film of its year again, not to its namesake', async () => {
  const film = (seasonYear: number) => ({ format: 'MOVIE', episodes: 1, seasonYear, title: { english: 'Show' } })
  const found = { Show: [10, 20] }
  const { removed, state, scan } = removalFixture({
    found,
    entries: { 10: film(2019), 11: film(2019), 20: film(2016) },
  })
  const request = { ...series('Show'), kind: 'movie' as const, year: 2019 }
  assert.equal((await scan(request)).groupId, 10)
  found.Show = [10, 11, 20]
  removed.add(10)
  state.clock += DAY
  assert.deepEqual(await scan(request), { ids: [11], groupId: 11, searched: ['Show'] })
})

test('a series that loses its entry is not matched to a web short of another year, but moves from the short to the series', async () => {
  const entries = { 9: { format: 'ONA', seasonYear: 2011 }, 10: { seasonYear: 2015 }, 11: { seasonYear: 2015 } }
  const { removed, state, scan } = removalFixture({ found: { Show: 11 }, tvdbIds: [[1, [9, 10]]], entries })
  const request = { ...series('Show', 1), firstSeasonYear: 2015 }
  assert.deepEqual(await scan(request), { ids: [10], groupId: 10, searched: [] })
  removed.add(10)
  state.clock += DAY
  assert.deepEqual(await scan(request), { ids: [11], groupId: 11, searched: ['Show'] })

  const short = removalFixture({ found: {}, tvdbIds: [[1, [9, 10]]], entries })
  assert.equal((await short.scan({ ...request, firstSeasonYear: 2011 })).groupId, 9)
  short.removed.add(9)
  short.state.clock += DAY
  assert.deepEqual(await short.scan(request), { ids: [10], groupId: 10, searched: [] })
})

test('a title whose removed entry has no successor is searched every three days, also while a search still names it', async () => {
  for (const stillNamed of [true, false]) {
    const found: Record<string, number> = { Show: 10 }
    const { removed, state, scan } = removalFixture({ found })
    await scan()
    if (!stillNamed) delete found.Show
    removed.add(10)
    const searches: number[] = []
    for (let day = 1; day <= 7; day++) {
      state.clock += DAY
      const { groupId, searched } = await scan()
      assert.equal(groupId, null)
      if (searched.length) searches.push(day)
    }
    assert.deepEqual(searches, [1, 4, 7])
  }
})

test('a failed AniList request keeps the match and searches nothing', async () => {
  const found = { Show: 10 }
  const { state, sent, scan } = removalFixture({ found })
  await scan()
  found.Show = 11
  state.clock += DAY
  state.failing = true
  await assert.rejects(scan(), /batch request failed/)
  assert.deepEqual(sent, [])
  state.failing = false
  assert.deepEqual(await scan(), { ids: [10], groupId: 10, searched: [] })
})

test('an entry missing from only one AniList answer keeps its title, whatever a search would answer', async () => {
  for (const tvdbId of [undefined, 1]) {
    const found = { Show: 10 }
    let clock = 100 * DAY
    let gap = false
    const { sent, fetch } = anilistFixture({ found, read: id => (gap ? null : media(id)) })
    const anilist = createAniList({
      now: () => clock,
      sleep: async () => {},
      fetch: async (url, init) => {
        const answer = await fetch(url, init)
        gap = false
        return answer
      },
      seriesIds: async () => new Map([[1, [10]]]),
    })
    const request = series('Show', tvdbId)
    await anilist.warm([request])
    found.Show = 11
    gap = true
    clock += DAY
    sent.length = 0
    await anilist.warm([request])
    assert.equal((await anilist.resolveTitle(request)).groupId, 10)
    assert.deepEqual(sent, [[10], [10]])
  }
})

test('an entry AniList lists again is matched when its title is next searched', async () => {
  const { removed, state, scan } = removalFixture({ found: { Show: 10 } })
  await scan()
  removed.add(10)
  state.clock += DAY
  assert.equal((await scan()).groupId, null)
  removed.clear()
  state.clock += 3 * DAY
  assert.deepEqual(await scan(), { ids: [10], groupId: 10, searched: ['Show'] })
})

test('a series the list starts with an earlier web short is matched to its TV entry when season 1 aired with that', async () => {
  const web = (id: number, seasonYear: number | null, romaji: string) =>
    media(id, { format: 'ONA', seasonYear, episodes: 4, title: { romaji } })
  const entries = new Map(
    [
      web(9911, 2011, 'Houkago no Pleiades (ONA)'),
      media(17919, { seasonYear: 2015, title: { english: 'Wish Upon the Pleiades' } }),
      web(15359, 2012, 'Kyousougiga (2012)'),
      media(19703, { seasonYear: 2013, episodes: 10, title: { english: 'Kyousougiga' } }),
      web(111433, null, 'Hentatsu'),
      media(114417, { format: 'TV_SHORT', seasonYear: 2020, title: { romaji: 'Hentatsu (TV Short)' } }),
    ].map(entry => [Number(entry.id), entry]),
  )
  const later = { season: { tvdb: 2 } }
  const list = [
    listed(227891, 9911, { type: 'ONA' }),
    listed(227891, 17919, later),
    listed(254658, 10893, { type: 'ONA', season: { tvdb: 0 } }),
    listed(254658, 15359, { type: 'ONA' }),
    listed(254658, 19703, later),
    listed(358890, 111433, { type: 'ONA' }),
    listed(358890, 114417, later),
  ]
  const matched = async (title: string, tvdbId: number, firstSeasonYear?: number) => {
    const { sent, fetch } = anilistFixture({ read: id => entries.get(id) ?? null })
    const anilist = createAniList({
      now: () => 1_000_000,
      sleep: async () => {},
      fetch,
      seriesIds: async () => firstSeasonIds(list),
    })
    const request = { ...series(title, tvdbId), firstSeasonYear }
    await anilist.warm([request])
    assert.ok(!sent.includes(title), 'The list settles it without a search')
    return (await anilist.resolveTitle(request)).chain[0].id
  }
  assert.equal(await matched('Wish Upon the Pleiades', 227891, 2015), 17919)
  assert.equal(await matched('Kyousougiga', 254658, 2013), 19703)
  assert.equal(await matched('Hentatsu', 358890, 2018), 111433, 'Sonarr has the web short as season 1')
  assert.equal(await matched('Kyousougiga', 254658), 15359, 'Without an air date the list decides')
})
