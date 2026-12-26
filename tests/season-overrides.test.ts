import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { createAniList } from '../server/anilist.js'
import { DEFAULT_CONFIG } from '../server/config.js'
import { buildScanHistoryEntry } from '../server/history.js'
import { clearResults, currentResults } from '../server/current-results.js'
import { normalizeResults } from '../server/result-model.js'
import { createScanService, type ScanDependencies } from '../server/scan.js'
import { createScanCoordinator, scanCoordinator } from '../server/scan-coordinator.js'
import { loadUserRules, renewTargetIgnores, type UserRules } from '../server/user-rules.js'
import type { ChainEntry, JsonObject, SeaDexEntry } from '../server/types.js'
import { groupResults } from '../frontend/src/utils.js'
import type { GroupedCard } from '../frontend/src/types.js'
import { seasonAnilistIds } from '../shared/season-parts.js'
import { stubAniList } from './support/anilist.js'
import { seadexEntry } from './support/seadex-entry.js'
import { libraryResults } from '../server/results-view.js'
import { withEpisodes, type CountedItem } from './support/library-items.js'

const entry = (id: number, season = 1): ChainEntry => ({
  season,
  id,
  ids: [id],
  parts: [{ id, episodeCount: 2 }],
  episodeCount: 2,
})
const local = { groups: ['Local'], size: 200, episode_numbers: [1, 2] }
const EDGERUNNERS: CountedItem = {
  arr: 'Sonarr',
  id: 10,
  title: 'Cyberpunk: Edgerunners',
  seasons: { 1: local, 2: local },
}
const media = (id: number, sequel?: number): JsonObject => ({
  id,
  format: 'ONA',
  episodes: 2,
  title: { english: `Anime ${id}` },
  relations: { edges: sequel ? [{ relationType: 'SEQUEL', node: { id: sequel } }] : [] },
})
const catalog = (id: number): SeaDexEntry =>
  seadexEntry(
    [
      {
        releaseGroup: `Best ${id}`,
        is_best: true,
        size: 300,
        file_count: 2,
        tracker: 'Nyaa',
        quality: '1080p',
        tags: [],
        info_hashes: [id.toString(16).padStart(40, '0')],
      },
    ],
    { url: `https://seadex.moe/${id}/` },
  )

async function scan(
  rules: UserRules,
  { items = [EDGERUNNERS], ...overrides }: ScanDependencies & { items?: CountedItem[] } = {},
) {
  createScanCoordinator()
  clearResults()
  await createScanService({
    localItems: async () => items.map(withEpisodes),
    anilist: stubAniList({ chain: [entry(100), entry(200, 2)] }),
    seadexBest: async () => new Map([100, 200, 201, 900].map(id => [id, catalog(id)])),
    loadUserRules: () => rules,
    recordReleaseChanges: async () => {},
    autoNotifyNew: async () => 0,
    recordScanHistory: async (comparison, runAt) => buildScanHistoryEntry(comparison, runAt),
    ...overrides,
  }).run(DEFAULT_CONFIG)
  assert.equal(scanCoordinator().statusFields().error, null)
  return currentResults().results
}

test('a disconnected second season resolves independently without changing season one', async () => {
  const results = await scan(
    { mappings: {}, season_mappings: { 'Sonarr:item10:2': [200] }, exclusions: [] },
    {
      items: [
        {
          arr: 'Sonarr',
          id: 10,
          title: 'Cyberpunk: Edgerunners',
          seasons: { 1: { ...local, groups: ['Best 100'] }, 2: local },
        },
      ],
      anilist: stubAniList({
        chain: (_title, request) => {
          assert.deepEqual(request.requiredSeasons, [1], 'Manual seasons do not trigger automatic-chain refreshes')
          return [entry(100)]
        },
      }),
    },
  )
  assert.deepEqual(
    results.map(result => [result.anilist_id, result.match_status, result.season_mapping_override]),
    [
      [100, 'matched', false],
      [200, 'matched', true],
    ],
  )
  assert.deepEqual(
    results.map(result => result.best_group),
    ['Best 100', 'Best 200'],
  )
  assert.deepEqual(
    results.map(result => result.status),
    ['best', 'upgrade'],
  )
  assert.equal(groupResults(libraryResults(results)).length, 1)
  assert.equal(groupResults(libraryResults(results))[0].titleStatus.kind, 'upgrade')
  assert.equal(
    normalizeResults(results)[1].season_mapping_override,
    true,
    'Saved results retain the manual season marker',
  )
})

test('manual season matches take priority over automatic and show-level matches', async () => {
  let base: number | undefined
  const results = await scan(
    { mappings: { 'Sonarr:item10': 100 }, season_mappings: { 'Sonarr:item10:1': [900] }, exclusions: [] },
    {
      anilist: stubAniList({
        chain: (_title, request) => {
          base = request.mappingId
          return [entry(100), entry(200, 2)]
        },
      }),
    },
  )
  assert.equal(base, 100)
  assert.deepEqual(
    results.map(result => result.anilist_id),
    [900, 200],
  )
  assert.deepEqual(
    results.map(result => result.group_id),
    [100, 100],
    'Changing season one preserves the show anchor',
  )
})

describe('the card of a series whose title was matched to another anime', () => {
  const card = (cards: GroupedCard[], title: string) =>
    cards
      .filter(({ titles }) => titles.some(shown => shown.title === title))
      .map(shown => [shown.title, shown.anilist_id, shown.image, shown.titles.length])

  async function cards(seasons: number[], corrected: Record<number, number[]>, mapping?: number) {
    const anilist = createAniList({
      offlineMedia: Object.fromEntries(
        [100, 200, 900, 901].map(id => [
          id,
          { ...media(id, id === 100 ? 200 : undefined), coverImage: { large: `cover ${id}` } },
        ]),
      ),
      cacheFile: join(cacheDir, 'anilist_cache.json'),
    })
    const results = await scan(
      {
        mappings: mapping ? { 'Sonarr:item11': mapping } : {},
        season_mappings: Object.fromEntries(
          Object.entries(corrected).map(([season, ids]) => [`Sonarr:item11:${season}`, ids]),
        ),
        exclusions: [],
      },
      {
        anilist,
        items: [
          { arr: 'Sonarr', id: 10, title: 'Bleach', seasons: { 1: local } },
          { arr: 'Sonarr', id: 11, title: 'Other', seasons: Object.fromEntries(seasons.map(each => [each, local])) },
        ],
      },
    )
    return groupResults(libraryResults(results))
  }

  let cacheDir = ''
  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), 'seadex-card-'))
    const lookup = { id: 100, format: 'TV' }
    writeFileSync(
      join(cacheDir, 'anilist_cache.json'),
      JSON.stringify({ 'lookup:v3:Bleach': lookup, 'lookup:v3:Other': lookup }),
    )
  })
  afterEach(() => rmSync(cacheDir, { recursive: true, force: true }))

  const wrong = [['Bleach', 100, 'cover 100', 2]]
  const moved = [['Other', 900, 'cover 900', 1]]

  test('moves with the match of its only season, as it does with the match of its title', async () => {
    assert.deepEqual(card(await cards([1], {}), 'Other'), wrong)
    assert.deepEqual(card(await cards([1], {}, 900), 'Other'), moved)
    assert.deepEqual(card(await cards([1], { 1: [900, 901] }), 'Other'), moved)
    assert.deepEqual(card(await cards([2], { 2: [900] }), 'Other'), moved)
    assert.deepEqual(card(await cards([1], { 1: [901] }, 900), 'Other'), [['Other', 900, 'cover 901', 1]])
  })

  test('stays while a season keeps its own match, and moves once every season from the first has another', async () => {
    assert.deepEqual(card(await cards([1, 2], { 1: [900] }), 'Other'), wrong)
    assert.deepEqual(card(await cards([1, 2], { 2: [900] }), 'Other'), wrong)
    assert.deepEqual(card(await cards([2, 3], { 2: [900], 3: [901] }), 'Other'), wrong)
    assert.deepEqual(card(await cards([1, 2], { 1: [900], 2: [901] }), 'Other'), moved)
  })
})

test('ordered manual cour entries preserve per-cour recommendations and ownership', async () => {
  const results = await scan(
    { mappings: {}, season_mappings: { 'Sonarr:item10:2': [201, 200] }, exclusions: [] },
    {
      items: [
        {
          arr: 'Sonarr',
          id: 10,
          title: 'Anime',
          seasons: {
            2: { ...local, groups: ['Best 201', 'Local'], groups_by_episode: { 'Best 201': [1], Local: [2] } },
          },
        },
      ],
    },
  )
  assert.deepEqual(seasonAnilistIds(results[0]), [201, 200])
  assert.deepEqual(
    results[0].releases.map(release => [release.part, release.releaseGroup]),
    [
      ['Cour 1', 'Best 201'],
      ['Cour 2', 'Best 200'],
    ],
  )
  assert.deepEqual(
    results[0].parts?.map(part => [part.label, part.holders]),
    [
      ['Cour 1', ['Best 201']],
      ['Cour 2', ['Local']],
    ],
  )
})

test('a matched season without SeaDex coverage is missing rather than awaiting match review', async () => {
  const results = await scan({ mappings: {}, season_mappings: { 'Sonarr:item10:2': [999] }, exclusions: [] })
  assert.equal(results[1].anilist_id, 999)
  assert.equal(results[1].status, 'missing')
  assert.equal(results[1].match_status, 'matched')
  assert.equal(groupResults(libraryResults(results))[0].titleStatus.kind, 'partial')
})

test('manual matches still work and stay grouped when the automatic title lookup finds nothing', async () => {
  const results = await scan(
    { mappings: {}, season_mappings: { 'Sonarr:item10:2': [200] }, exclusions: [] },
    { anilist: stubAniList({ chain: [] }) },
  )
  assert.equal(results[0].match_status, 'unmatched')
  assert.equal(results[1].match_status, 'matched')
  assert.equal(groupResults(libraryResults(results)).length, 1)
})

test('an invalid explicit match stays unresolved instead of falling back to another anime', async () => {
  const results = await scan(
    { mappings: {}, season_mappings: { 'Sonarr:item10:2': [999] }, exclusions: [] },
    { anilist: stubAniList({ chain: [entry(100), entry(200, 2)], season: () => null }) },
  )
  assert.equal(results[1].anilist_id, null)
  assert.equal(results[1].match_status, 'unmatched')
  assert.equal(results[1].season_mapping_override, true)
  assert.deepEqual(seasonAnilistIds(results[1]), [999], 'The invalid choice remains available to correct or reset')
  assert.deepEqual(results[1].releases, [])
})

test('removing a season override restores automatic mapping without affecting other seasons', async () => {
  const rules: UserRules = { mappings: {}, season_mappings: { 'Sonarr:item10:2': [900] }, exclusions: [] }
  assert.equal((await scan(rules))[1].anilist_id, 900)
  delete rules.season_mappings!['Sonarr:item10:2']
  const restored = await scan(rules)
  assert.deepEqual(
    restored.map(result => result.anilist_id),
    [100, 200],
  )
  assert.equal(restored[1].season_mapping_override, false)
})

test('season mappings survive rule reloads and clearing scan caches, including legacy rules', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seadex-season-rules-'))
  try {
    const file = join(dir, 'rules.json')
    writeFileSync(file, JSON.stringify({ mappings: { 'Sonarr:item10': 100 }, exclusions: ['Sonarr:item10:1:*'] }))
    const legacy = loadUserRules(file)
    assert.deepEqual(legacy.season_mappings, {})
    const rules = { ...legacy, season_mappings: { 'Sonarr:item10:2': [201, 200] } }
    writeFileSync(file, JSON.stringify(rules))
    await renewTargetIgnores([], file)
    createAniList({ cacheFile: join(dir, 'cache.json') }).clear()
    clearResults()
    assert.deepEqual(loadUserRules(file), rules)
    writeFileSync(
      file,
      JSON.stringify({
        ...rules,
        season_mappings: {
          valid: [200],
          duplicate: [1, 1],
          empty: [],
          invalid: [0],
          text: ['200'],
          huge: [Number.MAX_SAFE_INTEGER + 1],
        },
      }),
    )
    assert.deepEqual(loadUserRules(file).season_mappings, { valid: [200] })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a newly discovered sequel from the refreshed cache resolves during the same scan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seadex-sequel-refresh-'))
  try {
    const cacheFile = join(dir, 'anilist_cache.json')
    writeFileSync(
      cacheFile,
      JSON.stringify({
        'lookup:v3:Cyberpunk: Edgerunners': { id: 100, format: 'TV' },
        'chain:v10:100': { chain: [entry(100)], fetched_at: Date.now() },
      }),
    )
    const anilist = createAniList({
      cacheFile,
      sleep: async () => {},
      fetch: async (_url, init) => {
        const { variables } = JSON.parse(String(init?.body || '{}')) as { variables: { ids: number[] } }
        return Response.json({
          data: {
            Page: {
              media: variables.ids.map(id => media(id, id === 100 ? 200 : undefined)),
            },
          },
        })
      },
    })
    const results = await scan({ mappings: {}, exclusions: [] }, { anilist })
    assert.deepEqual(
      results.map(result => result.match_status),
      ['matched', 'matched'],
    )
    assert.equal(results[1].anilist_id, 200)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
