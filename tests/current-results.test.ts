import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { currentResults, resultsRevision } from '../server/current-results.js'
import { libraryRoutes } from '../server/library-routes.js'
import { RELEASE_CHANGES_FILE, USER_RULES_FILE } from '../server/paths.js'
import { routeTable } from '../server/router.js'
import { loadUserRules } from '../server/user-rules.js'
import { ignoreRuleOf } from './support/user-rules.js'
import { withIgnoreRule } from '../frontend/src/ignore-rules.js'
import { releaseResultIdentity } from '../shared/release-changes.js'
import { seasonPart, seasonParts } from '../shared/season-parts.js'
import type { ReleaseChange, Release, ResultItem } from '../shared/contracts.js'
import { seasonResult, seedResults } from './support/results.js'
import { libraryResults } from '../server/results-view.js'

const release = (part: string, hash: string): Release => ({
  kind: 'best',
  releaseGroup: 'Group A',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 100,
  info_hashes: [hash.repeat(40)],
  torrent_available: true,
  part,
})

const library = (): ResultItem[] => [
  seasonResult({
    key: 'Sonarr:10:1',
    library_key: 'Sonarr:item10',
    arr: 'Sonarr',
    title: 'Split anime',
    season: 1,
    releases: [release('Cour 1', 'a'), release('Cour 2', 'b')],
  }),
  seasonResult({ key: 'Sonarr:10:2', library_key: 'Sonarr:item10', arr: 'Sonarr', title: 'Split anime', season: 2 }),
  seasonResult({ key: 'Sonarr:11:1', library_key: 'Sonarr:item11', arr: 'Sonarr', title: 'Other anime', season: 1 }),
  seasonResult({ key: 'Radarr:12', library_key: 'Radarr:item12', arr: 'Radarr', title: 'A film', season: null }),
]

const change = (id: string, detectedAt = '2026-11-04T12:00:00.000Z'): ReleaseChange => ({
  id,
  kind: 'alternative',
  description: `New alternative: ${id}`,
  detected_at: detectedAt,
})

async function post(path: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const answer = { status: 0, text: '' }
  const response = {
    writeHead: (status: number) => {
      answer.status = status
    },
    end: (data: Buffer) => {
      answer.text = data.toString('utf8')
    },
  } as unknown as ServerResponse
  const url = new URL(`http://companion.test${path}`)
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  await routeTable(libraryRoutes)
    .match('POST', url.pathname)!
    .route.handle({ request: request as never, response, url, params: [] })
  return { status: answer.status, body: JSON.parse(answer.text) }
}

async function readAfresh(): Promise<ResultItem[]> {
  await seedResults(library())
  return currentResults().results
}

async function start(changes: Record<string, ReleaseChange[]> = {}): Promise<void> {
  writeFileSync(USER_RULES_FILE, JSON.stringify({ mappings: {}, season_mappings: {}, exclusions: [] }))
  writeFileSync(RELEASE_CHANGES_FILE, JSON.stringify(changes))
  await seedResults(library())
}

const identity = (key: string, season: number | null) => JSON.stringify([key, season ?? 0])

test('ignoring a part through the route reads only its season again, and every other title keeps its object', async () => {
  await start()
  const before = currentResults().results
  const revision = resultsRevision()
  const answer = await post('/api/exclusions', {
    library_key: 'Sonarr:item10',
    season: 1,
    part: 'Cour 2',
    excluded: true,
  })
  assert.equal(answer.status, 200)
  const after = currentResults().results
  assert.notEqual(resultsRevision(), revision, 'The revision moves with the rule')
  assert.notEqual(after[0], before[0], 'The ignored part’s season is read again')
  assert.equal(seasonPart(after[0], 'Cour 2')?.ignored, true)
  assert.equal(seasonPart(after[0], 'Cour 1')?.ignored, false)
  for (const index of [1, 2, 3]) assert.equal(after[index], before[index], `Result ${index} keeps its object`)
  assert.deepEqual(after, await readAfresh(), 'Readers receive what a full read gives')
})

test('ignoring and restoring a whole season through the route matches a full read each time', async () => {
  await start()
  await post('/api/exclusions', { library_key: 'Sonarr:item11', season: 1, excluded: true })
  const ignored = currentResults().results
  assert.equal(ignored[2].excluded, true)
  assert.deepEqual(ignored, await readAfresh())

  const before = currentResults().results
  await post('/api/exclusions', { library_key: 'Sonarr:item11', season: 1, excluded: false })
  const restored = currentResults().results
  assert.equal(restored[2].excluded, false)
  for (const index of [0, 1, 3]) assert.equal(restored[index], before[index], `Result ${index} keeps its object`)
  assert.deepEqual(restored, await readAfresh())
})

test('ignoring and restoring through the route answers with the results revisions before and after the rule', async () => {
  await start()
  for (const [season, part, excluded] of [
    [1, 'Cour 2', true],
    [1, 'Cour 2', false],
    [null, '', true],
    [null, '', false],
  ] as const) {
    const revision = resultsRevision()
    const library_key = season === null ? 'Radarr:item12' : 'Sonarr:item10'
    assert.deepEqual((await post('/api/exclusions', { library_key, season, part, excluded })).body, {
      ok: true,
      excluded,
      previous_results_revision: revision,
      results_revision: resultsRevision(),
    })
    assert.notEqual(resultsRevision(), revision, 'The revision moves with the rule')
  }
})

test('the library ignores and restores a season or part as the server does, keeping every other title as it was', async () => {
  await start()
  for (const [libraryKey, season, part, ignored, touched] of [
    ['Sonarr:item10', 1, 'Cour 2', true, 0],
    ['Sonarr:item10', 1, '', true, 0],
    ['Sonarr:item10', 1, 'Cour 2', false, 0],
    ['Sonarr:item10', 1, '', false, 0],
    ['Radarr:item12', null, '', true, 3],
    ['Radarr:item12', null, '', false, 3],
  ] as const) {
    const shown = libraryResults(currentResults().results)
    const patched = withIgnoreRule(shown, { libraryKey, season, part, ignored })
    await post('/api/exclusions', { library_key: libraryKey, season, part, excluded: ignored })
    const label = `${ignored ? 'Ignoring' : 'Restoring'} ${libraryKey} ${part || 'season'}`
    assert.deepEqual(patched, libraryResults(currentResults().results), `${label} shows what the server reads`)
    for (const [index, result] of shown.entries())
      if (index !== touched) assert.equal(patched[index], result, `${label} keeps result ${index}`)
    assert.equal(
      withIgnoreRule(patched, { libraryKey, season, part, ignored }),
      patched,
      `${label} again changes nothing`,
    )
  }
})

test('reviewing and restoring a change through the routes reads only its season again', async () => {
  const reviewed = change('reviewed')
  await start({
    [identity('Sonarr:item10', 2)]: [reviewed, change('newer', '2026-11-05T12:00:00.000Z')],
    [identity('Radarr:item12', null)]: [change('film')],
  })
  const before = currentResults().results
  assert.equal(before[1].unseen_changes?.length, 2)
  let revision = resultsRevision()

  assert.deepEqual((await post('/api/release-changes/review', { ids: ['reviewed'] })).body, {
    ok: true,
    reviewed: 1,
    previous_results_revision: revision,
    results_revision: resultsRevision(),
  })
  const afterReview = currentResults().results
  assert.notEqual(resultsRevision(), revision, 'The revision moves with the review')
  assert.deepEqual(
    afterReview[1].unseen_changes?.map(entry => entry.id),
    ['newer'],
  )
  for (const index of [0, 2, 3]) assert.equal(afterReview[index], before[index], `Result ${index} keeps its object`)
  assert.deepEqual(afterReview, await readAfresh(), 'Readers receive what a full read gives')

  const beforeRestore = currentResults().results
  revision = resultsRevision()
  const key = releaseResultIdentity(beforeRestore[1])
  assert.deepEqual((await post('/api/release-changes/restore', { changes: [{ key, change: reviewed }] })).body, {
    ok: true,
    restored: 1,
    previous_results_revision: revision,
    results_revision: resultsRevision(),
  })
  const afterRestore = currentResults().results
  assert.notEqual(resultsRevision(), revision, 'The revision moves with the undo')
  assert.deepEqual(
    afterRestore[1].unseen_changes?.map(entry => entry.id),
    ['reviewed', 'newer'],
  )
  for (const index of [0, 2, 3])
    assert.equal(afterRestore[index], beforeRestore[index], `Result ${index} keeps its object`)
  assert.deepEqual(afterRestore, await readAfresh(), 'Readers receive what a full read gives')
})

test('a rule or change written outside the app is read on the next read', async () => {
  await start()
  assert.equal(currentResults().results[3].excluded, false)
  writeFileSync(
    USER_RULES_FILE,
    JSON.stringify({ mappings: {}, season_mappings: {}, exclusions: ['Radarr:item12:0:*'] }, null, 2),
  )
  assert.equal(currentResults().results[3].excluded, true)
  writeFileSync(RELEASE_CHANGES_FILE, JSON.stringify({ [identity('Sonarr:item11', 1)]: [change('outside')] }))
  assert.deepEqual(
    currentResults().results[2].unseen_changes?.map(entry => entry.id),
    ['outside'],
  )
  assert.deepEqual(currentResults().results, await readAfresh())
})

test('the rules are not read again while their file is unchanged, even when the release changes move', async () => {
  await start()
  writeFileSync(
    USER_RULES_FILE,
    JSON.stringify({ mappings: {}, season_mappings: {}, exclusions: ['Sonarr:item11:1:*'] }),
  )
  const before = currentResults().results
  const rules = loadUserRules()
  assert.equal(before[2].excluded, true)

  writeFileSync(RELEASE_CHANGES_FILE, JSON.stringify({ [identity('Sonarr:item10', 2)]: [change('moved')] }))
  const results = currentResults().results
  assert.deepEqual(
    results[1].unseen_changes?.map(entry => entry.id),
    ['moved'],
  )
  assert.equal(loadUserRules(), rules, 'The rules parsed before are kept')
  assert.equal(results[2], before[2], 'A title the move does not touch keeps its view')
})

const target = (part: string, hash: string, group = 'Group A'): Release => ({
  ...release(part, hash),
  releaseGroup: group,
  target: true,
})

const targetedLibrary = (): ResultItem[] => [
  seasonResult({
    key: 'Sonarr:20:1',
    library_key: 'Sonarr:item20',
    arr: 'Sonarr',
    title: 'Split anime',
    season: 1,
    releases: [target('Cour 1', 'c'), release('Cour 1', 'd'), release('Cour 2', 'e')],
  }),
  seasonResult({
    key: 'Sonarr@second:20:1',
    library_key: 'Sonarr@second:item20',
    arr: 'Sonarr',
    instance: 'second',
    title: 'Split anime',
    season: 1,
    releases: [target('Cour 1', 'c'), release('Cour 1', 'd'), release('Cour 2', 'e')],
  }),
  seasonResult({
    key: 'Radarr:21',
    library_key: 'Radarr:item21',
    arr: 'Radarr',
    title: 'A film',
    season: null,
    releases: [target('', 'f')],
  }),
]

async function startTargeted(rules: object = { mappings: {}, season_mappings: {}, exclusions: [] }): Promise<void> {
  writeFileSync(USER_RULES_FILE, JSON.stringify(rules))
  writeFileSync(RELEASE_CHANGES_FILE, JSON.stringify({}))
  await seedResults(targetedLibrary())
}

const cour1Target = { part: 'Cour 1', group: 'Group A', tracker: 'Nyaa', info_hashes: ['c'.repeat(40)], listed: true }

test('a part ignored until SeaDex changes stores the targets it has now, and the results say which kind covers it', async () => {
  await startTargeted()
  const answer = await post('/api/exclusions', {
    library_key: 'Sonarr:item20',
    season: 1,
    part: 'Cour 1',
    excluded: true,
    kind: 'until_targets_change',
  })
  assert.equal(answer.status, 200)
  assert.deepEqual(ignoreRuleOf(loadUserRules(), 'Sonarr:item20', 1, 'Cour 1'), {
    kind: 'until_targets_change',
    targets: [cour1Target],
  })
  const [season, other] = currentResults().results
  assert.equal(seasonPart(season, 'Cour 1')?.ignored, true)
  assert.equal(seasonPart(season, 'Cour 1')?.ignoreKind, 'until_targets_change')
  assert.equal(seasonPart(season, 'Cour 2')?.ignoreKind, undefined)
  assert.equal(seasonPart(other, 'Cour 1')?.ignored, false, 'The same title in another instance is left alone')
})

const ignore = (library_key: string, season: number | null, part: string, kind?: string, excluded = true) =>
  post('/api/exclusions', { library_key, season, part, excluded, ...(kind ? { kind } : {}) }).catch(
    (error: unknown) => {
      const status = (error as { status?: number }).status
      if (!status) throw error
      return { status, body: null }
    },
  )

test('switching an ignore between the kinds stores the targets afresh, and restoring it leaves no rule', async () => {
  await startTargeted()
  await ignore('Sonarr:item20', 1, '', 'until_targets_change')
  assert.deepEqual(
    ignoreRuleOf(loadUserRules(), 'Sonarr:item20', 1, ''),
    { kind: 'until_targets_change', targets: [cour1Target] },
    'A rule on the whole season stores the targets of every part',
  )
  assert.equal(currentResults().results[0].ignore_kind, 'until_targets_change')

  await ignore('Sonarr:item20', 1, '', 'always')
  assert.deepEqual(ignoreRuleOf(loadUserRules(), 'Sonarr:item20', 1, ''), { kind: 'always' })
  assert.equal(currentResults().results[0].excluded, true)
  assert.equal(currentResults().results[0].ignore_kind, 'always')

  const [season, ...rest] = targetedLibrary()
  season.releases = [target('Cour 1', '1'), release('Cour 1', 'd'), target('Cour 2', '2', 'Group B')]
  await seedResults([season, ...rest])
  await ignore('Sonarr:item20', 1, '', 'until_targets_change')
  assert.deepEqual(ignoreRuleOf(loadUserRules(), 'Sonarr:item20', 1, ''), {
    kind: 'until_targets_change',
    targets: [
      { ...cour1Target, info_hashes: ['1'.repeat(40)] },
      { part: 'Cour 2', group: 'Group B', tracker: 'Nyaa', info_hashes: ['2'.repeat(40)], listed: true },
    ],
  })

  await ignore('Sonarr:item20', 1, '', undefined, false)
  assert.equal(ignoreRuleOf(loadUserRules(), 'Sonarr:item20', 1, ''), null)
  assert.equal(loadUserRules().ignore_targets, undefined, 'No stored targets are left behind')
  assert.equal(currentResults().results[0].excluded, false)
  assert.equal(currentResults().results[0].ignore_kind, undefined)
})

test('a part with no target can only be ignored always', async () => {
  await startTargeted()
  const refused = await ignore('Sonarr:item20', 1, 'Cour 2', 'until_targets_change')
  assert.equal(refused.status, 400)
  assert.equal(ignoreRuleOf(loadUserRules(), 'Sonarr:item20', 1, 'Cour 2'), null, 'Nothing is ignored')

  assert.equal((await ignore('Sonarr:item20', 1, 'Cour 2', 'always')).status, 200)
  assert.equal(seasonPart(currentResults().results[0], 'Cour 2')?.ignoreKind, 'always')
  assert.equal((await ignore('Sonarr:item20', 1, 'Cour 2', 'until_targets_change')).status, 400)
  assert.deepEqual(
    ignoreRuleOf(loadUserRules(), 'Sonarr:item20', 1, 'Cour 2'),
    { kind: 'always' },
    'A refused switch leaves the ignore as it was',
  )
  assert.equal((await ignore('Sonarr:item20', 1, 'Cour 2', 'sometimes')).status, 400, 'An unknown kind is refused')
})

test('ignores stored before they had a kind last always', async () => {
  await startTargeted({
    mappings: {},
    season_mappings: {},
    exclusions: ['Sonarr:item20:1:Cour 1', 'Radarr:item21:0:*'],
  })
  assert.deepEqual(ignoreRuleOf(loadUserRules(), 'Sonarr:item20', 1, 'Cour 1'), { kind: 'always' })
  const [season, , film] = currentResults().results
  assert.equal(seasonPart(season, 'Cour 1')?.ignoreKind, 'always')
  assert.equal(film.excluded, true)
  assert.equal(film.ignore_kind, 'always')
})

test("a season that is an ignored cour alone reads ignored, and restoring it removes the cour's rule", async () => {
  const seasonOf = (label: string, anilistId: number) =>
    seasonResult({
      key: 'Sonarr:20:1',
      library_key: 'Sonarr:item20',
      arr: 'Sonarr',
      title: 'Split anime',
      season: 1,
      releases: [target(label, 'c')],
      parts: [{ key: label, anilistId }],
    })
  const shown = () => {
    const [season] = currentResults().results
    return [season.excluded, seasonParts(season)[0].ignored, season.ignore_kind]
  }
  await startTargeted()
  await seedResults([seasonOf('Cour 1', 500)])
  await ignore('Sonarr:item20', 1, 'Cour 1', 'always')

  await seedResults([seasonOf('', 501)])
  assert.deepEqual(shown(), [false, false, undefined], 'Another match was never ignored')
  await seedResults([seasonOf('', 500)])
  assert.deepEqual(shown(), [true, true, 'always'])

  await ignore('Sonarr:item20', 1, '', 'until_targets_change')
  assert.deepEqual(shown(), [true, true, 'until_targets_change'])
  assert.deepEqual(loadUserRules().exclusions, ['Sonarr:item20:1:Cour 1'], 'The rule stays that of the cour')

  await ignore('Sonarr:item20', 1, '', undefined, false)
  assert.deepEqual(shown(), [false, false, undefined])
  await seedResults([seasonOf('Cour 1', 500)])
  assert.equal(seasonParts(currentResults().results[0])[0].ignored, false, 'No rule is left')

  // The page asked under the name the part had before the last scan.
  await seedResults([seasonOf('', 500)])
  for (const ignored of [true, false]) {
    const rule = { libraryKey: 'Sonarr:item20', season: 1, part: 'Cour 1', ignored, kind: 'always' as const }
    const patched = withIgnoreRule(libraryResults(currentResults().results), rule)
    await ignore('Sonarr:item20', 1, 'Cour 1', 'always', ignored)
    assert.deepEqual(shown(), ignored ? [true, true, 'always'] : [false, false, undefined])
    assert.deepEqual(patched, libraryResults(currentResults().results))
  }
})

test('a movie can be ignored either way', async () => {
  await startTargeted()
  await ignore('Radarr:item21', null, '', 'until_targets_change')
  assert.deepEqual(ignoreRuleOf(loadUserRules(), 'Radarr:item21', null, ''), {
    kind: 'until_targets_change',
    targets: [{ part: '', group: 'Group A', tracker: 'Nyaa', info_hashes: ['f'.repeat(40)], listed: true }],
  })
  assert.equal(currentResults().results[2].ignore_kind, 'until_targets_change')
  assert.equal(seasonPart(currentResults().results[2], '')?.ignoreKind, 'until_targets_change')
  await ignore('Radarr:item21', null, '')
  assert.deepEqual(
    ignoreRuleOf(loadUserRules(), 'Radarr:item21', null, ''),
    { kind: 'always' },
    'The kind defaults to always',
  )
  assert.equal(currentResults().results[2].ignore_kind, 'always')
})

test('the library sets and switches each kind of ignore as the server does', async () => {
  await startTargeted()
  for (const [libraryKey, season, part, ignored, kind] of [
    ['Sonarr:item20', 1, 'Cour 1', true, 'until_targets_change'],
    ['Sonarr:item20', 1, 'Cour 1', true, 'always'],
    ['Sonarr:item20', 1, '', true, 'until_targets_change'],
    ['Sonarr:item20', 1, '', true, 'always'],
    ['Sonarr:item20', 1, '', false, undefined],
    ['Sonarr:item20', 1, 'Cour 1', false, undefined],
    ['Radarr:item21', null, '', true, 'until_targets_change'],
    ['Radarr:item21', null, '', false, undefined],
  ] as const) {
    const shown = libraryResults(currentResults().results)
    const patched = withIgnoreRule(shown, { libraryKey, season, part, ignored, kind })
    await ignore(libraryKey, season, part, kind, ignored)
    const label = `${ignored ? `Ignoring (${kind})` : 'Restoring'} ${libraryKey} ${part || 'season'}`
    assert.deepEqual(patched, libraryResults(currentResults().results), `${label} shows what the server reads`)
    assert.equal(
      withIgnoreRule(patched, { libraryKey, season, part, ignored, kind }),
      patched,
      `${label} again changes nothing`,
    )
  }
})
