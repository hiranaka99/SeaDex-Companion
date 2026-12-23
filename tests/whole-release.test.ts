import assert from 'node:assert/strict'
import { test } from 'node:test'
import { replayCase } from './support/seadex-replay.js'
import { linkSplitSeasons } from '../shared/split-season.js'
import { settleImports } from '../server/import-follow.js'
import { resetOwnedRuntime, setDownloadPhase } from '../server/download-store.js'
import { downloadClients } from '../server/download-clients.js'
import { buildDownloadPlan, parseSelections } from '../server/download-preflight.js'
import { consumePlan } from '../server/download-plans.js'
import { acceptDownloadPlan } from '../server/download-submit.js'
import { HttpError } from '../server/http-error.js'
import { collectDownloadProgress } from '../server/download-progress.js'
import { currentDownloadAssociations } from '../frontend/src/download-store.js'
import type { DownloadSelection, ReviewKind } from '../shared/download-contracts.js'
import { findTorrentRecord } from './support/ledger.js'
import type { ResultItem } from '../server/types.js'
import { HASH, animetoshoMatch, baseConfig, installRouter, type RouterState } from './support/download-fixtures.js'
import { partRecord } from './support/results.js'
import { libraryResults } from '../server/results-view.js'

const episode = (number: number) => ({ name: `Bleach - ${String(number).padStart(3, '0')}.mkv`, length: 1_000 })
const FILES = [1, 2, 3, 4, 5, 6].map(episode)
const seasonFiles = (season: number) => FILES.slice((season - 1) * 2, season * 2).map(file => file.name)

const splitRelease = (season: number) => ({
  kind: 'best',
  releaseGroup: 'Group',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  torrent_available: true,
  info_hashes: [HASH],
  size: 2_000,
  selected_files: seasonFiles(season),
  torrent_files: [{ hash: HASH, files: FILES }],
  whole_release: { seasons: [1, 2, 3], held: [] },
})

const splitSeason = (season: number, changes: Record<string, unknown> = {}) => ({
  key: `bleach-${season}`,
  arr: 'Sonarr',
  title: 'Bleach',
  season,
  split_seasons: [1, 2, 3],
  library_key: 'Sonarr:item30',
  status: 'upgrade',
  have: [],
  local_size: 0,
  parts: [partRecord({}, 0)],
  releases: [splitRelease(season)],
  ...changes,
})

const splitResults = () => [1, 2, 3].map(season => splitSeason(season)) as unknown as ResultItem[]

test('a whole-release selection is one whole-source torrent with the whole size', async () => {
  const cleanup = installRouter({ calls: [] })
  try {
    const config = baseConfig()
    const { review } = await buildDownloadPlan(
      config,
      [{ key: 'bleach-2', release: 0, protocol: 'torrent', whole_release: true }],
      { kind: 'single', results: splitResults(), clients: downloadClients(config) },
    )
    assert.deepEqual(review.blocked, [])
    assert.equal(review.units.length, 1)
    const [unit] = review.units
    assert.equal(unit.status, 'new')
    assert.equal(unit.whole_source, true)
    assert.equal(unit.size_bytes, 6_000)
    assert.equal(review.total_new_bytes, 6_000)
  } finally {
    cleanup()
  }
})

test('a whole-release request for a row that offers none asks for the review to be reopened', async () => {
  const cleanup = installRouter({ calls: [] })
  try {
    const config = baseConfig()
    const changed = (error: unknown) =>
      error instanceof HttpError && error.status === 409 && error.message.includes('Reopen the review')
    const whole: DownloadSelection = { key: 'bleach-1', release: 0, protocol: 'torrent', whole_release: true }
    const ordinary = [splitSeason(1, { split_seasons: undefined })] as unknown as ResultItem[]
    const narrowed = [
      splitSeason(1, { releases: [{ ...splitRelease(1), whole_release: undefined }] }),
    ] as unknown as ResultItem[]
    for (const results of [ordinary, narrowed])
      await assert.rejects(
        buildDownloadPlan(config, [whole], { kind: 'single', results, clients: downloadClients(config) }),
        changed,
      )
    assert.throws(
      () => parseSelections([{ key: 'bleach-1', release: 0, whole_release: 'yes' }]),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    )
  } finally {
    cleanup()
  }
})

const qbFiles = () => FILES.map((file, index) => ({ name: file.name, index, size: file.length, priority: 0 }))

async function send(
  config: ReturnType<typeof baseConfig>,
  results: ResultItem[],
  kind: ReviewKind,
  selections: DownloadSelection[],
) {
  const { review } = await buildDownloadPlan(config, selections, { results, clients: downloadClients(config), kind })
  const plan = consumePlan(review.plan_id)!
  const { completion } = await acceptDownloadPlan(
    config,
    plan,
    { whole_source: true, disk_space: true },
    results,
    downloadClients(config),
  )
  return { review, result: await completion }
}

async function seasonsShowing(config: ReturnType<typeof baseConfig>, results: ResultItem[]) {
  const progress = await collectDownloadProgress(config, downloadClients(config))
  const [view] = Object.values(progress.downloads)
  return currentDownloadAssociations(view, libraryResults(results))
    .map(ref => results.find(result => result.key === ref.key)!.season)
    .sort()
}

test('a whole-release send shows on every split season, a season-only send only on its own', async () => {
  const whole: RouterState = { calls: [], qbFiles: qbFiles() }
  let cleanup = installRouter(whole)
  try {
    const config = baseConfig()
    const results = splitResults()
    const { result } = await send(config, results, 'single', [
      { key: 'bleach-2', release: 0, protocol: 'torrent', whole_release: true },
    ])
    assert.equal(result.count, 1)
    assert.deepEqual(await seasonsShowing(config, results), [1, 2, 3])
    assert.equal(findTorrentRecord(HASH)?.scope, undefined)
  } finally {
    cleanup()
  }
  cleanup = installRouter({ calls: [], qbFiles: qbFiles() })
  try {
    const config = baseConfig()
    const results = splitResults()
    await send(config, results, 'single', [{ key: 'bleach-2', release: 0, protocol: 'torrent' }])
    assert.deepEqual(await seasonsShowing(config, results), [2])
  } finally {
    cleanup()
  }
})

test('a whole release and a season of it in one review are one whole torrent that shows on every season', async () => {
  const cleanup = installRouter({ calls: [], qbFiles: qbFiles() })
  try {
    const config = baseConfig()
    const results = splitResults()
    const { review, result } = await send(config, results, 'bulk', [
      { key: 'bleach-1', release: 0, protocol: 'torrent', whole_release: true },
      { key: 'bleach-2', release: 0, protocol: 'torrent' },
    ])
    assert.deepEqual(review.blocked, [])
    assert.equal(review.units.length, 1)
    assert.equal(review.units[0].whole_source, true)
    assert.equal(review.units[0].size_bytes, 6_000)
    assert.equal(result.count, 2)
    assert.equal(findTorrentRecord(HASH)?.scope, undefined)
    assert.deepEqual(await seasonsShowing(config, results), [1, 2, 3])
  } finally {
    cleanup()
  }
})

const switched = (bodies: string[] | undefined, priority: string) =>
  (bodies || [])
    .map(body => new URLSearchParams(body))
    .filter(body => body.get('priority') === priority)
    .flatMap(body => (body.get('id') || '').split('|').map(Number))
    .sort((left, right) => left - right)

test('a torrent the app added for one split season is widened by a whole-release send', async () => {
  const state: RouterState = { calls: [], qbFiles: qbFiles() }
  const cleanup = installRouter(state)
  try {
    const config = baseConfig()
    const results = splitResults()
    await send(config, results, 'single', [{ key: 'bleach-2', release: 0, protocol: 'torrent' }])
    state.qbFilePriorities = []
    state.calls = []
    const { review, result } = await send(config, results, 'single', [
      { key: 'bleach-2', release: 0, protocol: 'torrent', whole_release: true },
    ])
    const [unit] = review.units
    assert.equal(unit.status, 'new')
    assert.equal(unit.widens, true)
    assert.equal(unit.existing_record_id, findTorrentRecord(HASH)!.id)
    assert.equal(unit.size_bytes, 4_000)
    assert.equal(review.disk_space[0].required_bytes, 4_000)
    assert.equal(result.count, 1)
    assert.equal(state.calls.filter(call => call.includes('/torrents/add')).length, 0)
    assert.deepEqual(switched(state.qbFilePriorities, '1'), [0, 1, 4, 5])
    assert.deepEqual(switched(state.qbFilePriorities, '0'), [])
    assert.equal(findTorrentRecord(HASH)!.scope, undefined)
    assert.deepEqual(await seasonsShowing(config, results), [1, 2, 3])
  } finally {
    cleanup()
  }
})

test('sending a second split season adds its files to the torrent the app added for the first', async () => {
  const state: RouterState = { calls: [], qbFiles: qbFiles() }
  const cleanup = installRouter(state)
  try {
    const config = baseConfig()
    const results = splitResults()
    await send(config, results, 'single', [{ key: 'bleach-2', release: 0, protocol: 'torrent' }])
    state.qbFilePriorities = []
    const { review } = await send(config, results, 'single', [{ key: 'bleach-3', release: 0, protocol: 'torrent' }])
    assert.equal(review.units[0].widens, true)
    assert.equal(review.units[0].size_bytes, 2_000)
    assert.deepEqual(switched(state.qbFilePriorities, '1'), [4, 5])
    assert.deepEqual([...(findTorrentRecord(HASH)!.scope || [])].sort(), [...seasonFiles(2), ...seasonFiles(3)].sort())
    assert.deepEqual(await seasonsShowing(config, results), [2, 3])
  } finally {
    cleanup()
  }
})

const torrentWrites = (calls: string[]) =>
  calls.flatMap(call => call.match(/^POST .*\/torrents\/(add|filePrio|start|stop|resume|pause|delete)$/)?.[1] ?? [])

for (const [added, selection] of [
  ['a second split season', { key: 'bleach-3', release: 0, protocol: 'torrent' }],
  ['the whole release', { key: 'bleach-2', release: 0, protocol: 'torrent', whole_release: true }],
] satisfies [string, DownloadSelection][])
  test(`sending ${added} starts the torrent the app added when it had stopped after seeding`, async () => {
    const state: RouterState = { calls: [], qbFiles: qbFiles() }
    const cleanup = installRouter(state)
    try {
      const config = baseConfig()
      const results = splitResults()
      await send(config, results, 'single', [{ key: 'bleach-2', release: 0, protocol: 'torrent' }])
      state.qbTorrents = [{ hash: HASH, state: 'stoppedUP', progress: 1 }]
      state.calls = []
      const { result } = await send(config, results, 'single', [selection])
      assert.equal(result.count, 1)
      assert.deepEqual(torrentWrites(state.calls), ['start', 'filePrio'])
    } finally {
      cleanup()
    }
  })

test('a send whose files are all switched on already leaves a stopped torrent stopped', async () => {
  const state: RouterState = { calls: [], qbFiles: qbFiles() }
  const cleanup = installRouter(state)
  try {
    const config = baseConfig()
    const results = splitResults()
    await send(config, results, 'single', [{ key: 'bleach-2', release: 0, protocol: 'torrent' }])
    state.qbTorrents = [{ hash: HASH, state: 'stoppedUP', progress: 1 }]
    state.qbFiles = qbFiles().map(file => ({ ...file, priority: 1 }))
    state.calls = []
    const { review, result } = await send(config, results, 'single', [
      { key: 'bleach-3', release: 0, protocol: 'torrent' },
    ])
    assert.equal(review.units[0].widens, true)
    assert.equal(result.count, 1)
    assert.deepEqual(torrentWrites(state.calls), [])
  } finally {
    cleanup()
  }
})

for (const [failure, qbWritesBeforeFailing] of [
  ['at once', 0],
  ['after one change', 1],
] as const)
  test(`when adding files to a stopped torrent fails ${failure}, a retry starts it with those files on`, async () => {
    const state: RouterState = { calls: [], qbFiles: qbFiles() }
    const cleanup = installRouter(state)
    try {
      const config = baseConfig()
      const results = splitResults()
      const season3: DownloadSelection = { key: 'bleach-3', release: 0, protocol: 'torrent' }
      await send(config, results, 'single', [{ key: 'bleach-2', release: 0, protocol: 'torrent' }])
      state.qbTorrents = [{ hash: HASH, state: 'stoppedUP', progress: 1 }]
      state.qbFilePriorities = []
      state.qbWritesBeforeFailing = qbWritesBeforeFailing
      const { result: failed } = await send(config, results, 'single', [season3])
      assert.deepEqual([failed.count, failed.failures.length], [0, 1])
      assert.deepEqual(findTorrentRecord(HASH)!.scope, seasonFiles(2))

      const switchedOn = switched(state.qbFilePriorities, '1')
      state.qbFiles = qbFiles().map((file, index) => (switchedOn.includes(index) ? { ...file, priority: 1 } : file))
      state.qbWritesBeforeFailing = undefined
      state.calls = []
      const { result } = await send(config, results, 'single', [season3])
      assert.equal(result.count, 1)
      assert.deepEqual(torrentWrites(state.calls), ['start', 'filePrio'])
      assert.deepEqual(switched(state.qbFilePriorities, '1'), [4, 5])
    } finally {
      cleanup()
    }
  })

test('an untracked torrent with its files off is neither changed nor started for a whole release', async () => {
  const state: RouterState = {
    calls: [],
    qbFiles: qbFiles(),
    qbTorrents: [{ hash: HASH, state: 'stoppedUP', progress: 1 }],
  }
  const cleanup = installRouter(state)
  try {
    const config = baseConfig()
    const results = splitResults()
    const { review } = await send(config, results, 'single', [
      { key: 'bleach-2', release: 0, protocol: 'torrent', whole_release: true },
    ])
    assert.deepEqual(
      review.blocked.map(row => row.code),
      ['untracked_partial'],
    )
    assert.deepEqual(review.units, [])
    assert.deepEqual(torrentWrites(state.calls), [])
    assert.equal(findTorrentRecord(HASH), null)
  } finally {
    cleanup()
  }
})

test('a recorded torrent that is gone from qBittorrent is added again with the requested files', async () => {
  const state: RouterState = { calls: [], qbFiles: qbFiles() }
  const cleanup = installRouter(state)
  try {
    const config = baseConfig()
    const results = splitResults()
    await send(config, results, 'single', [{ key: 'bleach-2', release: 0, protocol: 'torrent' }])
    state.qbTorrents = []
    state.calls = []
    const { review, result } = await send(config, results, 'single', [
      { key: 'bleach-3', release: 0, protocol: 'torrent' },
    ])
    assert.equal(review.units[0].status, 'new')
    assert.equal(review.units[0].widens, undefined)
    assert.equal(result.count, 1)
    assert.equal(state.calls.filter(call => call.includes('/torrents/add')).length, 1)
    assert.deepEqual(findTorrentRecord(HASH)!.scope, seasonFiles(3))
  } finally {
    cleanup()
  }
})

test('a whole-release Usenet send needs no acknowledgement of extra or unknown files', async () => {
  const cleanup = installRouter({ calls: [], animetosho: () => animetoshoMatch() })
  try {
    const config = baseConfig()
    const results = splitResults()
    const { review } = await buildDownloadPlan(
      config,
      [{ key: 'bleach-2', release: 0, protocol: 'usenet', whole_release: true }],
      { kind: 'single', results, clients: downloadClients(config) },
    )
    assert.deepEqual(review.blocked, [])
    const [unit] = review.units
    assert.equal(unit.protocol, 'usenet')
    assert.equal(unit.scope_expanded, false)
    assert.equal(unit.scope_unknown, false)
    assert.equal(review.requires_whole_ack, false)
    assert.equal(unit.size_bytes, 500_000_000)
    assert.equal(unit.approximate, true)
  } finally {
    cleanup()
  }
})

test('a season-only Usenet send of a split season is refused and points to the whole release', async () => {
  const cleanup = installRouter({ calls: [], animetosho: () => animetoshoMatch() })
  try {
    const config = baseConfig()
    const results = splitResults()
    const { review } = await buildDownloadPlan(
      config,
      [
        { key: 'bleach-1', release: 0, protocol: 'usenet' },
        { key: 'bleach-2', release: 0, protocol: 'usenet' },
      ],
      { kind: 'bulk', results, clients: downloadClients(config) },
    )
    assert.deepEqual(
      review.blocked.map(row => [row.key, row.code]),
      [
        ['bleach-1', 'split_season'],
        ['bleach-2', 'split_season'],
      ],
    )
    assert.match(review.blocked[0].reason, /whole release/)
    assert.equal(review.units.length, 0)
    const alone = [
      splitSeason(1, { releases: [{ ...splitRelease(1), whole_release: undefined }] }),
    ] as unknown as ResultItem[]
    const single = await buildDownloadPlan(config, [{ key: 'bleach-1', release: 0, protocol: 'usenet' }], {
      kind: 'single',
      results: alone,
      clients: downloadClients(config),
    })
    assert.deepEqual(single.review.blocked, [])
  } finally {
    cleanup()
  }
})

test('bulk accepts two targets of one part, sizes each once and never widens the second selection', async () => {
  const { results } = await replayCase('black-clover.json', 'holding no episodes')
  const [{ key }] = results
  const cleanup = installRouter({ calls: [] })
  try {
    const config = baseConfig({ download_mode: 'choose', sabnzbd_url: 'http://sab.test', sabnzbd_key: 'key' })
    const options = { results, clients: downloadClients(config), kind: 'bulk' as const }
    const first = { key, release: 0, protocol: 'torrent' as const }
    const second = { ...first, release: 1 }
    const { review } = await buildDownloadPlan(config, [first, second], options)
    assert.deepEqual(review.blocked, [])
    assert.deepEqual(review.units.map(unit => unit.size_bytes).sort(), [121316461248, 245872942734])
    assert.equal(review.total_new_bytes, 367189403982)
    await assert.rejects(buildDownloadPlan(config, [second, second], options), /one release for these episodes/)
    const whole = { ...second, whole_release: true }
    await assert.rejects(buildDownloadPlan(config, [whole], options), /Download whole release/)
    const single = { ...options, kind: 'single' as const }
    const refused = await buildDownloadPlan(config, [{ ...second, protocol: 'usenet' }], single)
    assert.equal(refused.review.units.length, 0)
    assert.equal(refused.review.blocked[0].code, 'episode_selection')
    const explicit = await buildDownloadPlan(config, [whole], single)
    assert.equal(explicit.review.units[0].whole_source, true)
    assert.equal(explicit.review.total_new_bytes, 320895894413)
  } finally {
    cleanup()
  }
})

test('qBittorrent enables only the eleven missing CloverKnights files when the bulk send is accepted', async () => {
  const { results } = await replayCase('black-clover.json', 'holding CloverKnights through 40 and iAHD after 51')
  const [{ key, releases }] = results
  const [torrent] = releases[0].torrent_files!
  const qbFiles = torrent.files.map(({ name, length }, index) => ({ name, index, size: length, priority: 1 }))
  const state: RouterState = { calls: [], qbFiles }
  const cleanup = installRouter(state)
  try {
    const { result } = await send(baseConfig(), results, 'bulk', [{ key, release: 0, protocol: 'torrent' }])
    assert.equal(result.count, 1)
    const disabled = new Set(switched(state.qbFilePriorities, '0'))
    const enabled = qbFiles.filter(file => !disabled.has(file.index)).map(file => file.name)
    assert.equal(enabled.length, 11)
    assert.deepEqual(enabled, releases[0].selected_files)
    assert.deepEqual(findTorrentRecord(torrent.hash)?.scope, enabled)
  } finally {
    cleanup()
  }
})

test('a rescan confirms a partial iAHD import only after every requested episode arrives, even after restart', async () => {
  const { results } = await replayCase(
    'black-clover.json',
    'holding CloverKnights for 1–51 and another group for 52–170',
  )
  const [{ key, releases }] = results
  const [torrent] = releases[1].torrent_files!
  const qbFiles = torrent.files.map(({ name, length }, index) => ({ name, index, size: length, priority: 1 }))
  const cleanup = installRouter({ calls: [], qbFiles })
  try {
    const { result } = await send(baseConfig(), results, 'bulk', [{ key, release: 1, protocol: 'torrent' }])
    assert.equal(result.count, 1)
    setDownloadPhase(findTorrentRecord(torrent.hash)!.id, 'complete')
    resetOwnedRuntime()
    const imported = await replayCase('black-clover.json', 'holding CloverKnights for 1–51 and iAHD for 52–170')
    const partial = structuredClone(imported.results)
    partial[0].releases[1].episode_selection!.held.pop()
    assert.equal(settleImports(partial), 0)
    assert.equal(settleImports(imported.results), 1)
    assert.equal(findTorrentRecord(torrent.hash)?.import?.state, 'imported')
  } finally {
    cleanup()
  }
})

test('preflight refuses a whole torrent when a sibling has incompatible episode numbering', async () => {
  const results = splitResults()
  results[0].releases[0].episode_selection = {
    covered: [1, 2],
    held: [1],
    target: [1, 2],
    wanted: [2],
    scope: 'narrowed',
  }
  results[0].releases[0].selected_files = [FILES[1].name]
  results[1].releases[0].excluded_kind = 'episode_order'
  results[1].releases[0].excluded_by = 'Incompatible episode numbering'
  const config = baseConfig()
  const cleanup = installRouter({ calls: [] })
  try {
    await assert.rejects(
      buildDownloadPlan(config, [{ key: results[0].key, release: 0, protocol: 'torrent', whole_release: true }], {
        kind: 'single',
        results: linkSplitSeasons(results),
        clients: downloadClients(config),
      }),
      (error: unknown) => error instanceof HttpError && error.status === 409,
    )
  } finally {
    cleanup()
  }
})
