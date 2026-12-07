// How the current results follow the user's ignore rules and the unseen release changes: a rule or review changed
// through the library routes re-reads only the season it touches, every other title keeps the object readers
// already hold, and what readers receive is what a full read of the same files gives. The routes are called in
// process, as the browser calls them, so the objects readers receive can be compared before and after.
import assert from 'node:assert/strict'
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { currentResults, resultsRevision } from '../server/current-results.js'
import { libraryRoutes } from '../server/library-routes.js'
import { RELEASE_CHANGES_FILE, USER_RULES_FILE } from '../server/paths.js'
import { routeTable } from '../server/router.js'
import { withIgnoreRule } from '../frontend/src/ignore-rules.js'
import { releaseResultIdentity } from '../shared/release-changes.js'
import { seasonPart } from '../shared/season-parts.js'
import type { ReleaseChange, Release, ResultItem } from '../shared/contracts.js'
import { seasonResult, seedResults } from './support/results.js'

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

/** A library of three titles: a split season and a whole one of the first, and one season each of two others. */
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

/** Calls a library route as the browser does, and returns its status and JSON answer. */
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

/** What a reader receives when every result is read afresh: the same results committed again, as new objects. */
function readAfresh(): ResultItem[] {
  seedResults(library())
  return currentResults().results
}

/** Starts each test from the library with no ignore rules and no unseen changes. */
function start(changes: Record<string, ReleaseChange[]> = {}): void {
  writeFileSync(USER_RULES_FILE, JSON.stringify({ mappings: {}, season_mappings: {}, exclusions: [] }))
  writeFileSync(RELEASE_CHANGES_FILE, JSON.stringify(changes))
  seedResults(library())
}

const identity = (key: string, season: number | null) => JSON.stringify([key, season ?? 0])

test('ignoring a part through the route reads only its season again, and every other title keeps its object', async () => {
  start()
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
  assert.deepEqual(after, readAfresh(), 'Readers receive what a full read gives')
})

test('ignoring and restoring a whole season through the route matches a full read each time', async () => {
  start()
  await post('/api/exclusions', { library_key: 'Sonarr:item11', season: 1, excluded: true })
  const ignored = currentResults().results
  assert.equal(ignored[2].excluded, true)
  assert.deepEqual(ignored, readAfresh())

  const before = currentResults().results
  await post('/api/exclusions', { library_key: 'Sonarr:item11', season: 1, excluded: false })
  const restored = currentResults().results
  assert.equal(restored[2].excluded, false)
  for (const index of [0, 1, 3]) assert.equal(restored[index], before[index], `Result ${index} keeps its object`)
  assert.deepEqual(restored, readAfresh())
})

test('ignoring and restoring through the route answers with the results revisions before and after the rule', async () => {
  start()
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
  start()
  for (const [libraryKey, season, part, ignored, touched] of [
    ['Sonarr:item10', 1, 'Cour 2', true, 0],
    ['Sonarr:item10', 1, '', true, 0],
    ['Sonarr:item10', 1, 'Cour 2', false, 0],
    ['Sonarr:item10', 1, '', false, 0],
    ['Radarr:item12', null, '', true, 3],
    ['Radarr:item12', null, '', false, 3],
  ] as const) {
    const shown = currentResults().results
    const patched = withIgnoreRule(shown, { libraryKey, season, part, ignored })
    await post('/api/exclusions', { library_key: libraryKey, season, part, excluded: ignored })
    const label = `${ignored ? 'Ignoring' : 'Restoring'} ${libraryKey} ${part || 'season'}`
    assert.deepEqual(patched, currentResults().results, `${label} shows what the server reads`)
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
  start({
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
  assert.deepEqual(afterReview, readAfresh(), 'Readers receive what a full read gives')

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
  assert.deepEqual(afterRestore, readAfresh(), 'Readers receive what a full read gives')
})

test('a rule or change written outside the app is read on the next read', () => {
  start()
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
  assert.deepEqual(currentResults().results, readAfresh())
})

test('the rules are not read again while their file is unchanged, even when the release changes move', () => {
  start()
  // Pins the rules file to a stamp it can be given back: same file, same size, same modification time.
  const pinned = new Date('2026-01-01T00:00:00.000Z')
  const pin = (rules: string) => {
    writeFileSync(USER_RULES_FILE, rules)
    utimesSync(USER_RULES_FILE, pinned, pinned)
  }
  const ignore = (key: string) => JSON.stringify({ mappings: {}, season_mappings: {}, exclusions: [key] })
  pin(ignore('Sonarr:item11:1:*'))
  const inode = statSync(USER_RULES_FILE).ino
  assert.equal(currentResults().results[2].excluded, true)

  // The same bytes' length under the same stamp: a read that parsed the file again would see item 12 ignored.
  pin(ignore('Radarr:item12:0:*'))
  assert.equal(statSync(USER_RULES_FILE).ino, inode)
  assert.equal(readFileSync(USER_RULES_FILE, 'utf8').length, ignore('Sonarr:item11:1:*').length)
  writeFileSync(RELEASE_CHANGES_FILE, JSON.stringify({ [identity('Sonarr:item10', 2)]: [change('moved')] }))
  const results = currentResults().results
  assert.deepEqual(
    results[1].unseen_changes?.map(entry => entry.id),
    ['moved'],
  )
  assert.equal(results[2].excluded, true, 'The rules read before still apply')
  assert.equal(results[3].excluded, false)
})
