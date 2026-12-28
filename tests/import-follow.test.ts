import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, beforeEach, test, type TestContext } from 'node:test'
import { DATA_DIR } from '../server/paths.js'
import {
  addDownloadRecord,
  findDownloadRecord,
  linkDownloadRecord,
  markDownloadRemoved,
  resetOwnedRuntime,
  setDownloadPhase,
  updateDownloadImport,
  widenDownloadRecord,
  type NewDownloadRecord,
} from '../server/download-store.js'
import {
  followImports,
  importsToFollow,
  queueProblem,
  readArrQueue,
  resetImportFollowRuntime,
  settleImports,
  type ArrQueueItem,
  type FollowDependencies,
  type ImportProblem,
} from '../server/import-follow.js'
import { downloadClients } from '../server/download-clients.js'
import { activeDownloads, collectDownloadProgress } from '../server/download-progress.js'
import { applyConfigUpdate, DEFAULT_CONFIG } from '../server/config.js'
import { qbEndpointId } from '../server/client-identity.js'
import { resetQbRuntime } from '../server/qbittorrent.js'
import { sendImportProblem } from '../server/notifications.js'
import { createImportFollowTimer } from '../server/scheduler.js'
import { filesSourceId } from '../server/source-files.js'
import { rejectSearchCandidate, resolveSource, searchSnapshot, verifySource } from '../server/usenet-search.js'
import { candidateEntryId } from '../server/usenet-search-terms.js'
import { testUsenetRuntime } from './support/usenet-runtime.js'
import { configuredArrInstances, type ArrInstance } from '../shared/arr-instances.js'
import type { Ownership } from '../shared/contracts.js'
import type { Config, JsonObject, PrivateSource, Release, ResultItem } from '../server/types.js'
import type { LiveJob } from '../server/download-client-types.js'
import type { DownloadPhase, DownloadProtocol } from '../shared/download-contracts.js'
import { seasonResult, type SeasonFields } from './support/results.js'
import { assessedSeason, assessTitle } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'
import { mergeComplementaryCandidates } from '../server/catalog.js'
import { seriesEpisodes } from '../server/library.js'
import { normalizeResults } from '../server/result-model.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { consumePlan } from '../server/download-plans.js'
import { acceptDownloadPlan } from '../server/download-submit.js'
import { countLedgerWrites, withFailingLedgerWrites } from './support/ledger.js'
import { memoryDownloadClients } from './support/download-clients.js'
import { named, newznabFeed, nzb, proxyUrl, stated } from './support/newznab.js'

const ledgerFile = join(DATA_DIR, 'owned_downloads.json')
const cleanLedger = () => {
  rmSync(ledgerFile, { force: true })
  rmSync(`${ledgerFile}.tmp`, { force: true })
  resetOwnedRuntime()
  resetImportFollowRuntime()
}
beforeEach(cleanLedger)
after(cleanLedger)

const hash = 'a'.repeat(40)
const MINUTE = 60_000
const config: Config = applyConfigUpdate(
  {
    ...DEFAULT_CONFIG,
    sonarr_url: 'http://sonarr',
    sonarr_key: 'key',
    qbittorrent_url: 'http://qbit',
    qbittorrent_user: 'user',
    qbittorrent_pass: 'pass',
    webhook: 'https://discord.test/hook',
  },
  { arr_instances: [{ id: 'uhd4k', kind: 'sonarr', name: 'Sonarr 4K', url: 'http://sonarr4k', key: 'key' }] },
)

function record(changes: Partial<NewDownloadRecord> = {}) {
  return addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint: qbEndpointId(config),
    state: 'accepted',
    source_hash: hash,
    category: 'sonarr-anime',
    card: { title: 'Show', season: 1, part: '', release_group: 'Best', tracker: 'Nyaa', size: 100 },
    labels: ['Show S01 [Best]'],
    rows: [{ key: 'Sonarr:42:1:Best', release: 0 }],
    library: [{ key: 'Sonarr:item10', season: 1, part: '', group: 'Best' }],
    ...changes,
  })
}
const tracking = (id: string) => findDownloadRecord(id)!.import!

function result(changes: SeasonFields = {}): ResultItem {
  return seasonResult({
    key: 'Sonarr:42:1:Best',
    group_id: 42,
    arr: 'Sonarr',
    title: 'Show',
    season: 1,
    status: 'upgrade',
    have: ['Old'],
    best_group: 'Best',
    library_key: 'Sonarr:item10',
    anilist_id: 42,
    releases: [
      {
        kind: 'best',
        releaseGroup: 'Best',
        tracker: 'Nyaa',
        quality: '',
        tags: [],
        size: 0,
        info_hashes: [hash],
        torrent_available: true,
      },
    ],
    parts: [{ key: '' }],
    ...changes,
  })
}

const holdingBest = (changes: Partial<ResultItem> = {}): ResultItem =>
  result({ status: 'best', have: ['Best'], releases: [{ ...result().releases[0], ownership: 'named' }], ...changes })

const scanOf = (startedAt: number, readTitle = (_key: string) => true) => ({ startedAt, readTitle })

function harness(startedAt: number) {
  const state = {
    now: startedAt,
    queue: [] as ArrQueueItem[],
    queueError: '',
    scanning: false,
    scansFail: false,
    scans: [] as string[],
    problems: [] as ImportProblem[],
    reads: 0,
  }
  const dependencies: FollowDependencies = {
    readProgress: async () => {
      state.reads += 1
      return { downloads: {} }
    },
    readQueue: async () => {
      if (state.queueError) throw new Error(state.queueError)
      return state.queue
    },
    requestScan: (instance: ArrInstance, itemId: number) => {
      state.scans.push(`${instance.id}:${itemId}`)
      if (!state.scansFail) queueMicrotask(() => settleImports([], state.now, { scan: scanOf(state.now) }))
    },
    notify: async (_config, problem) => {
      state.problems.push(problem)
      return true
    },
    scanRunning: () => state.scanning,
    now: () => state.now,
  }
  return { state, dependencies, tick: (config_ = config) => followImports(config_, dependencies) }
}

function servesQueue(t: TestContext, rows: JsonObject[]) {
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.pathname === '/api') return Response.json({ current: 'v3' })
    if (url.pathname !== '/api/v3/queue') return new Response('not found', { status: 404 })
    const page = Number(url.searchParams.get('page') || 1)
    const pageSize = Number(url.searchParams.get('pageSize') || 10)
    const records = rows.slice((page - 1) * pageSize, page * pageSize)
    return Response.json({ page, pageSize, totalRecords: rows.length, records })
  }
}

const FINISHED = { state: 'stalledUP', progress: 1 }

function followedTorrent(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const torrent = { hash, size: 1_000, ...FINISHED }
  const torrents = [torrent]
  const original = globalThis.fetch
  resetQbRuntime()
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'Set-Cookie': 'SID=test' } })
    if (url.pathname.endsWith('/torrents/info')) return Response.json(torrents)
    throw new Error(`unexpected request: ${url.pathname}`)
  }
  t.after(() => {
    globalThis.fetch = original
    resetQbRuntime()
  })
  const { state, dependencies } = harness(Date.now())
  const read = (current = config) => collectDownloadProgress(current, downloadClients(current))
  return {
    download: record(),
    torrents,
    state,
    read,
    reports: (now: typeof FINISHED) => Object.assign(torrent, now),
    async minutes(count: number) {
      for (let minute = 0; minute < count; minute++) {
        t.mock.timers.tick(MINUTE)
        state.now = Date.now()
        await followImports(config, { ...dependencies, readProgress: read })
      }
    },
  }
}

const addSecondSeason = (id: string) =>
  widenDownloadRecord(id, {
    rows: [{ key: 'Sonarr:42:2:Best', release: 0 }],
    library: [{ key: 'Sonarr:item10', season: 2, part: '', group: 'Best' }],
    labels: ['Show S02 [Best]'],
  })

test('only downloads with known library seasons are followed, starting when they finish', () => {
  const untracked = record({ library: undefined, source_hash: 'b'.repeat(40) })
  assert.equal(untracked.import, undefined)
  assert.equal(importsToFollow(config), false)
  const followed = record()
  assert.equal(followed.import?.state, 'waiting')
  assert.deepEqual(followed.library, [{ key: 'Sonarr:item10', season: 1, part: '', group: 'Best' }])
  setDownloadPhase(followed.id, 'downloading')
  assert.equal(tracking(followed.id).state, 'waiting')
  setDownloadPhase(followed.id, 'seeding')
  assert.equal(tracking(followed.id).state, 'pending')
  assert.ok(tracking(followed.id).completed_at)
  setDownloadPhase(followed.id, 'complete')
  assert.equal(tracking(followed.id).state, 'pending', 'A later phase does not restart the wait')
  resetOwnedRuntime()
  assert.equal(tracking(followed.id).state, 'pending', 'The state survives a restart')
  assert.equal(importsToFollow(config), true)
})

test('a download widened long after it was sent is followed from the widening', () => {
  const download = record()
  const longAgo = new Date(Date.now() - 40 * 24 * 60 * MINUTE).toISOString()
  const stored = JSON.parse(readFileSync(ledgerFile, 'utf8'))
  for (const entry of stored.records)
    Object.assign(entry, { added_at: longAgo, updated_at: longAgo, import: { state: 'waiting', since: longAgo } })
  writeFileSync(ledgerFile, JSON.stringify(stored), 'utf8')
  resetOwnedRuntime()
  assert.equal(importsToFollow(config), false, 'A download that did not finish in 30 days is no longer followed')
  widenDownloadRecord(download.id, {
    rows: [{ key: 'Sonarr:42:2:Best', release: 0 }],
    library: [{ key: 'Sonarr:item10', season: 2, part: '', group: 'Best' }],
    labels: ['Show S02 [Best]'],
  })
  assert.equal(findDownloadRecord(download.id)?.added_at, longAgo, 'The record keeps the date of its send')
  assert.deepEqual(findDownloadRecord(download.id)?.labels, ['Show S01 [Best]', 'Show S02 [Best]'])
  assert.equal(importsToFollow(config), true, 'The wait starts again with the files added to it')
})

test('added files are followed from when they finish, though the first read after the send still says finished', async t => {
  const { download, state, reports, minutes } = followedTorrent(t)
  await minutes(1)
  assert.equal(settleImports([holdingBest()]), 1)
  addSecondSeason(download.id)
  await minutes(1)
  assert.equal(tracking(download.id).state, 'pending', 'qBittorrent still gives its state from before the send')
  reports({ state: 'downloading', progress: 0.5 })
  await minutes(60)
  assert.equal(tracking(download.id).state, 'waiting')
  assert.deepEqual([state.scans, state.problems], [[], []])

  reports(FINISHED)
  await minutes(2)
  assert.deepEqual(state.scans, [], 'Sonarr gets its time to notice the files that just finished')
  await minutes(1)
  assert.deepEqual(state.scans, ['sonarr:10'])
  await minutes(18)
  assert.deepEqual([tracking(download.id).state, state.scans.length], ['pending', 1])
  await minutes(5)
  assert.deepEqual([tracking(download.id).state, state.scans.length], ['not_imported', 2])
  assert.deepEqual(
    state.problems.map(problem => problem.state),
    ['not_imported'],
  )
})

for (const [phase, reported] of [
  ['queued', 'queuedDL'],
  ['paused', 'stoppedDL'],
])
  test(`added files that are ${phase} when the out-of-date state is replaced are not given up on`, async t => {
    const { download, state, reports, minutes } = followedTorrent(t)
    await minutes(1)
    assert.equal(settleImports([holdingBest()]), 1)
    addSecondSeason(download.id)
    await minutes(1)
    reports({ state: reported, progress: 0.5 })
    await minutes(60)
    assert.equal(tracking(download.id).state, 'waiting')
    assert.deepEqual([state.scans, state.problems], [[], []])
  })

test('an import confirmed once the added files finish is settled', async t => {
  const { download, reports, minutes } = followedTorrent(t)
  await minutes(1)
  addSecondSeason(download.id)
  await minutes(1)
  reports({ state: 'downloading', progress: 0.5 })
  await minutes(1)
  const both = [holdingBest(), holdingBest({ key: 'Sonarr:42:2:Best', season: 2 })]
  assert.equal(settleImports(both), 0, 'Files still downloading are not an import yet')
  reports(FINISHED)
  await minutes(1)
  assert.equal(settleImports(both), 1)
  assert.equal(tracking(download.id).state, 'imported')
})

test('a reported download that downloads again is followed and reported afresh', async t => {
  const { download, state, reports, read, minutes } = followedTorrent(t)
  await minutes(30)
  assert.deepEqual([tracking(download.id).state, state.scans.length, state.problems.length], ['not_imported', 2, 1])
  reports({ state: 'downloading', progress: 0.9 })
  await read()
  assert.deepEqual(tracking(download.id), { state: 'waiting', since: new Date().toISOString() })
  reports(FINISHED)
  await minutes(30)
  assert.deepEqual([tracking(download.id).state, state.scans.length, state.problems.length], ['not_imported', 4, 2])
})

test('a confirmed import with nothing added since stays confirmed when its torrent downloads again', async t => {
  const { download, state, reports, read, minutes } = followedTorrent(t)
  await minutes(1)
  assert.equal(settleImports([holdingBest()]), 1)
  reports({ state: 'downloading', progress: 0.9 })
  await read()
  assert.equal(tracking(download.id).state, 'imported')
  reports(FINISHED)
  await read()
  await minutes(30)
  assert.equal(tracking(download.id).state, 'imported')
  assert.deepEqual(state.scans, [])
})

test('a finished torrent that keeps seeding keeps its import clock while qBittorrent restarts or rechecks it', async t => {
  const { download, state, reports, minutes } = followedTorrent(t)
  await minutes(4)
  const followed = tracking(download.id)
  assert.deepEqual([followed.state, state.scans.length], ['pending', 1])
  for (const reported of [
    { state: 'uploading', progress: 1 },
    { state: 'checkingResumeData', progress: 0 },
    { state: 'checkingUP', progress: 0.3 },
    { state: 'moving', progress: 1 },
    { state: 'stoppedUP', progress: 1 },
  ]) {
    reports(reported)
    await minutes(1)
    assert.deepEqual(tracking(download.id), followed, reported.state)
  }
})

test('an import is confirmed by the library holding the release, not by anything Sonarr says', () => {
  const download = record()
  setDownloadPhase(download.id, 'complete')
  assert.equal(settleImports([result()]), 0, 'The season still holds the old release')
  assert.equal(
    settleImports([result({ library_key: 'Sonarr:item99' })]),
    0,
    'A season that is not in the results proves nothing',
  )
  assert.equal(settleImports([holdingBest()]), 1)
  assert.equal(tracking(download.id).state, 'imported')
  assert.equal(settleImports([holdingBest()]), 0, 'A confirmed import is not counted again')
})

test("a season whose match needs review since the download confirms the import by its groups' files", () => {
  const download = record()
  setDownloadPhase(download.id, 'complete')
  const unmatched = (have: string[]) =>
    result({ status: 'missing', match_status: 'unmatched', anilist_id: null, have, releases: [], parts: [] })
  assert.equal(settleImports([unmatched(['Old'])]), 0, "Another group's files are not the download")
  assert.equal(settleImports([unmatched(['Best'])]), 1)
  assert.equal(tracking(download.id).state, 'imported')
})

for (const [sent, listed] of [
  ['', ['Cour 1']],
  ['', ['Cour 1', 'Cour 2']],
  ['Cour 1', ['']],
] as const) {
  const names = [sent || 'the unnamed part', listed.map(label => label || 'the unnamed part').join(' and ')]
  test(`a download sent for ${names[0]} is confirmed by a season that now has ${names[1]}`, () => {
    const download = record({
      library: [{ key: 'Sonarr:item10', season: 1, part: sent, group: 'Best', episodes: [1, 2], local_size: 0 }],
    })
    setDownloadPhase(download.id, 'complete')
    const season = (have: string, held: number[], size: number) =>
      result({
        have: [have],
        precise_part_ownership: true,
        releases: listed.map((label, index) => ({
          ...result().releases[0],
          part: label || undefined,
          ...(held.length ? { ownership: 'partial' as const } : {}),
          episode_selection: {
            covered: [index + 1, index + 3],
            held: held.filter(episode => listed.length === 1 || episode === index + 1),
            target: [index + 1, index + 3],
            wanted: [index + 3],
          },
        })),
        parts: listed.map(key => ({ key, holders: [], localSize: size })),
      })
    assert.equal(settleImports([season('Old', [], 0)]), 0)
    assert.equal(settleImports([season('Best', [1, 2], 900)]), 1)
    assert.equal(tracking(download.id).state, 'imported')
  })
}

test('a file-size mismatch after import keeps the download unconfirmed', () => {
  const download = record()
  setDownloadPhase(download.id, 'complete')
  assert.equal(
    settleImports([result({ have: ['Best'], releases: [{ ...result().releases[0], ownership: 'mismatched' }] })]),
    0,
  )
  assert.equal(tracking(download.id).state, 'pending')
  assert.equal(
    settleImports([
      result({
        have: ['Best'],
        best_group: 'Newer',
        releases: [{ ...result().releases[0], releaseGroup: 'Newer' }],
      }),
    ]),
    1,
  )
})

const HELD_SIZE = 8_000
const twoOfOneGroup = (best: Partial<Release>, alt: Partial<Release>, localSize = HELD_SIZE): ResultItem =>
  result({
    have: ['Best'],
    held_episodes: { Best: [1, 2] },
    releases: [
      { ...result().releases[0], ...best },
      { ...result().releases[0], kind: 'alt', info_hashes: ['e'.repeat(40)], ...alt },
    ],
    parts: [{ key: '', localSize }],
  })
const selecting = (held: number[]) => ({
  episode_selection: { covered: [1, 2], held, target: [1, 2], wanted: [1, 2].filter(n => !held.includes(n)) },
})

for (const episodes of [undefined, [1, 2]])
  test(`a download${episodes ? ' of chosen episodes' : ''} is not confirmed by another release of its group that the library held`, async t => {
    const { state, minutes } = follower(t)
    const download = record({
      library: [{ key: 'Sonarr:item10', season: 1, part: '', group: 'Best', episodes, local_size: HELD_SIZE }],
    })
    const alternativeHeld = twoOfOneGroup(
      { ownership: 'sibling', ...selecting([]) },
      { ownership: 'verified', ...selecting([1, 2]) },
    )
    setDownloadPhase(download.id, 'complete')
    state.queue = [{ downloadId: hash, state: 'importBlocked', status: 'warning', messages: ['Not an upgrade'] }]
    await minutes(3)
    assert.equal(settleImports([alternativeHeld]), 0)
    await minutes(10)
    assert.deepEqual([tracking(download.id).state, state.problems.length], ['blocked', 1])

    const sentImported = twoOfOneGroup(
      { ownership: 'verified', ...selecting([1, 2]) },
      { ownership: 'sibling', ...selecting([]) },
      36_000,
    )
    assert.equal(settleImports([sentImported]), 1)
  })

test('once SeaDex no longer lists the release sent, its group confirms the import, but not by files held before', () => {
  const { id } = record({
    source_hash: 'f'.repeat(40),
    library: [{ key: 'Sonarr:item10', season: 1, part: '', group: 'Best', local_size: HELD_SIZE }],
  })
  setDownloadPhase(id, 'complete')
  const owned = (localSize: number) => twoOfOneGroup({}, { ownership: 'verified' }, localSize)
  assert.equal(settleImports([owned(HELD_SIZE)]), 0)
  assert.equal(settleImports([owned(36_000)]), 1)
})

test('a private release is found by its file list, also when it was sent as a torrent from Prowlarr', () => {
  const files = `files:${'1'.repeat(40)}`
  const target = { key: 'Sonarr:item10', season: 1, part: '', group: 'Best' }
  const sent = [
    record({ source_hash: 'f'.repeat(40), source_alias: files, library: [target] }),
    record({ protocol: 'usenet', client: 'sabnzbd', native_id: 'nzo-1', source_hash: files, library: [target] }),
  ]
  for (const { id } of sent) setDownloadPhase(id, 'complete')
  const season = (ownership: Ownership) =>
    twoOfOneGroup(
      { ownership, info_hashes: [], torrent_available: false, private_sources: [{ id: files, files: [] }] },
      { ownership: 'verified' },
    )
  assert.equal(settleImports([season('sibling')]), 0)
  assert.equal(settleImports([season('verified')]), 2)
})

test('the queue of Sonarr explains a stuck import in its own words', async () => {
  assert.equal(queueProblem({ downloadId: hash, state: 'downloading', status: 'ok', messages: [] }, 'Sonarr'), null)
  assert.equal(
    queueProblem({ downloadId: hash, state: 'importPending', status: 'ok', messages: ['Waiting'] }, 'Sonarr'),
    null,
  )
  assert.equal(
    queueProblem({ downloadId: hash, state: 'importBlocked', status: 'warning', messages: [] }, 'Sonarr'),
    'Sonarr reports a problem importing this download.',
  )
  assert.equal(
    queueProblem(
      {
        downloadId: hash,
        state: 'importPending',
        status: 'warning',
        messages: ['Not an upgrade for existing episode file(s)'],
      },
      'Sonarr',
    ),
    'Not an upgrade for existing episode file(s)',
  )

  const start = Date.now()
  const { state, tick } = harness(start)
  const download = record()
  setDownloadPhase(download.id, 'complete')
  state.queue = [
    {
      downloadId: hash.toUpperCase(),
      state: 'importPending',
      status: 'warning',
      messages: ['Not an upgrade for existing episode file(s)'],
    },
  ]
  await tick()
  assert.equal(state.reads, 1, 'The download clients are read first, so a just-finished download is noticed')
  assert.deepEqual(
    [tracking(download.id).state, tracking(download.id).message],
    ['blocked', 'Not an upgrade for existing episode file(s)'],
  )
  assert.deepEqual(state.problems, [], 'A warning that may pass is not reported at once')
  assert.deepEqual(state.scans, ['sonarr:10'], 'The library shows whether the requested files arrived all the same')
  state.now += 6 * MINUTE
  await tick()
  assert.deepEqual(state.problems, [
    {
      title: 'Show',
      season: 1,
      releaseGroup: 'Best',
      app: 'Sonarr',
      state: 'blocked',
      message: 'Not an upgrade for existing episode file(s)',
    },
  ])
  state.queue = [{ ...state.queue[0], messages: ['No files found are eligible for import'] }]
  await tick()
  assert.equal(state.problems.length, 1, 'One notification per download')
  assert.equal(tracking(download.id).message, 'No files found are eligible for import')
  state.queue = [{ downloadId: hash, state: 'importing', status: 'ok', messages: [] }]
  await tick()
  assert.deepEqual([tracking(download.id).state, tracking(download.id).message], ['pending', undefined])
  assert.equal(state.scans.length, 2, 'One rescan for each reason the queue gives')
  state.queue = []
  await tick()
  assert.equal(state.scans.length, 3, 'The library is checked again as soon as the download leaves the queue')
})

test('a finished download is found in a Sonarr queue of more than 1000 rows', async t => {
  // Sonarr lists one row per episode.
  const rows: JsonObject[] = Array.from({ length: 42 * 24 }, (_, index) => ({
    downloadId: String(Math.floor(index / 24)).padStart(40, '0'),
    trackedDownloadState: 'importBlocked',
    trackedDownloadStatus: 'warning',
  }))
  rows.push({
    downloadId: hash.toUpperCase(),
    trackedDownloadState: 'importBlocked',
    trackedDownloadStatus: 'warning',
    statusMessages: [{ title: 'Show S01', messages: ['Not an upgrade for existing episode file(s)'] }],
  })
  servesQueue(t, rows)
  const { state, dependencies } = harness(Date.now())
  const download = record()
  setDownloadPhase(download.id, 'complete')
  for (const minutes of [3, 20, 5]) {
    state.now += minutes * MINUTE
    await followImports(config, { ...dependencies, readQueue: readArrQueue })
  }
  assert.deepEqual(
    [tracking(download.id).state, tracking(download.id).message],
    ['blocked', 'Not an upgrade for existing episode file(s)'],
    'Sonarr still has the download in its queue and says why it does not import it',
  )
})

test('a queue Sonarr does not return in full is an error, not a queue without the missing downloads', async t => {
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  globalThis.fetch = async (input: RequestInfo | URL) =>
    new URL(String(input)).pathname === '/api'
      ? Response.json({ current: 'v3' })
      : Response.json({ totalRecords: 3, records: [{ downloadId: hash }] })
  await assert.rejects(readArrQueue(configuredArrInstances(config)[0]), /3 entries, but only 1/)
})

test('a finished download whose folder Sonarr cannot reach shows the reason Sonarr gives', async t => {
  const reason = '[C:\\Downloads\\Show S01] is not a valid local path. You may need a Remote Path Mapping.'
  servesQueue(t, [
    {
      downloadId: hash.toUpperCase(),
      status: 'completed',
      trackedDownloadState: 'downloading',
      trackedDownloadStatus: 'warning',
      statusMessages: [{ title: 'Show S01', messages: [reason] }],
    },
  ])
  const { state, dependencies } = harness(Date.now())
  const download = record()
  setDownloadPhase(download.id, 'complete')
  for (let minute = 0; minute < 30; minute++) {
    state.now += MINUTE
    await followImports(config, { ...dependencies, readQueue: readArrQueue })
  }
  assert.deepEqual([tracking(download.id).state, tracking(download.id).message], ['blocked', reason])
  assert.deepEqual(
    state.problems.map(problem => problem.message),
    [reason],
  )
  assert.equal(
    queueProblem({ downloadId: hash, state: 'downloading', status: 'warning', messages: ['Stalled'] }, 'Sonarr'),
    null,
    'A torrent that is still downloading is not an import problem',
  )
})

test('a reason Sonarr gives without details is shown in its own words', async t => {
  const reason = 'One or more episodes expected in this release were not imported or missing from the release'
  const row = {
    downloadId: hash.toUpperCase(),
    status: 'completed',
    trackedDownloadState: 'importBlocked',
    trackedDownloadStatus: 'warning',
  }
  servesQueue(t, [
    { ...row, statusMessages: [{ title: reason, messages: [] }] },
    { ...row, statusMessages: [{ title: 'Show - 01.mkv', messages: ['Not an upgrade'] }] },
  ])
  const { dependencies } = harness(Date.now())
  const download = record()
  setDownloadPhase(download.id, 'complete')
  await followImports(config, { ...dependencies, readQueue: readArrQueue })
  assert.deepEqual([tracking(download.id).state, tracking(download.id).message], ['blocked', reason])
  const [, detailed] = await readArrQueue(configuredArrInstances(config)[0])
  assert.deepEqual(detailed.messages, ['Not an upgrade'], 'A title above details is only the name of a file')
})

test('settling the imports of several downloads writes the ledger once', async () => {
  const downloads = [record(), record({ source_hash: 'b'.repeat(40) }), record({ source_hash: 'c'.repeat(40) })]
  for (const download of downloads) setDownloadPhase(download.id, 'complete')
  const { result: settled, writes } = await countLedgerWrites(() => settleImports([holdingBest()]))
  assert.equal(settled, 3)
  assert.equal(writes, 1)
  for (const download of downloads) assert.equal(tracking(download.id).state, 'imported')
  assert.equal((await countLedgerWrites(() => settleImports([holdingBest()]))).writes, 0)
})

test('each download is settled by the results of its own title and season', () => {
  const season = (key: string, number: number) => ({ key, season: number, part: '', group: 'Best' })
  const first = record({ library: [season('Sonarr:item10', 1)] })
  const second = record({ source_hash: 'b'.repeat(40), library: [season('Sonarr:item10', 2)] })
  const both = record({
    source_hash: 'c'.repeat(40),
    library: [season('Sonarr:item10', 1), season('Sonarr:item10', 2)],
  })
  const elsewhere = record({ source_hash: 'd'.repeat(40), library: [season('Sonarr:item11', 1)] })
  for (const download of [first, second, both, elsewhere]) setDownloadPhase(download.id, 'complete')
  const results = [
    result({ library_key: 'Sonarr:item11', season: 2, have: ['Best'] }),
    holdingBest(),
    result({ key: 'Sonarr:42:2:Best', season: 2 }),
    holdingBest({ key: 'Sonarr:42:2:Best', season: 2 }),
  ]
  assert.equal(settleImports(results), 1, 'The first result of a season is the one that counts')
  assert.deepEqual(
    [first, second, both, elsewhere].map(download => tracking(download.id).state),
    ['imported', 'pending', 'pending', 'pending'],
  )
})

test('a follow-up pass over several downloads writes the ledger once', async () => {
  const { state, tick } = harness(Date.now())
  const downloads = [record(), record({ source_hash: 'b'.repeat(40) })]
  for (const download of downloads) setDownloadPhase(download.id, 'complete')
  state.now += 3 * MINUTE
  state.scansFail = true
  const { writes } = await countLedgerWrites(() => tick())
  assert.equal(writes, 1, 'Both rescans are recorded together')
  for (const download of downloads) assert.equal(tracking(download.id).rescans, 1)
})

test('a follow-up pass whose ledger write fails requests no rescan, so the next pass requests each once', async () => {
  const { state, tick } = harness(Date.now())
  const downloads = [record(), record({ source_hash: 'b'.repeat(40) })]
  for (const download of downloads) setDownloadPhase(download.id, 'complete')
  state.now += 3 * MINUTE
  await assert.rejects(
    withFailingLedgerWrites(() => tick()),
    /ledger disk full/,
  )
  assert.deepEqual(state.scans, [], 'A rescan the ledger could not record is not requested')
  for (const download of downloads) assert.equal(tracking(download.id).rescans, undefined)
  await tick()
  assert.deepEqual(state.scans, ['sonarr:10', 'sonarr:10'], 'Each download asks for its rescan once')
  for (const download of downloads) assert.equal(tracking(download.id).rescans, 1)
})

test('a download that left the queue is checked against the library, then reported when nothing changed', async () => {
  const start = Date.now()
  const { state, tick } = harness(start)
  const download = record({
    library: [
      { key: 'Sonarr:item10', season: 1, part: '', group: 'Best' },
      { key: 'Sonarr:item10', season: 2, part: '', group: 'Best' },
    ],
  })
  setDownloadPhase(download.id, 'complete')
  await tick()
  assert.deepEqual(state.scans, [], 'Sonarr gets time to notice the finished download')
  state.now += 3 * MINUTE
  await tick()
  assert.deepEqual(
    state.scans,
    ['sonarr:10'],
    'One rescan of the title, however many of its seasons the download covers',
  )
  await tick()
  assert.equal(state.scans.length, 1, 'The rescan is not requested again a minute later')
  state.now += 20 * MINUTE
  await tick()
  assert.deepEqual(state.scans, ['sonarr:10', 'sonarr:10'], 'A last look before giving up')
  assert.equal(tracking(download.id).state, 'pending')
  state.now += 2 * MINUTE
  await tick()
  assert.equal(tracking(download.id).state, 'pending', 'The requested rescan gets time to finish')
  state.now += 2 * MINUTE
  state.scanning = true
  await tick()
  assert.equal(tracking(download.id).state, 'pending', 'No verdict while a scan is still running')
  state.scanning = false
  await tick()
  assert.equal(tracking(download.id).state, 'not_imported')
  assert.match(tracking(download.id).message || '', /Sonarr is not handling this download.*"sonarr-anime" category/)
  assert.deepEqual(
    state.problems.map(problem => [problem.state, problem.app]),
    [['not_imported', 'Sonarr']],
  )
  assert.equal(settleImports([holdingBest(), holdingBest({ key: 'Sonarr:43:2:Best', season: 2 })], state.now), 1)
  assert.equal(tracking(download.id).state, 'imported')
  assert.equal(importsToFollow(config, state.now), false)
})

const OTHER = 'b'.repeat(40)
const twoTorrents = (
  episodes: [number[], number[]] = [
    [1, 2],
    [1, 2],
  ],
) =>
  [hash, OTHER].map(
    (source_hash, index) =>
      record({
        source_hash,
        library: [{ key: 'Sonarr:item10', season: 1, part: '', group: 'Best', episodes: episodes[index] }],
      }).id,
  )
const holdingEpisodes = (held: number[]): ResultItem[] => [
  result({
    precise_part_ownership: true,
    releases: [
      {
        ...result().releases[0],
        ownership: 'partial',
        episode_selection: { covered: [1, 2], held, target: [1, 2], wanted: [] },
      },
    ],
  }),
]

const DAY = 24 * 60 * MINUTE

function follower(t: TestContext, readProgress?: FollowDependencies['readProgress']) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { state, dependencies } = harness(Date.now())
  const pass = async (after: number) => {
    t.mock.timers.tick(after)
    state.now = Date.now()
    await followImports(config, { ...dependencies, ...(readProgress ? { readProgress } : {}) })
  }
  return {
    state,
    pass,
    async minutes(count: number) {
      for (let minute = 0; minute < count; minute++) await pass(MINUTE)
    },
  }
}

const job = (phase: DownloadPhase): LiveJob => ({
  phase,
  state: phase,
  progress: 0.5,
  downloaded: 50,
  total_size: 100,
  speed: 0,
  capabilities: { pause: false, resume: false, remove: true, remove_files: true },
  active: true,
})

test('a finished torrent is not called unimported while another torrent of its release still downloads', async t => {
  const { state, minutes } = follower(t)
  const [first, second] = twoTorrents()
  setDownloadPhase(first, 'complete')
  setDownloadPhase(second, 'downloading')
  await minutes(30)
  assert.deepEqual(state.scans, ['sonarr:10'], 'The title is rescanned, so the card shows the imported episodes')
  await minutes(26 * 60)
  settleImports(holdingEpisodes([1]))
  assert.deepEqual([tracking(first).state, tracking(second).state], ['pending', 'waiting'])

  setDownloadPhase(second, 'complete')
  await minutes(10)
  assert.equal(tracking(first).state, 'pending')
  settleImports(holdingEpisodes([1, 2]))
  assert.deepEqual([tracking(first).state, tracking(second).state], ['imported', 'imported'])
  assert.deepEqual(state.problems, [])
})

test('a release of several torrents that is never imported is reported once the last one had its time', async t => {
  const { state, minutes } = follower(t)
  const [first, second] = twoTorrents()
  setDownloadPhase(first, 'complete')
  await minutes(60)
  setDownloadPhase(second, 'complete')
  await minutes(20)
  assert.deepEqual(state.problems, [])
  await minutes(10)
  assert.deepEqual([tracking(first).state, tracking(second).state], ['not_imported', 'not_imported'])
  assert.equal(state.problems.length, 2)
})

for (const fate of ['still in its client', 'deleted from its client'])
  test(`a finished torrent ${fate} is reported once another of its release has not finished in 30 days`, async t => {
    const memory = memoryDownloadClients({ torrent: { endpointId: qbEndpointId(config) } })
    const read = (current: Config) => collectDownloadProgress(current, memory.clients)
    const { state, minutes, pass } = follower(t, read)
    const [first, second] = twoTorrents()
    memory.torrent.jobs.set(hash, job('complete')).set(OTHER, job('downloading'))
    await pass(0)
    if (fate === 'deleted from its client') memory.torrent.jobs.delete(hash)
    await pass(29 * DAY)
    await minutes(60)
    assert.deepEqual([tracking(first).state, state.problems.length], ['pending', 0])
    assert.equal((await read(config)).downloads[first].import?.state, 'pending', 'The card shows that it still waits')
    await pass(DAY)
    await minutes(30)
    assert.deepEqual([tracking(first).state, tracking(second).state], ['not_imported', 'waiting'])
    assert.equal(state.problems.length, 1)
    assert.equal((await read(config)).downloads[first].import?.state, 'not_imported', 'The card shows the late report')
    await pass(15 * DAY)
    assert.equal((await read(config)).downloads[first]?.import, undefined, 'The report leaves the card after 14 days')
    assert.equal(Boolean(findDownloadRecord(first)!.removed_at), fate === 'deleted from its client')
  })

interface TwoTorrents {
  listed?: string
  cours?: boolean
  otherSizes?: boolean
}

/**
 * Season 1 of four episodes, which the listed group released as two torrents, with the episodes of Best the library
 * holds.
 */
function seasonOfTwoTorrents(
  held: number[],
  { listed = 'Best', cours = false, otherSizes = false }: TwoTorrents = {},
): ResultItem {
  const uploads = [
    [1, 2],
    [3, 4],
  ].map((episodes, index) => {
    const files = episodes.map(episode => ({
      name: `[${listed}] Show - S01E0${episode}.mkv`,
      length: 1_000_000 + episode,
    }))
    const torrent = [hash, OTHER][index]
    return {
      releaseGroup: listed,
      tracker: 'Nyaa',
      quality: '1080p',
      tags: [],
      size: 2_000_000,
      file_count: 2,
      info_hashes: [torrent],
      is_best: true,
      source_files: files,
      torrent_files: [{ hash: torrent, files }],
    }
  })
  const numbers = [1, 2, 3, 4]
  const assessed = assessTitle({
    item: {
      arr: 'Sonarr',
      id: 10,
      title: 'Show',
      episodes: seriesEpisodes(numbers.map(episodeNumber => ({ seasonNumber: 1, episodeNumber }))),
      seasons: {
        1: {
          groups: held.length ? ['Best'] : [],
          size: held.length * 1_000_000,
          groups_by_episode: held.length ? { Best: held } : {},
          ...(otherSizes
            ? { files: held.map(episode => ({ group: 'Best', episodes: [episode], size: 5_000 + episode })) }
            : {}),
        },
      },
    },
    chain: [
      {
        season: 1,
        id: 42,
        ids: cours ? [42, 43] : [42],
        episodeCount: 4,
        parts: cours
          ? [
              { id: 42, episodeCount: 2 },
              { id: 43, episodeCount: 2 },
            ]
          : [{ id: 42, episodeCount: 4 }],
      },
    ],
    catalog: new Map(
      cours
        ? uploads.map((upload, index) => [42 + index, seadexEntry([upload])])
        : [[42, seadexEntry(mergeComplementaryCandidates(uploads))]],
    ),
    libraryKey: 'Sonarr:item10',
    arrUrl: null,
  })
  return assessedSeason(normalizeResults(JSON.parse(JSON.stringify(assessed))), 1)
}

async function sendBoth(season: ResultItem) {
  const { clients } = memoryDownloadClients({ config })
  const { plan } = await buildDownloadPlan(config, [{ key: season.key, release: 0, protocol: 'torrent' }], {
    kind: 'single',
    results: [season],
    clients,
  })
  await (
    await acceptDownloadPlan(config, consumePlan(plan.id)!, { disk_space: true }, [season], clients)
  ).completion
}

for (const fate of ['is not imported', 'is removed before it finished'])
  test(`a torrent is confirmed by its own episodes though another of its release ${fate}`, async t => {
    const { state, minutes } = follower(t)
    await sendBoth(seasonOfTwoTorrents([]))
    const [first, second] = [`t:${hash}`, `t:${OTHER}`]
    assert.deepEqual(
      [first, second].map(id => findDownloadRecord(id)!.library?.map(target => target.episodes)),
      [[[1, 2]], [[3, 4]]],
    )
    setDownloadPhase(first, 'complete')
    if (fate === 'is not imported') setDownloadPhase(second, 'complete')
    else markDownloadRemoved(second)
    await minutes(10)
    settleImports([seasonOfTwoTorrents([1, 2])])
    await minutes(30)
    assert.equal(tracking(first).state, 'imported')
    assert.equal(tracking(second).state, fate === 'is not imported' ? 'not_imported' : 'waiting')
    assert.equal(state.problems.length, fate === 'is not imported' ? 1 : 0)
  })

for (const [now, changes] of [
  ['lists another group', { listed: 'Newer' }],
  ['lists each torrent for its own cour', { cours: true }],
] as const)
  test(`torrents are confirmed by the episodes the library holds of each once SeaDex ${now}`, async t => {
    const { state, minutes } = follower(t)
    await sendBoth(seasonOfTwoTorrents([]))
    const ids = [`t:${hash}`, `t:${OTHER}`]
    for (const id of ids) setDownloadPhase(id, 'complete')
    await minutes(10)
    const states = () => ids.map(id => tracking(id).state)
    settleImports([seasonOfTwoTorrents([3, 4], changes)])
    assert.deepEqual(states(), ['pending', 'imported'])
    settleImports([seasonOfTwoTorrents([1, 3, 4], changes)])
    assert.deepEqual(states(), ['pending', 'imported'])
    settleImports([seasonOfTwoTorrents([1, 2, 3, 4], changes)])
    assert.deepEqual(states(), ['imported', 'imported'])
    await minutes(30)
    assert.deepEqual(state.problems, [])
  })

test('a season whose match was lost confirms only the torrents whose episodes it holds', async () => {
  await sendBoth(seasonOfTwoTorrents([]))
  const ids = [`t:${hash}`, `t:${OTHER}`]
  for (const id of ids) setDownloadPhase(id, 'complete')
  const { held_episodes } = seasonOfTwoTorrents([1, 2])
  const unmatched = { have: ['Best'], releases: [], parts: [], match_status: 'unmatched' as const, held_episodes }
  settleImports([result(unmatched)])
  assert.deepEqual(
    ids.map(id => tracking(id).state),
    ['imported', 'pending'],
  )
})

test('a result saved without the episodes the library holds confirms no torrent of a release it no longer lists', async () => {
  await sendBoth(seasonOfTwoTorrents([]))
  const ids = [`t:${hash}`, `t:${OTHER}`]
  for (const id of ids) setDownloadPhase(id, 'complete')
  const states = () => ids.map(id => tracking(id).state)
  const { held_episodes: _held, ...saved } = seasonOfTwoTorrents([1, 2], { listed: 'Newer' })
  settleImports([saved])
  assert.deepEqual(states(), ['pending', 'pending'])
  settleImports([seasonOfTwoTorrents([1, 2], { listed: 'Newer' })])
  assert.deepEqual(states(), ['imported', 'pending'])
})

test('files of the group with other sizes than its listed release confirm no torrent', async () => {
  await sendBoth(seasonOfTwoTorrents([]))
  const ids = [`t:${hash}`, `t:${OTHER}`]
  for (const id of ids) setDownloadPhase(id, 'complete')
  settleImports([seasonOfTwoTorrents([1, 2, 3, 4], { otherSizes: true })])
  assert.deepEqual(
    ids.map(id => tracking(id).state),
    ['pending', 'pending'],
  )
})

test('an episode selection of a group SeaDex no longer lists is confirmed by exactly its episodes', () => {
  const { id } = record({
    library: [{ key: 'Sonarr:item10', season: 1, part: '', group: 'best', episodes: [2, 3] }],
  })
  setDownloadPhase(id, 'complete')
  settleImports([seasonOfTwoTorrents([1, 2, 4], { listed: 'Newer' })])
  assert.equal(tracking(id).state, 'pending')
  settleImports([seasonOfTwoTorrents([2, 3], { listed: 'Newer' })])
  assert.equal(tracking(id).state, 'imported')
})

const FOUR_K = 'Sonarr@uhd4k:item7'
const forBothInstances = () =>
  record({ library: ['Sonarr:item10', FOUR_K].map(key => ({ key, season: 1, part: '', group: 'Best' })) }).id

test('a torrent two instances import is confirmed and reported for each by its own library and queue', async t => {
  const { state, minutes } = follower(t)
  const id = forBothInstances()
  setDownloadPhase(id, 'complete')
  await minutes(3)
  assert.deepEqual(state.scans, ['sonarr:10', 'uhd4k:7'], 'Each instance rescans its own title')
  settleImports([holdingBest(), result({ key: 'Sonarr@uhd4k:42:1:Best', library_key: FOUR_K })])
  assert.equal(findDownloadRecord(id)!.import?.state, 'imported')
  assert.equal(findDownloadRecord(id)!.other_imports?.uhd4k.state, 'pending')

  resetOwnedRuntime()
  await minutes(30)
  assert.equal(findDownloadRecord(id)!.import?.state, 'imported')
  assert.equal(findDownloadRecord(id)!.other_imports?.uhd4k.state, 'not_imported')
  assert.deepEqual(
    state.problems.map(problem => [problem.state, problem.app]),
    [['not_imported', 'Sonarr 4K']],
  )
  settleImports([holdingBest({ library_key: FOUR_K })])
  assert.equal(findDownloadRecord(id)!.other_imports?.uhd4k.state, 'imported')
})

test('the card names the instance whose import of a shared torrent needs attention, then both', async () => {
  const id = forBothInstances()
  setDownloadPhase(id, 'complete')
  const { clients } = memoryDownloadClients({
    torrent: { endpointId: qbEndpointId(config), jobs: new Map([[hash, job('complete')]]) },
  })
  const shown = async () => {
    const { state, app } = (await collectDownloadProgress(config, clients)).downloads[id].import!
    return [state, app]
  }
  assert.deepEqual(await shown(), ['pending', 'Sonarr and Sonarr 4K'])
  settleImports([holdingBest()])
  assert.deepEqual(await shown(), ['pending', 'Sonarr 4K'])
  settleImports([holdingBest({ library_key: FOUR_K })])
  assert.deepEqual(await shown(), ['imported', 'Sonarr and Sonarr 4K'])
})

test('a torrent another instance starts to import later is followed for that one alone', () => {
  const { id } = record()
  updateDownloadImport(id, { state: 'imported' })
  linkDownloadRecord(id, {
    rows: [],
    library: [{ key: FOUR_K, season: 1, part: '', group: 'Best' }],
    labels: [],
  })
  const { import: home, other_imports: others } = findDownloadRecord(id)!
  assert.deepEqual([home?.state, others?.uhd4k.state], ['imported', 'waiting'])
})

test('a torrent of a result saved without the episodes of each waits for the whole release', async () => {
  const season = seasonOfTwoTorrents([])
  for (const torrent of season.releases[0].torrent_files!) delete torrent.episodes
  await sendBoth(season)
  assert.deepEqual(findDownloadRecord(`t:${hash}`)!.library?.[0].episodes, undefined)
})

test('a finished torrent that left its client is no longer tracked when its verdict was missed for 14 days', async t => {
  const memory = memoryDownloadClients({ torrent: { endpointId: qbEndpointId(config) } })
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [first, second] = twoTorrents()
  setDownloadPhase(first, 'complete')
  setDownloadPhase(second, 'complete')
  memory.torrent.jobs.set(OTHER, job('complete'))
  t.mock.timers.tick(15 * DAY)
  await collectDownloadProgress(config, memory.clients)
  assert.ok(findDownloadRecord(first)!.removed_at)
})

test('a deleted torrent does not hold back a resend after a restart while its client does not answer', async t => {
  const { torrent, usenet, ...memory } = memoryDownloadClients()
  const { state, minutes } = follower(t, current => collectDownloadProgress(current, memory.clients))
  record({ endpoint: torrent.adapter.endpointId, native_id: hash })
  torrent.jobs.set(hash, job('downloading'))
  await minutes(5)
  torrent.jobs.delete(hash)
  await minutes(5)
  const { client, endpointId: endpoint } = usenet.adapter
  const resent = record({ protocol: 'usenet', client, endpoint, native_id: 'nzo-1' }).id
  usenet.jobs.set('nzo-1', job('complete'))
  torrent.readComplete = false
  resetOwnedRuntime()
  resetImportFollowRuntime()
  await minutes(30)
  assert.equal(tracking(resent).state, 'not_imported')
  assert.equal(state.problems.length, 1)
})

test('a release whose last torrent was imported and left its client unseen is confirmed as a whole', async t => {
  const memory = memoryDownloadClients({ torrent: { endpointId: qbEndpointId(config) } })
  const { state, minutes } = follower(t, current => collectDownloadProgress(current, memory.clients))
  const [first, second] = twoTorrents()
  memory.torrent.jobs.set(hash, job('complete')).set(OTHER, job('downloading'))
  await minutes(60)
  memory.torrent.jobs.delete(OTHER)
  await minutes(5)
  assert.deepEqual([tracking(first).state, tracking(second).state], ['pending', 'waiting'])
  assert.equal(settleImports(holdingEpisodes([1, 2])), 2)
  assert.deepEqual([tracking(first).state, tracking(second).state], ['imported', 'imported'])
  assert.deepEqual(state.problems, [])
})

test('an app off for days after the last torrent of a release finished checks the library once more', async t => {
  const { state, minutes, pass } = follower(t)
  const [first, second] = twoTorrents()
  setDownloadPhase(first, 'complete')
  setDownloadPhase(second, 'downloading')
  await minutes(2 * 24 * 60)
  assert.equal(state.scans.length, 1)
  setDownloadPhase(second, 'complete')
  await pass(2 * DAY)
  assert.deepEqual([tracking(first).state, tracking(second).state], ['pending', 'pending'])
  assert.equal(state.scans.length, 3, 'One last rescan for each')
  await minutes(5)
  assert.deepEqual([tracking(first).state, tracking(second).state], ['not_imported', 'not_imported'])
  assert.equal(state.scans.length, 3)
})

test('a blocked import is reported while another torrent of its release still downloads', async t => {
  const { state, minutes } = follower(t)
  const [first, second] = twoTorrents()
  setDownloadPhase(first, 'complete')
  setDownloadPhase(second, 'downloading')
  state.queue = [{ downloadId: hash, state: 'importBlocked', status: 'warning', messages: ['Not an upgrade'] }]
  await minutes(10)
  assert.deepEqual([tracking(first).state, tracking(second).state], ['blocked', 'waiting'])
  assert.equal(state.problems.length, 1)
})

test('a torrent whose client does not answer still holds back the verdict on its release', async t => {
  const memory = memoryDownloadClients()
  const { state, minutes } = follower(t, current => collectDownloadProgress(current, memory.clients))
  const { torrent, usenet } = memory
  record({ endpoint: torrent.adapter.endpointId, native_id: hash })
  torrent.jobs.set(hash, job('downloading'))
  const { client, endpointId: endpoint } = usenet.adapter
  const finished = record({ protocol: 'usenet', client, endpoint, native_id: 'nzo-1' }).id
  usenet.jobs.set('nzo-1', job('complete'))
  await minutes(5)
  torrent.jobs.clear()
  torrent.readComplete = false
  await minutes(60)
  assert.equal(tracking(finished).state, 'pending')
  assert.deepEqual(state.problems, [])
})

test('a finished torrent is reported after another of its release is removed days later, also across a restart', async t => {
  const { state, minutes, pass } = follower(t)
  const [first, second] = twoTorrents()
  setDownloadPhase(first, 'complete')
  await pass(2 * DAY)
  markDownloadRemoved(second)
  resetImportFollowRuntime()
  await minutes(15)
  assert.equal(tracking(first).state, 'pending')
  await minutes(15)
  assert.equal(tracking(first).state, 'not_imported')
  assert.equal(state.problems.length, 1)
})

for (const [gone, sentAgain] of [
  ['torrent', 'usenet'],
  ['usenet', 'torrent'],
] as [DownloadProtocol, DownloadProtocol][])
  for (const fate of ['deleted', 'left failed'])
    test(`a ${gone} download that was ${fate} does not hold back the report of the same release sent over ${sentAgain}`, async t => {
      const memory = memoryDownloadClients()
      const { state, minutes } = follower(t, current => collectDownloadProgress(current, memory.clients))
      const send = (protocol: DownloadProtocol) => {
        const { adapter, jobs } = memory[protocol]
        const native_id = protocol === 'torrent' ? hash : 'nzo-1'
        jobs.set(native_id, job('downloading'))
        const { id } = record({ protocol, client: adapter.client, endpoint: adapter.endpointId, native_id })
        return { id, native_id, jobs }
      }
      const first = send(gone)
      await minutes(5)
      if (fate === 'deleted') first.jobs.delete(first.native_id)
      else first.jobs.set(first.native_id, job('error'))

      const second = send(sentAgain)
      await minutes(5)
      second.jobs.set(second.native_id, job('complete'))
      await minutes(30)
      assert.deepEqual([tracking(first.id).state, tracking(second.id).state], ['waiting', 'not_imported'])
      assert.equal(state.problems.length, 1)
    })

test('a torrent missing from its client for a moment still holds back the verdict on its release', async t => {
  const memory = memoryDownloadClients({ torrent: { endpointId: qbEndpointId(config) } })
  const { state, minutes } = follower(t, current => collectDownloadProgress(current, memory.clients))
  const [first, second] = twoTorrents()
  memory.torrent.jobs.set(hash, job('complete')).set(OTHER, job('downloading'))
  await minutes(60)
  memory.torrent.jobs.delete(OTHER)
  await minutes(5)
  memory.torrent.jobs.set(OTHER, job('downloading'))
  await minutes(60)
  assert.deepEqual([tracking(first).state, tracking(second).state], ['pending', 'waiting'])
  assert.deepEqual(state.problems, [])
})

test('a stuck import holds back the others of its release for a day', async t => {
  const { state, minutes, pass } = follower(t)
  const [first, second] = twoTorrents()
  for (const id of [first, second]) setDownloadPhase(id, 'complete')
  state.queue = [{ downloadId: OTHER, state: 'importBlocked', status: 'warning', messages: ['Not an upgrade'] }]
  await minutes(23 * 60)
  assert.deepEqual([tracking(first).state, tracking(second).state], ['pending', 'blocked'])
  assert.deepEqual(
    state.problems.map(problem => problem.state),
    ['blocked'],
  )
  await pass(60 * MINUTE)
  await minutes(30)
  assert.deepEqual([tracking(first).state, tracking(second).state], ['not_imported', 'blocked'])
})

test('two stuck imports of one release that leave the queue without an import are both reported', async t => {
  const { state, minutes } = follower(t)
  const downloads = twoTorrents()
  for (const id of downloads) setDownloadPhase(id, 'complete')
  state.queue = [hash, OTHER].map(downloadId => ({
    downloadId,
    state: 'importBlocked',
    status: 'warning',
    messages: ['Not an upgrade'],
  }))
  await minutes(3)
  assert.deepEqual(
    downloads.map(id => tracking(id).state),
    ['blocked', 'blocked'],
  )
  state.queue = []
  await minutes(30)
  assert.deepEqual(
    downloads.map(id => tracking(id).state),
    ['not_imported', 'not_imported'],
  )
})

test('a download of other episodes does not hold back the report of one that was not imported', async t => {
  const { minutes } = follower(t)
  const [first] = twoTorrents([[1], [2]])
  setDownloadPhase(first, 'complete')
  await minutes(30)
  assert.equal(tracking(first).state, 'not_imported')
})

test('each instance is asked about its own downloads, and failures wait instead of repeating', async () => {
  const start = Date.now()
  const { state, tick } = harness(start)
  const second = record({
    source_hash: 'c'.repeat(40),
    library: [{ key: 'Sonarr@uhd4k:item7', season: 1, part: '', group: 'Best' }],
  })
  const orphan = record({
    source_hash: 'd'.repeat(40),
    library: [{ key: 'Sonarr@gone:item7', season: 1, part: '', group: 'Best' }],
  })
  setDownloadPhase(second.id, 'complete')
  setDownloadPhase(orphan.id, 'complete')
  state.now += 3 * MINUTE
  state.queueError = 'HTTP 503'
  await tick()
  assert.deepEqual(state.scans, [], 'An unreadable queue decides nothing')
  state.queueError = ''
  state.now += MINUTE
  await tick()
  assert.deepEqual(state.scans, [], 'A failed instance is not asked again right away')
  state.now += 5 * MINUTE
  await tick()
  assert.deepEqual(state.scans, ['uhd4k:7'])
  assert.equal(tracking(orphan.id).state, 'pending', 'A download of a removed instance is left alone')
})

test('the queues of several instances are read together, and one failing leaves the others settled', async () => {
  const start = Date.now()
  const { state, dependencies } = harness(start)
  const sonarr = record()
  const uhd = record({
    source_hash: 'c'.repeat(40),
    library: [{ key: 'Sonarr@uhd4k:item7', season: 1, part: '', group: 'Best' }],
  })
  setDownloadPhase(sonarr.id, 'complete')
  setDownloadPhase(uhd.id, 'complete')
  state.now += 3 * MINUTE
  let inFlight = 0
  let mostInFlight = 0
  const failing = new Set(['uhd4k'])
  const queues: Record<string, ArrQueueItem[]> = {
    sonarr: [{ downloadId: hash, state: 'importBlocked', status: 'warning', messages: ['No files found'] }],
    uhd4k: [],
  }
  const reading: FollowDependencies = {
    ...dependencies,
    readQueue: async instance => {
      inFlight += 1
      mostInFlight = Math.max(mostInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 5))
      inFlight -= 1
      if (failing.has(instance.id)) throw new Error('HTTP 503')
      return queues[instance.id]
    },
  }
  await followImports(config, reading)
  assert.equal(mostInFlight, 2, 'Both queues are read at the same time')
  assert.deepEqual([tracking(sonarr.id).state, tracking(sonarr.id).message], ['blocked', 'No files found'])
  assert.deepEqual(
    [tracking(uhd.id).state, tracking(uhd.id).rescans],
    ['pending', undefined],
    'An unreadable queue decides nothing',
  )
  failing.clear()
  state.now += 6 * MINUTE
  mostInFlight = 0
  await followImports(config, reading)
  assert.deepEqual(
    state.scans,
    ['sonarr:10', 'uhd4k:7'],
    'The failed instance is read again once its wait is over, and the blocked download is not rescanned again',
  )
  assert.equal(tracking(sonarr.id).state, 'blocked')
})

function postedToDiscord(t: TestContext) {
  const sent: { content: string; embeds: { fields: { name: string; value: string }[] }[] }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)))
    return new Response(null, { status: 204 })
  })
  return sent
}

test('import problems are only sent when that notification is enabled', async t => {
  const start = Date.now()
  const { state, tick } = harness(start)
  const download = record()
  setDownloadPhase(download.id, 'complete')
  updateDownloadImport(download.id, { state: 'not_imported', message: 'Sonarr is not handling this download.' })
  await tick({ ...config, notify_import_problems: false })
  await tick({ ...config, notify_enabled: false })
  await tick({ ...config, webhook: '' })
  assert.deepEqual(state.problems, [])
  await tick()
  assert.equal(state.problems.length, 1)
  assert.equal(tracking(download.id).notified, true)

  const sent = postedToDiscord(t)
  assert.equal(await sendImportProblem(config, state.problems[0]), true)
  assert.equal(sent[0].content, 'Show (S01) — A finished download was not imported by Sonarr')
  assert.deepEqual(sent[0].embeds[0].fields, [
    { name: 'Release', value: 'Best', inline: true },
    { name: 'Sonarr reports', value: 'Sonarr is not handling this download.' },
  ])
  assert.equal(await sendImportProblem({ ...config, webhook: '' }, state.problems[0]), false)
})

test('a followed download is checked again a minute later after the system clock was set back', async t => {
  let steady = 0
  t.mock.method(performance, 'now', () => steady)
  const { download, reports } = followedTorrent(t)
  reports({ state: 'downloading', progress: 0.5 })
  const timer = createImportFollowTimer()
  t.after(() => createImportFollowTimer())
  await timer.run(config)

  reports(FINISHED)
  t.mock.timers.setTime(Date.now() - 60 * MINUTE)
  steady += MINUTE - 1
  await timer.run(config)
  assert.equal(tracking(download.id).state, 'waiting')
  steady += 1
  await timer.run(config)
  assert.equal(tracking(download.id).state, 'pending')
})

test('a failed queue read is repeated after the system clock was set back', async () => {
  const download = record()
  setDownloadPhase(download.id, 'complete')
  const { state, tick } = harness(Date.now())
  state.queueError = 'Sonarr is starting'
  await tick()
  state.queueError = ''
  state.queue = [{ downloadId: hash, state: 'importPending', status: 'warning', messages: ['Unable to parse file'] }]
  state.now += MINUTE
  await tick()
  assert.equal(tracking(download.id).state, 'pending', 'a failed read is not repeated within five minutes')
  state.now -= 60 * MINUTE
  await tick()
  assert.equal(tracking(download.id).state, 'blocked')
})

test('a report Discord did not take is sent again after the system clock was set back', async () => {
  const download = record()
  setDownloadPhase(download.id, 'complete')
  const { state, dependencies } = harness(Date.now())
  updateDownloadImport(download.id, { state: 'not_imported', message: 'Not imported' })
  await followImports(config, { ...dependencies, notify: async () => false })
  assert.equal(
    importsToFollow(config, state.now + MINUTE),
    false,
    'a failed report is not repeated within five minutes',
  )
  state.now -= 60 * MINUTE
  await followImports(config, dependencies)
  assert.equal(state.problems.length, 1)
})

test('download progress reports the import state with the name of the instance', async () => {
  const original = globalThis.fetch
  resetQbRuntime()
  let torrentState = { hash: 'c'.repeat(40), state: 'downloading', progress: 0.4, size: 1000 }
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'Set-Cookie': 'SID=test' } })
    if (url.pathname.endsWith('/torrents/info')) return Response.json([torrentState])
    return new Response('Ok.')
  }
  try {
    const download = record({
      source_hash: 'c'.repeat(40),
      library: [{ key: 'Sonarr@uhd4k:item7', season: 1, part: '', group: 'Best' }],
    })
    assert.deepEqual((await collectDownloadProgress(config, downloadClients(config))).downloads[download.id].import, {
      state: 'waiting',
      app: 'Sonarr 4K',
    })
    torrentState = { ...torrentState, state: 'stalledUP', progress: 1 }
    const finished = (await collectDownloadProgress(config, downloadClients(config))).downloads[download.id]
    assert.equal(finished.phase, 'seeding')
    assert.equal(
      finished.import?.state,
      'pending',
      'The read that sees the download finish already reports the wait for import',
    )
    assert.equal(finished.import?.app, 'Sonarr 4K')
    updateDownloadImport(download.id, { state: 'blocked', message: 'Unable to parse file' })
    assert.deepEqual((await collectDownloadProgress(config, downloadClients(config))).downloads[download.id].import, {
      state: 'blocked',
      app: 'Sonarr 4K',
      message: 'Unable to parse file',
    })
  } finally {
    globalThis.fetch = original
    resetQbRuntime()
  }
})

const PROWLARR = 'http://prowlarr-feedback.test:9696'
const PROWLARR_KEY = 'prowlarr-key-71ab'
const prowlarrConfig = {
  ...config,
  tracker_mode: 'private',
  prowlarr_enabled: true,
  prowlarr_url: PROWLARR,
  prowlarr_key: PROWLARR_KEY,
} as Config
const EPISODE_SIZES = [1_512_345_678, 1_398_765_432, 1_287_654_321]
const EPISODES = EPISODE_SIZES.map((length, index) => ({
  name: `[Vault] Show - 0${index + 1} (BD 1080p).mkv`,
  length,
}))
const SOURCE: PrivateSource = { id: filesSourceId(EPISODES), files: EPISODES }
const TOTAL = EPISODE_SIZES.reduce((sum, size) => sum + size, 0)
const pageOf = (link: string) => `https://indexer2.test/details/${link}`
const entryOf = (link: string) => candidateEntryId(2, pageOf(link))

function feed(): Response {
  const posts = [
    { title: '[Vault] Show (BD 1080p)', link: 'first', size: 1.08 },
    { title: '[Vault] Show (BD 1080p) repost', link: 'second', size: 1.12 },
  ]
  return newznabFeed(
    posts.map(({ title, link, size }) => ({
      title,
      guid: pageOf(link),
      url: proxyUrl(2, PROWLARR_KEY, link, title),
      bytes: Math.round(TOTAL * size),
      files: 14,
    })),
  )
}

function finder(t: TestContext): { fetched: string[] } {
  const fetched: string[] = []
  const send = async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.origin !== PROWLARR) return new Response('not found', { status: 404 })
    if (url.pathname === '/api/v1/indexer')
      return Response.json([{ id: 2, name: 'Geek', protocol: 'usenet', privacy: 'private', enable: true }])
    if (url.pathname === '/2/api') return feed()
    if (url.pathname === '/2/download') {
      const link = url.searchParams.get('link') ?? ''
      fetched.push(link)
      return new Response(nzb(EPISODES.map(link === 'second' ? stated : named)))
    }
    throw new Error(`unexpected request: ${url.pathname}`)
  }
  testUsenetRuntime(t, { fetch: send })
  return { fetched }
}

const rejectFor = (config_: Config = prowlarrConfig) => ({
  rejectCandidate: (sourceId: string, entryId: string) => rejectSearchCandidate(config_, sourceId, entryId),
})

function nzbRecord(changes: Partial<NewDownloadRecord> = {}) {
  const download = addDownloadRecord({
    protocol: 'usenet',
    client: 'sabnzbd',
    endpoint: 'sabnzbd:test',
    native_id: 'SABnzbd_nzo_vault',
    state: 'accepted',
    source_hash: SOURCE.id,
    category: 'sonarr-anime',
    provider: 'prowlarr',
    proof: 'near_exact',
    entry_id: entryOf('first'),
    card: { title: 'Show', season: 1, part: '', release_group: 'Vault', tracker: 'AB', size: TOTAL },
    labels: ['Show S01 [Vault]'],
    rows: [{ key: 'Sonarr:42:1:Vault', release: 0 }],
    library: [{ key: 'Sonarr:item10', season: 1, part: '', group: 'Vault', local_size: 900 }],
    ...changes,
  })
  setDownloadPhase(download.id, 'complete')
  return download
}

const mismatched = (localSize = TOTAL + 4096) =>
  result({
    key: 'Sonarr:42:1:Vault',
    best_group: 'Vault',
    have: ['Vault'],
    local_size: localSize,
    releases: [
      {
        kind: 'best',
        releaseGroup: 'Vault',
        tracker: 'AB',
        quality: '',
        tags: [],
        size: TOTAL,
        info_hashes: [],
        torrent_available: false,
        ownership: 'mismatched',
      },
    ],
  })

test('a near-exact download whose import shows a size mismatch rejects its candidate and is reported once', async t => {
  finder(t)
  const found = await resolveSource(prowlarrConfig, SOURCE, { titles: ['Show'], releaseGroup: 'Vault' }, { limit: 1 })
  assert.deepEqual([found.availability.state, found.availability.proof], ['available', 'near_exact'])
  const download = nzbRecord()
  const { state, tick } = harness(Date.now())

  assert.equal(settleImports([mismatched()], Date.now(), rejectFor()), 0, 'A mismatch is no import')
  assert.deepEqual(
    [tracking(download.id).state, tracking(download.id).message],
    ['mismatch', 'The downloaded files are not the release SeaDex lists; their sizes differ.'],
  )
  const after = searchSnapshot(prowlarrConfig, SOURCE.id).availability
  assert.equal(after.state, 'no_match')
  assert.deepEqual(
    after.candidates?.map(candidate => [candidate.entry_id, candidate.rejected]),
    [
      [entryOf('first'), true],
      [entryOf('second'), undefined],
    ],
  )

  assert.equal(importsToFollow(config), true, 'The problem still has to be reported')
  await tick()
  await tick()
  assert.deepEqual(state.problems, [
    {
      title: 'Show',
      season: 1,
      releaseGroup: 'Vault',
      app: 'Sonarr',
      state: 'mismatch',
      message: 'The downloaded files are not the release SeaDex lists; their sizes differ.',
    },
  ])
  assert.equal(importsToFollow(config), false)

  const rejections: string[] = []
  const counting = { rejectCandidate: (_sourceId: string, entryId: string) => rejections.push(entryId) > 0 }
  settleImports([mismatched(TOTAL + 8192)], Date.now(), counting)
  settleImports([result({ ...mismatched(), releases: [{ ...mismatched().releases[0], ownership: 'verified' }] })])
  assert.deepEqual(rejections, [])
  assert.equal(tracking(download.id).state, 'mismatch')
  await tick()
  assert.equal(state.problems.length, 1)

  const sent = postedToDiscord(t)
  assert.equal(await sendImportProblem(config, state.problems[0]), true)
  assert.equal(sent[0].content, 'Show (S01) — The downloaded files are not the release SeaDex lists')
  assert.deepEqual(sent[0].embeds[0].fields, [
    { name: 'Release', value: 'Vault', inline: true },
    { name: 'Library scan', value: 'The downloaded files are not the release SeaDex lists; their sizes differ.' },
  ])
})

test('a candidate rejected after a mismatched import is skipped by the next verify', async t => {
  const prowlarr = finder(t)
  await resolveSource(prowlarrConfig, SOURCE, { titles: ['Show'], releaseGroup: 'Vault' }, { limit: 1 })
  assert.deepEqual(prowlarr.fetched, ['first'])
  nzbRecord()
  settleImports([mismatched()], Date.now(), rejectFor())

  const next = await verifySource(prowlarrConfig, SOURCE, { limit: 3 })
  assert.deepEqual(prowlarr.fetched, ['first', 'second'], 'The rejected post is not fetched again')
  assert.deepEqual(
    [next.availability.state, next.availability.entry_id, next.availability.proof],
    ['available', entryOf('second'), 'exact'],
  )
})

test('an exact download, a hash-provider download and a torrent are never rejected for a mismatch', () => {
  const rejections: string[] = []
  const counting = { rejectCandidate: (_sourceId: string, entryId: string) => rejections.push(entryId) > 0 }
  const exact = nzbRecord({ proof: 'exact' })
  const hashed = nzbRecord({
    source_hash: 'e'.repeat(40),
    provider: 'animetosho',
    proof: undefined,
    entry_id: 'animetosho-1',
  })
  const amenzb = nzbRecord({ source_hash: 'f'.repeat(40), provider: 'amenzb', proof: undefined, entry_id: 'amenzb-1' })
  const torrent = record({ library: [{ key: 'Sonarr:item10', season: 1, part: '', group: 'Vault', local_size: 900 }] })
  setDownloadPhase(torrent.id, 'complete')

  assert.equal(settleImports([mismatched()], Date.now(), counting), 0)
  assert.deepEqual(rejections, [])
  for (const download of [exact, hashed, amenzb, torrent])
    assert.equal(tracking(download.id).state, 'pending', 'The download keeps waiting, as before')
})

test('a confirmed import and files that did not change since sending leave the search store alone', async t => {
  finder(t)
  await resolveSource(prowlarrConfig, SOURCE, { titles: ['Show'], releaseGroup: 'Vault' }, { limit: 1 })
  const rejections: string[] = []
  const counting = { rejectCandidate: (_sourceId: string, entryId: string) => rejections.push(entryId) > 0 }

  const old = nzbRecord({ library: [{ key: 'Sonarr:item10', season: 1, part: '', group: 'Vault' }] })
  assert.equal(settleImports([mismatched()], Date.now(), counting), 0)
  assert.equal(tracking(old.id).state, 'pending')
  const stale = nzbRecord()
  assert.equal(settleImports([mismatched(900)], Date.now(), counting), 0)
  assert.equal(tracking(stale.id).state, 'pending')
  assert.deepEqual(rejections, [])

  const imported = result({
    ...mismatched(),
    status: 'best',
    releases: [{ ...mismatched().releases[0], ownership: 'named' }],
  })
  assert.equal(settleImports([imported], Date.now(), counting), 2)
  assert.deepEqual(rejections, [])
  assert.deepEqual(
    [searchSnapshot(prowlarrConfig, SOURCE.id).availability.state, tracking(stale.id).state],
    ['available', 'imported'],
  )
})

test("a part whose library size is unknown cannot tell new files from old ones, whatever the season's size", () => {
  const rejections: string[] = []
  const counting = { rejectCandidate: (_sourceId: string, entryId: string) => rejections.push(entryId) > 0 }
  const download = nzbRecord({
    library: [{ key: 'Sonarr:item10', season: 1, part: 'Cour 2', group: 'Vault', local_size: 900 }],
  })
  const season = mismatched()
  const cours = result({
    ...season,
    releases: [{ ...season.releases[0], part: 'Cour 2' }],
    parts: [{ key: 'Cour 1', localSize: 100 }, { key: 'Cour 2' }],
  })
  assert.equal(settleImports([cours], Date.now(), counting), 0)
  assert.equal(tracking(download.id).state, 'pending', 'Not judged a mismatch against the season size')
  assert.deepEqual(rejections, [])
})

// Sonarr reads all 12 episodes from the name of the pack, imports the 4 files there are and then blocks it.
const PACK_MISSES_EPISODES: JsonObject = {
  downloadId: hash.toUpperCase(),
  status: 'completed',
  trackedDownloadState: 'importBlocked',
  trackedDownloadStatus: 'warning',
  statusMessages: [
    {
      title: 'One or more episodes expected in this release were not imported or missing from the release',
      messages: [],
    },
  ],
}
const REQUESTED = [1, 2, 3, 4]
const COVERED = Array.from({ length: 12 }, (_, index) => index + 1)
const REQUESTED_TARGET = { key: 'Sonarr:item10', season: 1, part: '', group: 'Best', episodes: REQUESTED }
const REQUESTED_IMPORTED = result({
  releases: [
    {
      ...result().releases[0],
      ownership: 'partial',
      episode_selection: { covered: COVERED, held: REQUESTED, target: COVERED, wanted: COVERED.slice(4) },
    },
  ],
})

test('requested episodes Sonarr imported from a season pack are confirmed though it misses the others', async t => {
  servesQueue(t, [PACK_MISSES_EPISODES])
  const { state, dependencies } = harness(Date.now())
  const download = record({ library: [REQUESTED_TARGET] })
  setDownloadPhase(download.id, 'complete')
  for (let minute = 0; minute < 30; minute++) {
    state.now += MINUTE
    await followImports(config, {
      ...dependencies,
      readQueue: readArrQueue,
      requestScan: () => void settleImports([REQUESTED_IMPORTED], state.now, { scan: scanOf(state.now) }),
    })
  }
  assert.equal(tracking(download.id).state, 'imported', 'The title is rescanned on its own')
  assert.deepEqual(state.problems, [])
})

test('requested episodes Sonarr imports from a pack that was blocked for another reason are confirmed', async t => {
  const unreachable = {
    downloadId: hash,
    status: 'completed',
    trackedDownloadState: 'importPending',
    trackedDownloadStatus: 'warning',
    statusMessages: [{ title: 'Show S01 [Best]', messages: ['No files found are eligible for import'] }],
  }
  const rows: JsonObject[] = [unreachable]
  servesQueue(t, rows)
  const { state, dependencies } = harness(Date.now())
  const download = record({ library: [REQUESTED_TARGET] })
  setDownloadPhase(download.id, 'complete')
  let library = result()
  const minutes = async (count: number) => {
    for (let minute = 0; minute < count; minute++) {
      state.now += MINUTE
      await followImports(config, {
        ...dependencies,
        readQueue: readArrQueue,
        requestScan: (instance, itemId) => {
          dependencies.requestScan(instance, itemId)
          settleImports([library], state.now, { scan: scanOf(state.now) })
        },
      })
    }
  }
  await minutes(10)
  assert.equal(tracking(download.id).state, 'blocked')
  assert.equal(state.problems.length, 1)
  assert.equal(state.scans.length, 1)

  library = REQUESTED_IMPORTED
  rows[0] = PACK_MISSES_EPISODES
  await minutes(10)
  assert.equal(tracking(download.id).state, 'imported')
  assert.equal(state.scans.length, 2)
  assert.equal(state.problems.length, 1)
})

test('an import is called neither missing nor stuck before a scan has read its title, and scans that fail are asked for again ever less often', async t => {
  const { state, minutes } = follower(t)
  const blocked = record()
  const gone = record({ source_hash: OTHER, library: [{ key: 'Sonarr:item11', season: 1, part: '', group: 'Best' }] })
  for (const { id } of [blocked, gone]) setDownloadPhase(id, 'complete')
  state.queue = [{ downloadId: hash, state: 'importBlocked', status: 'warning', messages: ['Not an upgrade'] }]
  state.scansFail = true
  await minutes(12 * 60)
  assert.deepEqual([tracking(blocked.id).state, tracking(gone.id).state], ['blocked', 'pending'])
  assert.equal(state.problems.length, 0)
  const asked = new Set(state.scans.splice(0))
  assert.deepEqual([...asked].sort(), ['sonarr:10', 'sonarr:11'])

  state.scansFail = false
  await minutes(65)
  assert.deepEqual([tracking(blocked.id).state, tracking(gone.id).state], ['blocked', 'not_imported'])
  assert.deepEqual(state.problems.map(problem => problem.state).sort(), ['blocked', 'not_imported'])
  assert.deepEqual(state.scans.sort(), ['sonarr:10', 'sonarr:11'], 'Both are asked for together, once')
})

test('a day of failing scans asks for a rescan about once an hour', async t => {
  const { state, minutes } = follower(t)
  for (const source_hash of [hash, OTHER, 'c'.repeat(40)]) setDownloadPhase(record({ source_hash }).id, 'complete')
  state.scansFail = true
  const passes: number[] = []
  for (let minute = 0; minute < 24 * 60; minute++) {
    const before = state.scans.length
    await minutes(1)
    if (state.scans.length > before) passes.push(minute)
  }
  assert.ok(passes.length <= 35, `${passes.length} scans`)
})

test('an import whose first rescan failed is confirmed by the next, and only a scan that read its title since counts', async t => {
  const { state, minutes } = follower(t)
  const { id } = record()
  setDownloadPhase(id, 'complete')
  state.queue = [{ downloadId: hash, state: 'importBlocked', status: 'warning', messages: ['Not an upgrade'] }]
  state.scansFail = true
  await minutes(1)
  const askedAt = Date.parse(tracking(id).rescan_at!)
  for (const scan of [scanOf(askedAt - 1), scanOf(askedAt + 1, key => key !== 'Sonarr:item10')])
    settleImports([], state.now, { scan })
  assert.equal(tracking(id).read_at, undefined, 'A scan begun before, and one that could not read the title')
  await minutes(5)
  assert.deepEqual([state.scans.length, state.problems.length], [2, 0])
  settleImports([], state.now, { scan: scanOf(state.now) })
  resetOwnedRuntime()
  await minutes(5)
  assert.deepEqual([state.scans.length, state.problems.length], [2, 1], 'What a scan read survives a restart')
})

test('a blocked download is not reported while the scan that checks the library is running', async () => {
  const { state, tick } = harness(Date.now())
  const download = record()
  setDownloadPhase(download.id, 'complete')
  state.queue = [{ downloadId: hash, state: 'importBlocked', status: 'warning', messages: ['No files found'] }]
  state.scanning = true
  for (let minute = 0; minute < 10; minute++) {
    await tick()
    state.now += MINUTE
  }
  assert.deepEqual([state.scans, state.problems], [['sonarr:10'], []])
  state.scanning = false
  await tick()
  assert.equal(state.problems.length, 1)
})

test('an import a scan confirms while the queue is being read stays confirmed', async () => {
  const { state, dependencies, tick } = harness(Date.now())
  const download = record()
  setDownloadPhase(download.id, 'complete')
  for (const minutes of [3, 20]) {
    state.now += minutes * MINUTE
    await tick()
  }
  assert.deepEqual(state.scans, ['sonarr:10', 'sonarr:10'])
  // The rescan is still running when the pass starts, and saves its results while Sonarr answers.
  state.now += 4 * MINUTE
  state.scanning = true
  await followImports(config, {
    ...dependencies,
    readQueue: async () => {
      assert.equal(settleImports([holdingBest()], state.now), 1)
      state.scanning = false
      return []
    },
  })
  assert.equal(tracking(download.id).state, 'imported', 'The library holds the release')
  assert.deepEqual(state.problems, [])
})

test('a download left unimported while the app was off for more than a day is checked once more, then reported', async () => {
  const { state, tick } = harness(Date.now())
  const download = record()
  const orphan = record({
    source_hash: 'd'.repeat(40),
    library: [{ key: 'Sonarr@gone:item7', season: 1, part: '', group: 'Best' }],
  })
  setDownloadPhase(download.id, 'complete')
  setDownloadPhase(orphan.id, 'complete')
  state.now += 3 * MINUTE
  await tick()
  assert.deepEqual(state.scans, ['sonarr:10'])
  resetOwnedRuntime()
  resetImportFollowRuntime()
  state.now += 2 * 24 * 60 * MINUTE
  await tick()
  assert.equal(tracking(download.id).state, 'pending', 'Sonarr may have imported it while the app was off')
  assert.deepEqual(state.scans, ['sonarr:10', 'sonarr:10'])
  for (const minutes of [1, 5]) {
    state.now += minutes * MINUTE
    await tick()
  }
  assert.equal(tracking(download.id).state, 'not_imported')
  assert.equal(state.scans.length, 2)
  assert.equal(importsToFollow({ ...config, webhook: '' }, state.now), false, 'A removed instance keeps nothing going')

  const old = record({ source_hash: 'e'.repeat(40) })
  setDownloadPhase(old.id, 'complete')
  state.now += 15 * 24 * 60 * MINUTE
  assert.equal(importsToFollow(config, state.now), false, 'After two weeks a scan can no longer confirm the import')
})

test('a problem is sent to Discord once although the ledger cannot save that it was', async () => {
  const { state, tick } = harness(Date.now())
  const { id } = record()
  setDownloadPhase(id, 'complete')
  updateDownloadImport(id, { state: 'not_imported', message: 'Not imported' })
  await withFailingLedgerWrites(async () => {
    for (let minute = 0; minute < 10; minute++) {
      await assert.rejects(tick(), /ledger disk full/)
      state.now += MINUTE
    }
  })
  await tick()
  assert.equal(state.problems.length, 1)
  assert.equal(tracking(id).notified, true)
  assert.equal(importsToFollow(config, state.now), false)
})

test('an import problem Discord did not take for a quarter of an hour is still reported', async () => {
  const { state, dependencies } = harness(Date.now())
  let discordAnswers = false
  let attempts = 0
  const notify: FollowDependencies['notify'] = async (current, problem) => {
    attempts += 1
    return discordAnswers && dependencies.notify(current, problem)
  }
  const minutes = async (count: number) => {
    for (let minute = 0; minute < count; minute++) {
      state.now += MINUTE
      await followImports(config, { ...dependencies, notify })
    }
  }
  const download = record()
  setDownloadPhase(download.id, 'complete')
  await minutes(25)
  assert.equal(tracking(download.id).state, 'not_imported')
  await minutes(15)
  assert.ok(attempts <= 4, 'Discord is not asked every minute while it fails')
  discordAnswers = true
  await minutes(5)
  assert.deepEqual(
    state.problems.map(problem => problem.state),
    ['not_imported'],
  )
  assert.equal(importsToFollow(config, state.now), false)
})

test('a download that finished, was imported and left qBittorrent between two reads is confirmed', async t => {
  const { download, torrents, minutes } = followedTorrent(t)
  Object.assign(torrents[0], { state: 'downloading', progress: 0.99 })
  await minutes(1)
  assert.equal(settleImports([holdingBest()]), 0, 'A download still in its client is not an import yet')
  // qBittorrent stops at the seeding goal, and Sonarr removes the torrent in the same pass that imports it.
  torrents.pop()
  await minutes(1)
  assert.equal(tracking(download.id).state, 'waiting')
  assert.equal(activeDownloads().count, 1, 'It may come back within a few minutes')
  await minutes(10)
  assert.equal(activeDownloads().count, 0)
  assert.equal(settleImports([result()]), 0)
  assert.equal(settleImports([holdingBest()]), 1)
  assert.equal(tracking(download.id).state, 'imported', 'A rescan found the release in the library')
})

test('a finished download that left its client right after another season was linked to it is confirmed', async t => {
  const { download, torrents, minutes } = followedTorrent(t)
  await minutes(1)
  linkDownloadRecord(download.id, {
    rows: [],
    library: [{ key: 'Sonarr:item10', season: 2, part: '', group: 'Best' }],
    labels: [],
  })
  assert.equal(tracking(download.id).state, 'waiting')
  torrents.pop()
  await minutes(1)
  assert.equal(tracking(download.id).state, 'pending')
  assert.equal(settleImports([holdingBest(), holdingBest({ season: 2 })]), 1)
})

test('a download that left its client unseen gets one rescan, which is asked for again only when it failed', async t => {
  const { download, torrents, state, minutes } = followedTorrent(t)
  Object.assign(torrents[0], { state: 'downloading', progress: 0.99 })
  await minutes(1)
  torrents.pop()
  await minutes(2)
  assert.deepEqual(state.scans, [], 'It may only be missing from one read')
  state.scansFail = true
  await minutes(2)
  assert.deepEqual(state.scans, ['sonarr:10'])
  state.scansFail = false
  await minutes(60)
  assert.deepEqual(state.scans, ['sonarr:10', 'sonarr:10'])
  assert.equal(tracking(download.id).state, 'waiting', 'A download the user removed is no failed import')
  assert.deepEqual(state.problems, [])
})

test('a removed download of a release the library already held is not taken for an import', async t => {
  const { torrents, minutes } = followedTorrent(t)
  const again = record({
    source_hash: 'b'.repeat(40),
    library: [{ key: 'Sonarr:item11', season: 1, part: '', group: 'Best', local_size: 900 }],
  })
  torrents.push({ hash: 'b'.repeat(40), size: 1_000, state: 'downloading', progress: 0.5 })
  await minutes(1)
  torrents.pop()
  await minutes(1)
  assert.equal(settleImports([holdingBest({ library_key: 'Sonarr:item11', local_size: 900 })]), 0)
  assert.equal(tracking(again.id).state, 'waiting')
  assert.equal(settleImports([holdingBest({ library_key: 'Sonarr:item11', local_size: 1_000 })]), 1)
  assert.equal(tracking(again.id).state, 'imported')
})
