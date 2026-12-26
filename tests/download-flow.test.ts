import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bumpGeneration, currentGeneration } from '../server/config-generation.js'
import { downloadClients } from '../server/download-clients.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { endInstallHold, holdForInstall } from '../server/lifecycle.js'
import { HttpError } from '../server/http-error.js'
import { routeTable } from '../server/router.js'
import { consumePlan, putPlan } from '../server/download-plans.js'
import { acceptDownloadPlan, type PlanRejected, receiptFromJob } from '../server/download-submit.js'
import { downloadJobs } from '../server/download-jobs.js'
import {
  addDownloadRecord,
  allDownloadRecords,
  downloadRecords,
  findDownloadRecord,
  setDownloadPhase,
} from '../server/download-store.js'
import { findTorrentRecord } from './support/ledger.js'
import { collectDownloadProgress, cancelRecords, controlRecord } from '../server/download-progress.js'
import { OwnershipError } from '../server/download-client-types.js'
import { qbPhase } from '../server/qbittorrent-adapter.js'
import { historyPhase, queuePhase } from '../server/sabnzbd-adapter.js'
import { resetQbRuntime } from '../server/qbittorrent.js'
import type { Config, ResultItem } from '../server/types.js'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough, Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { downloadRoutes } from '../server/download-routes.js'
import type { ReviewKind } from '../shared/download-contracts.js'
import { memoryDownloadClients } from './support/download-clients.js'

import {
  HASH,
  QB,
  SAB,
  baseConfig,
  releaseFixture,
  resultFixture,
  type RouterState,
  installRouter,
  animetoshoMatch,
} from './support/download-fixtures.js'

test('torrent_only mode refuses usenet selections and choose mode requires an explicit protocol', async () => {
  const cleanup = installRouter({ calls: [] })
  try {
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const torrentOnly = baseConfig({ download_mode: 'torrent_only' })
    const refused = await buildDownloadPlan(torrentOnly, [{ key: 'show-1', release: 0, protocol: 'usenet' }], {
      kind: 'single',
      results,
      clients: downloadClients(torrentOnly),
    })
    assert.ok('review' in refused)
    assert.deepEqual(
      refused.review.blocked.map(row => row.code),
      ['mode_conflict'],
    )
    assert.equal(refused.review.units.length, 0)

    const chooseConfig = baseConfig()
    const missing = await buildDownloadPlan(chooseConfig, [{ key: 'show-1', release: 0 }], {
      kind: 'single',
      results,
      clients: downloadClients(chooseConfig),
    })
    assert.ok('review' in missing)
    assert.deepEqual(
      missing.review.blocked.map(row => row.code),
      ['protocol_required'],
    )
  } finally {
    cleanup()
  }
})

test('usenet rows are blocked while SABnzbd is missing and identities are enforced', async () => {
  const cleanup = installRouter({ calls: [], animetosho: animetoshoMatch })
  try {
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const noSabConfig = baseConfig({ sabnzbd_key: '' })
    const noSab = await buildDownloadPlan(noSabConfig, [{ key: 'show-1', release: 0, protocol: 'usenet' }], {
      kind: 'single',
      results,
      clients: downloadClients(noSabConfig),
    })
    assert.ok('review' in noSab)
    assert.deepEqual(
      noSab.review.blocked.map(row => row.code),
      ['usenet_unconfigured'],
    )

    const config = baseConfig()
    await assert.rejects(
      buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'usenet', identity: 'stale-identity' }], {
        kind: 'single',
        results,
        clients: downloadClients(config),
      }),
      (error: unknown) => error instanceof HttpError && error.status === 409,
    )
  } finally {
    cleanup()
  }
})

test('two cours sharing one hash produce one deduplicated torrent unit carrying both selections', async () => {
  const cleanup = installRouter({ calls: [] })
  try {
    const config = baseConfig()
    const results = [
      resultFixture([releaseFixture({ part: 'Cour 1' })]),
      resultFixture([releaseFixture({ part: 'Cour 2' })], { key: 'show-2' }),
    ] as unknown as ResultItem[]
    const built = await buildDownloadPlan(
      config,
      [
        { key: 'show-1', release: 0, protocol: 'torrent' },
        { key: 'show-2', release: 0, protocol: 'torrent' },
      ],
      { kind: 'bulk', results, clients: downloadClients(config) },
    )
    assert.ok('review' in built)
    assert.equal(built.review.units.length, 1)
    assert.equal(built.review.units[0].selections.length, 2)
    assert.equal(built.review.new_torrents, 1)
    assert.equal(built.review.new_nzbs, 0)
  } finally {
    cleanup()
  }
})

test('a hash already present in qBittorrent is an existing unit, never a new submission', async () => {
  const cleanup = installRouter({
    calls: [],
    qbTorrents: [{ hash: HASH, state: 'uploading', progress: 0.5, size: 1000 }],
  })
  try {
    const config = baseConfig()
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const built = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'torrent' }], {
      kind: 'single',
      results,
      clients: downloadClients(config),
    })
    assert.ok('review' in built)
    assert.equal(built.review.units[0].status, 'existing')
    assert.equal(built.review.new_torrents, 0)
    assert.equal(built.review.existing_units, 1)
  } finally {
    cleanup()
  }
})

test('the same source requested through both protocols is blocked as a conflict', async () => {
  const cleanup = installRouter({ calls: [], animetosho: animetoshoMatch })
  try {
    const config = baseConfig()
    const results = [
      resultFixture([releaseFixture({ part: 'Cour 1' })]),
      resultFixture([releaseFixture({ part: 'Cour 2' })], { key: 'show-2' }),
    ] as unknown as ResultItem[]
    const built = await buildDownloadPlan(
      config,
      [
        { key: 'show-1', release: 0, protocol: 'torrent' },
        { key: 'show-2', release: 0, protocol: 'usenet' },
      ],
      { kind: 'bulk', results, clients: downloadClients(config) },
    )
    assert.ok('review' in built)
    assert.equal(built.review.units.length, 0)
    assert.deepEqual([...new Set(built.review.blocked.map(row => row.code))], ['conflict'])
  } finally {
    cleanup()
  }
})

test('usenet whole-source scope is surfaced with known extra files and forces the acknowledgement', async () => {
  const cleanup = installRouter({ calls: [], animetosho: animetoshoMatch })
  try {
    const config = baseConfig()
    const results = [resultFixture([releaseFixture({ selected_files: ['Show - 01.mkv'] })])] as unknown as ResultItem[]
    const built = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'usenet' }], {
      kind: 'single',
      results,
      clients: downloadClients(config),
    })
    assert.ok('review' in built)
    const unit = built.review.units[0]
    assert.equal(unit.protocol, 'usenet')
    assert.equal(unit.whole_source, true)
    assert.equal(unit.scope_expanded, true)
    assert.deepEqual(unit.known_extra_files, ['Show - 02.nfo'])
    assert.equal(built.review.requires_whole_ack, true)
    assert.equal(built.review.new_nzbs, 1)
    assert.ok(built.review.disk_space.every(check => check.client === 'sabnzbd' && check.unknown_units === 1))
  } finally {
    cleanup()
  }
})

test('a file one row of an upgrade plan asks for is not an extra file of the NZB another row shares with it', async () => {
  const files = ['Show - 01.mkv', 'Show - 02.mkv', 'Show - 03.mkv'].map(name => ({ name, length: 1_000_000 }))
  const cour = (number: 1 | 2 | 3) =>
    releaseFixture({
      part: `Cour ${number}`,
      torrent_files: [{ hash: HASH, files }],
      selected_files: [files[number - 1].name],
    })
  const cleanup = installRouter({
    calls: [],
    animetosho: () =>
      Response.json({
        id: 1234,
        info_hash: HASH.toUpperCase(),
        nzb_url: 'https://feed.animetosho.net/nzb/1234',
        title: 'Show',
        torrent_name: 'Show',
        status: 'complete',
        deleted: false,
        num_files: 3,
        total_size: 3_000_000,
        files: files.map(({ name, length }) => ({ name, size: length, processed: true })),
      }),
  })
  try {
    const config = baseConfig()
    const results = [resultFixture([cour(1), cour(2), cour(3)])] as unknown as ResultItem[]
    const review = async (...releases: number[]) => {
      const built = await buildDownloadPlan(
        config,
        releases.map(release => ({ key: 'show-1', release, protocol: 'usenet' as const })),
        { kind: 'bulk', results, clients: downloadClients(config) },
      )
      const [unit, ...others] = built.review.units
      assert.deepEqual([others, unit.selections.length], [[], releases.length])
      return [unit.known_extra_files, unit.extra_file_count, unit.scope_expanded, built.review.requires_whole_ack]
    }
    assert.deepEqual(await review(0, 1), [['Show - 03.mkv'], 1, true, true])
    assert.deepEqual(await review(0, 1, 2), [undefined, undefined, false, false])
  } finally {
    cleanup()
  }
})

test('plans are single-use and stale generations or missing acknowledgements are refused at acceptance', async () => {
  const cleanup = installRouter({ calls: [], animetosho: animetoshoMatch })
  try {
    const results = [resultFixture([releaseFixture({ selected_files: ['Show - 01.mkv'] })])] as unknown as ResultItem[]
    const config = baseConfig()
    const built = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'usenet' }], {
      kind: 'single',
      results,
      clients: downloadClients(config),
    })
    assert.ok('review' in built)
    const planId = built.review.plan_id
    assert.ok(built.review.requires_whole_ack)

    await assert.rejects(
      acceptDownloadPlan(config, consumePlan(planId)!, undefined, results, downloadClients(config)),
      (error: PlanRejected) => error.status === 409 && error.message.includes('whole Usenet sources'),
    )
    assert.equal(consumePlan(planId), null, 'a consumed plan can never be replayed')

    const fresh = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'usenet' }], {
      kind: 'single',
      results,
      clients: downloadClients(config),
    })
    assert.ok('review' in fresh)
    bumpGeneration()
    await assert.rejects(
      acceptDownloadPlan(
        config,
        consumePlan(fresh.review.plan_id)!,
        { whole_source: true },
        results,
        downloadClients(config),
      ),
      (error: PlanRejected) => error.status === 409 && error.message.includes('Settings changed'),
    )
  } finally {
    cleanup()
  }
})

test('a review still being worked out when settings are saved is refused when it is confirmed', async () => {
  const cleanup = installRouter({ calls: [] })
  try {
    const config = baseConfig()
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const { clients, torrent } = memoryDownloadClients({
      config,
      torrent: {
        diskChecks: () => {
          bumpGeneration()
          return []
        },
      },
    })
    const { plan } = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'torrent' }], {
      kind: 'single',
      results,
      clients,
    })
    await assert.rejects(
      acceptDownloadPlan(config, consumePlan(plan.id)!, undefined, results, clients),
      (error: PlanRejected) => error.status === 409 && error.message.startsWith('Settings changed after this review'),
    )
    assert.deepEqual(torrent.submitted, [])
  } finally {
    cleanup()
  }
})

test('torrent acceptance writes the intent before the client call and finalizes it as accepted', async () => {
  let intentVisibleDuringAdd = false
  let intentStateDuringAdd = ''
  const state: RouterState = { calls: [] }
  const cleanup = installRouter(state)
  const originalAdd = globalThis.fetch
  try {
    const config = baseConfig()
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const built = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'torrent' }], {
      kind: 'single',
      results,
      clients: downloadClients(config),
    })
    assert.ok('review' in built)
    const plan = consumePlan(built.review.plan_id)!
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/torrents/add') && init?.method === 'POST') {
        const record = findTorrentRecord(HASH)
        intentVisibleDuringAdd = Boolean(record)
        intentStateDuringAdd = record?.state || ''
      }
      return originalAdd(input, init)
    }
    const { job, completion } = await acceptDownloadPlan(config, plan, undefined, results, downloadClients(config))
    const result = await completion
    assert.equal(intentVisibleDuringAdd, true, 'the intent record must exist while the client call runs')
    assert.equal(intentStateDuringAdd, 'acceptance_unknown')
    assert.equal(result.count, 1)
    const record = findTorrentRecord(HASH)!
    assert.equal(record.state, 'accepted')
    assert.equal(record.native_id, HASH)
    assert.equal(record.endpoint, QB.toLowerCase())
    assert.deepEqual(
      downloadRecords().map(entry => entry.id),
      [record.id],
    )
    const finalJob = downloadJobs.get(job.id)!
    assert.equal(finalJob.added.length, 1)
    const receipt = receiptFromJob(finalJob)
    assert.ok(!('error' in receipt) && receipt.ok && receipt.native_id === HASH)
  } finally {
    globalThis.fetch = originalAdd
    cleanup()
  }
})

test('a clean client rejection tombstones the intent and reports the row as failed', async () => {
  const cleanup = installRouter({ calls: [], qbAddStatus: 409 })
  try {
    const config = baseConfig()
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const built = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'torrent' }], {
      kind: 'single',
      results,
      clients: downloadClients(config),
    })
    assert.ok('review' in built)
    const { completion } = await acceptDownloadPlan(
      config,
      consumePlan(built.review.plan_id)!,
      undefined,
      results,
      downloadClients(config),
    )
    const result = await completion
    assert.equal(result.count, 0)
    assert.equal(result.rows[0].status, 'failed')
    assert.equal(findTorrentRecord(HASH), null, 'rejected intent must leave the active ledger')
    assert.equal(allDownloadRecords()[0]?.removed_at !== undefined, true, 'the tombstone audit must survive')
  } finally {
    cleanup()
  }
})

test('an ambiguous SABnzbd outcome keeps the record, never retries the add, and says so', async () => {
  let addCalls = 0
  const state: RouterState = {
    calls: [],
    animetosho: animetoshoMatch,
    sabAddResult: () => {
      addCalls++
      return Promise.reject(new TypeError('network'))
    },
  }
  const cleanup = installRouter(state)
  try {
    const config = baseConfig()
    const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
    const built = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'usenet' }], {
      kind: 'single',
      results,
      clients: downloadClients(config),
    })
    assert.ok('review' in built)
    const { completion } = await acceptDownloadPlan(
      config,
      consumePlan(built.review.plan_id)!,
      { whole_source: true, disk_space: true },
      results,
      downloadClients(config),
    )
    const result = await completion
    assert.equal(addCalls, 1, 'an ambiguous submission must never be retried automatically')
    assert.equal(result.failures.length, 1)
    assert.equal(result.failures[0].code, 'acceptance_unknown')
    assert.match(result.failures[0].error, /Check SABnzbd before retrying/)
    const record = downloadRecords().find(entry => entry.protocol === 'usenet')!
    assert.equal(record.state, 'acceptance_unknown')
  } finally {
    cleanup()
  }
})

function sabTitled(title: string, answer: (form: FormData, state: RouterState) => Response) {
  const state: RouterState = {
    calls: [],
    animetosho: () =>
      Response.json({
        id: 1234,
        info_hash: HASH,
        nzb_url: 'https://feed.animetosho.net/nzb/1234',
        title,
        status: 'complete',
        num_files: 1,
        total_size: 1000,
        files: [{ name: 'Show - 01.mkv', size: 1000, processed: true }],
      }),
  }
  const cleanup = installRouter(state)
  const routed = globalThis.fetch
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith(SAB) && init?.body instanceof FormData ? answer(init.body, state) : routed(input, init)
  return cleanup
}

async function sendUsenet(config: Config): Promise<void> {
  const results = [resultFixture([releaseFixture()])] as unknown as ResultItem[]
  const clients = downloadClients(config)
  const { plan } = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'usenet' }], {
    kind: 'single',
    results,
    clients,
  })
  const accepted = await acceptDownloadPlan(config, consumePlan(plan.id)!, { disk_space: true }, results, clients)
  await accepted.completion
}

test('a release whose title holds a slash keeps its whole name in SABnzbd', async () => {
  const names: string[] = []
  const cleanup = sabTitled(
    "[smol] Mamahaha no Tsurego ga Motokano datta v2 / My Stepmom's Daughter is My Ex (Season 1) (BD 1080p HEVC Opus)",
    form => {
      names.push(String(form.get('nzbname')))
      return Response.json({ status: true, nzo_ids: ['nzo1'] })
    },
  )
  try {
    await sendUsenet(baseConfig())
    assert.deepEqual(names, [
      "[smol] Mamahaha no Tsurego ga Motokano datta v2 - My Stepmom's Daughter is My Ex (Season 1) (BD 1080p HEVC Opus)",
    ])
  } finally {
    cleanup()
  }
})

test('an unconfirmed send is picked up once SABnzbd lists the job under the name it gave it', async () => {
  const cleanup = sabTitled(
    '[LostYears] NieR:Automata Ver1.1a - S01E20 (WEB 1080p HEVC E-AC-3) [Dual-Audio]',
    (form, state) => {
      state.sabQueue = [
        {
          nzo_id: 'nzo1',
          filename: String(form.get('nzbname')).replaceAll(':', '-'),
          cat: String(form.get('cat')),
          status: 'Downloading',
        },
      ]
      throw new TypeError('the connection dropped before SABnzbd answered')
    },
  )
  try {
    const config = baseConfig()
    await sendUsenet(config)
    assert.equal(downloadRecords()[0].state, 'acceptance_unknown')
    await collectDownloadProgress(config, downloadClients(config))
    const [record] = downloadRecords()
    assert.deepEqual([record.state, record.native_id], ['accepted', 'nzo1'])
  } finally {
    cleanup()
  }
})

test('an unconfirmed send is looked for again a minute later after the system clock was set back', async t => {
  let listJob = () => {}
  const cleanup = sabTitled('Show', (form, state) => {
    const [filename, cat] = [String(form.get('nzbname')), String(form.get('cat'))]
    listJob = () => void (state.sabQueue = [{ nzo_id: 'nzo1', filename, cat, status: 'Downloading' }])
    throw new TypeError('the connection dropped before SABnzbd answered')
  })
  const [wallClock, monotonic] = [Date.now.bind(Date), performance.now.bind(performance)]
  let [setBack, ticked] = [0, 0]
  t.mock.method(Date, 'now', () => wallClock() + ticked - setBack)
  t.mock.method(performance, 'now', () => monotonic() + ticked)
  try {
    const config = baseConfig()
    await sendUsenet(config)
    const read = async () => {
      await collectDownloadProgress(config, downloadClients(config))
      return downloadRecords()[0].state
    }
    assert.equal(await read(), 'acceptance_unknown')
    listJob()
    setBack = 60 * 60_000
    ticked = 30_000
    assert.equal(await read(), 'acceptance_unknown')
    ticked = 61_000
    assert.equal(await read(), 'accepted')
  } finally {
    cleanup()
  }
})

test('progress maps both clients to labeled phases and refuses endpoint-mismatched records', async () => {
  const cleanup = installRouter({
    calls: [],
    qbTorrents: [{ hash: HASH, state: 'stalledDL', progress: 0.5, size: 1000, dlspeed: 10 }],
    sabQueue: [
      {
        nzo_id: 'nzoQ',
        name: 'Show',
        status: 'Downloading',
        cat: 'anime',
        mb: '500.0',
        mb_done: '125.0',
        speed: '1.0 MiB/s',
        percentage: 25,
        labels: [],
      },
    ],
    sabHistory: [
      {
        nzo_id: 'nzoH',
        name: 'Show',
        status: 'Extracting',
        cat: 'anime',
        size: '500.0',
        byte_size: 500_000_000,
        downloaded: 500_000_000,
        storage: '/downloads/anime/show',
        loaded: false,
      },
    ],
  })
  try {
    const config = baseConfig()
    const qbRecord = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: QB.toLowerCase(),
      native_id: HASH,
      state: 'accepted',
      source_hash: HASH,
      category: 'anime',
      labels: [],
      rows: [{ key: 'show-1', release: 0 }],
      card: { title: 'Show', season: 1, part: 'Cour 1', release_group: 'Group', tracker: 'Nyaa', size: 1000 },
    })
    const queueRecord = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: 'http://sab.test:8080',
      native_id: 'nzoQ',
      state: 'accepted',
      source_hash: 'c'.repeat(40),
      category: 'anime',
      labels: [],
      rows: [],
    })
    const historyRecord = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: 'http://sab.test:8080',
      native_id: 'nzoH',
      state: 'accepted',
      source_hash: 'd'.repeat(40),
      category: 'anime',
      labels: [],
      rows: [],
    })
    const foreignRecord = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: 'http://other-sab.test:8080',
      native_id: 'nzoX',
      state: 'accepted',
      source_hash: 'e'.repeat(40),
      category: 'anime',
      labels: [],
      rows: [],
    })
    const unknownRecord = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: 'http://sab.test:8080',
      native_id: '',
      state: 'acceptance_unknown',
      source_hash: 'f'.repeat(40),
      category: 'anime',
      labels: [],
      rows: [],
    })

    const progress = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(progress.downloads[qbRecord.id].phase, 'downloading')
    assert.deepEqual(progress.downloads[qbRecord.id].associations, [{ key: 'show-1', release: 0 }])
    assert.equal(progress.downloads[queueRecord.id].phase, 'downloading')
    assert.equal(progress.downloads[queueRecord.id].capabilities.pause, true)
    assert.equal(progress.downloads[historyRecord.id].phase, 'unpacking')
    assert.equal(progress.downloads[historyRecord.id].capabilities.remove_files, false)
    assert.equal(progress.downloads[foreignRecord.id].phase, 'unavailable')
    assert.equal(progress.downloads[foreignRecord.id].state, 'unbound')
    assert.equal(progress.downloads[foreignRecord.id].capabilities.remove, false)
    assert.equal(progress.downloads[unknownRecord.id].phase, 'acceptance_unknown')

    setDownloadPhase(foreignRecord.id, 'error')
    const failed = (await collectDownloadProgress(config, downloadClients(config))).downloads[foreignRecord.id]
    assert.deepEqual([failed.phase, failed.state], ['error', 'unbound'], 'Its release can be sent again')

    await assert.rejects(
      controlRecord(config, foreignRecord.id, 'pause', false, downloadClients(config)),
      OwnershipError,
    )
    const cancel = await cancelRecords(config, [foreignRecord.id], false, downloadClients(config))
    assert.equal(cancel.removed.length, 0)
    assert.equal(cancel.failures.length, 1)
  } finally {
    cleanup()
  }
})

test('unreachable clients keep the persisted last phase instead of inventing missing', async () => {
  const cleanup = installRouter({
    calls: [],
    qbTorrents: [{ hash: HASH, state: 'downloading', progress: 0.4, size: 1000, dlspeed: 5 }],
  })
  try {
    const config = baseConfig()
    const record = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: QB.toLowerCase(),
      native_id: HASH,
      state: 'accepted',
      source_hash: HASH,
      category: 'anime',
      labels: [],
      rows: [],
    })
    const first = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(first.downloads[record.id].phase, 'downloading')
    assert.equal(findDownloadRecord(record.id)!.last_phase, 'downloading')

    globalThis.fetch = async () => {
      throw new TypeError('offline')
    }
    resetQbRuntime()
    const second = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(second.downloads[record.id].phase, 'downloading')
    assert.ok(second.unavailable_clients?.includes('qbittorrent'))
  } finally {
    cleanup()
  }
})

test('cancellation only ever touches app-owned records and audits removal', async () => {
  const state: RouterState = {
    calls: [],
    qbTorrents: [{ hash: HASH, state: 'downloading', progress: 0.5, size: 1000, dlspeed: 5 }],
  }
  const cleanup = installRouter(state)
  try {
    const config = baseConfig()
    const record = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: QB.toLowerCase(),
      native_id: HASH,
      state: 'accepted',
      source_hash: HASH,
      category: 'anime',
      labels: [],
      rows: [{ key: 'show-1', release: 0 }],
    })
    const cancel = await cancelRecords(config, [record.id], false, downloadClients(config))
    assert.deepEqual(cancel.removed, [{ record_id: record.id, client: 'qbittorrent' }])
    assert.ok(state.calls.some(call => call.includes('/torrents/delete')))
    assert.equal(downloadRecords().length, 0)
    assert.equal(allDownloadRecords()[0].removed_at !== undefined, true)
  } finally {
    cleanup()
  }
})

test('phase maps cover the client-specific vocabularies', () => {
  assert.equal(qbPhase('missingFiles', 0.5), 'error')
  assert.equal(qbPhase('uploading', 1), 'seeding')
  assert.equal(qbPhase('pausedUP', 1), 'complete')
  assert.equal(qbPhase('queuedDL', 0), 'queued')
  assert.equal(qbPhase('checkingUP', 1), 'verifying')
  assert.equal(queuePhase('Propagating'), 'queued')
  assert.equal(queuePhase('Paused'), 'paused')
  assert.equal(historyPhase('QuickCheck'), 'verifying')
  assert.equal(historyPhase('Running'), 'post_processing')
  assert.equal(historyPhase('Failed'), 'error')
})

test('a rejected plan row still lets the other rows submit', async () => {
  const cleanup = installRouter({ calls: [] })
  try {
    const results = [
      resultFixture([releaseFixture()]),
      resultFixture([releaseFixture({ info_hashes: ['b'.repeat(40)] })], {
        key: 'show-2',
        status: 'complete',
        upgrade_available: false,
      }),
    ] as unknown as ResultItem[]
    const plan = putPlan({
      kind: 'bulk',
      config_generation: currentGeneration(),
      selections: [
        { key: 'show-1', release: 0, protocol: 'torrent' },
        { key: 'show-2', release: 0, protocol: 'torrent' },
      ],
      requires_whole_ack: false,
      requires_space_ack: false,
    })
    const config = baseConfig()
    const { completion } = await acceptDownloadPlan(
      config,
      consumePlan(plan.id)!,
      undefined,
      results,
      downloadClients(config),
    )
    const result = await completion
    assert.deepEqual(
      result.rows.map(row => row.status),
      ['added', 'failed'],
    )
    assert.deepEqual(
      result.failures.map(failure => failure.code),
      ['not_upgradable'],
    )
    assert.equal(result.ok, true)
    assert.equal(result.count, 1)
  } finally {
    cleanup()
  }
})

test('a row skipped in the review is reported by its title, and by its key only once the title is gone', async () => {
  const cleanup = installRouter({ calls: [] })
  try {
    const config = baseConfig()
    const second = { key: 'sonarr:21:2:SubsPlease', title: 'Second Show', season: 2 }
    const sent = resultFixture([releaseFixture()])
    const results = [
      sent,
      resultFixture([releaseFixture({ info_hashes: ['b'.repeat(40)] })], second),
    ] as unknown as ResultItem[]
    const send = async (current: ResultItem[]) => {
      const { plan, review } = await buildDownloadPlan(
        config,
        [
          { key: sent.key, release: 0, protocol: 'torrent' },
          { key: second.key, release: 0, protocol: 'usenet' },
        ],
        { kind: 'bulk', results, clients: downloadClients(config) },
      )
      assert.deepEqual(
        review.blocked.map(row => [row.key, row.code]),
        [[second.key, 'no_match']],
      )
      const { completion } = await acceptDownloadPlan(
        config,
        consumePlan(plan.id)!,
        undefined,
        current,
        downloadClients(config),
      )
      return (await completion).failures.map(failure => failure.label)
    }
    assert.deepEqual(await send(results), ['Second Show S02 · Cour 1 [Group]'])
    assert.deepEqual(await send(results.slice(0, 1)), ['sonarr:21:2:SubsPlease#0'])
  } finally {
    cleanup()
  }
})

function putTorrentPlan(kind: ReviewKind, key: string, generation = currentGeneration()) {
  return putPlan({
    kind,
    config_generation: generation,
    selections: [{ key, release: 0, protocol: 'torrent' }],
    requires_whole_ack: false,
    requires_space_ack: false,
  })
}

test('a rejected download-job route releases operation ownership for the next request', async () => {
  const cleanup = installRouter({ calls: [] })
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const plan = putTorrentPlan('bulk', 'show-1', currentGeneration() - 1)
      const request = Readable.from([Buffer.from(JSON.stringify({ plan_id: plan.id }))]) as unknown as IncomingMessage
      request.method = 'POST'
      const response = {} as ServerResponse
      const url = new URL('http://companion.test/api/download-jobs')
      const { route } = routeTable(downloadRoutes).match('POST', url.pathname)!
      await assert.rejects(
        async () => route.handle({ request, response, url, params: [] }),
        (error: PlanRejected) => error.status === 409 && error.message.includes('Settings changed'),
      )
    }
  } finally {
    cleanup()
  }
})

for (const [kind, path] of [
  ['single', '/api/download'],
  ['bulk', '/api/download-jobs'],
] as const) {
  test(`a ${kind} send refused because another operation took the slot keeps its review usable`, async () => {
    const cleanup = installRouter({ calls: [] })
    const gate = Promise.withResolvers<void>()
    try {
      const config = baseConfig()
      const waiting = putTorrentPlan(kind, 'show-1')
      const body = new PassThrough()
      const request = body as unknown as IncomingMessage
      request.method = 'POST'
      const url = new URL(path, 'http://companion.test')
      const { route } = routeTable(downloadRoutes).match('POST', url.pathname)!
      const sent = Promise.resolve(route.handle({ request, response: {} as ServerResponse, url, params: [] }))
      const results = [resultFixture([releaseFixture()], { key: 'show-2' })] as unknown as ResultItem[]
      const bulk = putTorrentPlan('bulk', 'show-2')
      const real = downloadClients(config)
      const held = {
        ...real,
        torrent: {
          ...real.torrent,
          submit: async () => {
            await gate.promise
            throw new Error('released')
          },
        },
      }
      const { completion } = await acceptDownloadPlan(config, consumePlan(bulk.id)!, undefined, results, held)
      try {
        assert.equal(downloadJobs.active(), true)
        body.end(JSON.stringify({ plan_id: waiting.id }))
        await assert.rejects(sent, (error: HttpError) => error.status === 409)
        assert.ok(consumePlan(waiting.id), 'the refused send did not burn its review')
      } finally {
        gate.resolve()
        await completion
      }
    } finally {
      cleanup()
    }
  })
}

test('a send while an update installs is refused with that reason and keeps its review usable', async () => {
  const cleanup = installRouter({ calls: [] })
  try {
    for (const [kind, path] of [
      ['single', '/api/download'],
      ['bulk', '/api/download-jobs'],
    ] as const) {
      const plan = putTorrentPlan(kind, 'show-1')
      const body = new PassThrough()
      const request = body as unknown as IncomingMessage
      request.method = 'POST'
      const url = new URL(path, 'http://companion.test')
      const { route } = routeTable(downloadRoutes).match('POST', url.pathname)!
      const sent = Promise.resolve(route.handle({ request, response: {} as ServerResponse, url, params: [] }))
      holdForInstall()
      body.end(JSON.stringify({ plan_id: plan.id }))
      await assert.rejects(
        sent,
        (error: HttpError) => error.status === 409 && error.message.startsWith('An update is being installed'),
      )
      endInstallHold()
      assert.ok(consumePlan(plan.id), 'the refused send did not burn its review')
    }
  } finally {
    endInstallHold()
    cleanup()
  }
})

test('an intent write failure finalizes every pending unit without submitting to a client', async () => {
  const state: RouterState = { calls: [] }
  const cleanup = installRouter(state)
  const write = fs.writeFileSync
  try {
    const config = baseConfig()
    const results = [
      resultFixture([releaseFixture()]),
      resultFixture([releaseFixture({ info_hashes: ['b'.repeat(40)] })], { key: 'show-2' }),
    ] as unknown as ResultItem[]
    const built = await buildDownloadPlan(
      config,
      [
        { key: 'show-1', release: 0, protocol: 'torrent' },
        { key: 'show-2', release: 0, protocol: 'torrent' },
      ],
      { kind: 'bulk', results, clients: downloadClients(config) },
    )
    assert.ok('review' in built)
    fs.writeFileSync = ((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
      if (String(path).endsWith('owned_downloads.json.tmp')) throw new Error('ledger disk full')
      return Reflect.apply(write, fs, [path, ...args])
    }) as typeof fs.writeFileSync
    syncBuiltinESMExports()
    const { job, completion } = await acceptDownloadPlan(
      config,
      consumePlan(built.review.plan_id)!,
      { disk_space: true },
      results,
      downloadClients(config),
    )
    await assert.rejects(completion, /ledger disk full/)
    const finished = downloadJobs.get(job.id)!
    assert.equal(finished.finished, true)
    assert.deepEqual(finished.pending, [])
    assert.equal(finished.failures.length, 2)
    assert.ok(finished.failures.every(failure => failure.error.includes('ledger disk full')))
    assert.deepEqual(
      finished.failures.map(failure => failure.selections),
      [[{ key: 'show-1', release: 0 }], [{ key: 'show-2', release: 0 }]],
    )
    assert.equal(downloadJobs.active(), false)
    assert.equal(
      state.calls.some(call => call.includes('/torrents/add')),
      false,
    )
  } finally {
    fs.writeFileSync = write
    syncBuiltinESMExports()
    cleanup()
  }
})

const CUT = { file: 'Show - 02 (Extended).mkv', label: 'Extended', size: 900_000 }
const cutResults = () =>
  [
    resultFixture([
      releaseFixture({
        size: 1_600_000,
        selected_files: ['Show - 01.mkv', 'Show - 02.mkv'],
        cuts: [{ episodes: [2], cuts: [{ file: 'Show - 02.mkv', label: 'Standard', size: 600_000 }, CUT] }],
        torrent_files: [
          {
            hash: HASH,
            files: [
              { name: 'Show - 01.mkv', length: 1_000_000 },
              { name: 'Show - 02.mkv', length: 600_000 },
              { name: CUT.file, length: CUT.size },
            ],
          },
        ],
      }),
    ]),
  ] as unknown as ResultItem[]

test('a chosen cut is fetched in place of the default one, and the other is never added to it later', async () => {
  const state: RouterState = {
    calls: [],
    qbFiles: ['Show - 01.mkv', 'Show - 02.mkv', CUT.file].map((name, index) => ({ index, name, size: 1, priority: 1 })),
  }
  const cleanup = installRouter(state)
  try {
    const config = baseConfig()
    const results = cutResults()
    const planned = (cuts?: string[]) =>
      buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'torrent', ...(cuts ? { cuts } : {}) }], {
        kind: 'single',
        results,
        clients: downloadClients(config),
      })
    const standard = (await planned()).review.units[0]
    assert.equal(standard.size_bytes, 1_600_000)

    const { review } = await planned([CUT.file])
    assert.equal(review.units[0].size_bytes, 1_900_000)
    assert.match(review.units[0].labels[0], / · Extended \[Group\]$/)
    const accepted = await acceptDownloadPlan(
      config,
      consumePlan(review.plan_id)!,
      undefined,
      results,
      downloadClients(config),
    )
    assert.equal((await accepted.completion).count, 1)
    const record = findTorrentRecord(HASH)!
    assert.deepEqual(record.scope, ['Show - 01.mkv', CUT.file])
    assert.equal(record.card?.size, 1_900_000)

    const [again] = (await planned()).review.units
    assert.equal(again.status, 'existing')
    assert.equal(again.widens, undefined)
  } finally {
    cleanup()
  }
})

test('a cut the release no longer lists, or one no torrent can single out, is refused', async () => {
  const cleanup = installRouter({ calls: [] })
  try {
    const config = baseConfig()
    const refused = (selection: Partial<Parameters<typeof buildDownloadPlan>[1][number]>, status: number) =>
      assert.rejects(
        buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'torrent', ...selection }], {
          kind: 'single',
          results: cutResults(),
          clients: downloadClients(config),
        }),
        (error: HttpError) => error.status === status,
      )
    await refused({ cuts: ['Show - 02 (Uncut).mkv'] }, 409)
    await refused({ cuts: ['Show - 02.mkv'] }, 409)
    await refused({ cuts: [CUT.file], protocol: 'usenet' }, 400)
  } finally {
    cleanup()
  }
})

test('SABnzbd downloads show no speed, since it reports one for its whole queue and calls waiting jobs downloading', async () => {
  const jobs = ['nzo-1', 'nzo-2']
  const cleanup = installRouter({
    calls: [],
    sabQueue: jobs.map(nzo_id => ({ nzo_id, filename: nzo_id, status: 'Downloading', mb: '1000', mbleft: '400' })),
    sabDisk: { kbpersec: '1024.00' },
  })
  try {
    const config = baseConfig()
    jobs.forEach((native_id, index) =>
      addDownloadRecord({
        protocol: 'usenet',
        client: 'sabnzbd',
        endpoint: SAB,
        native_id,
        state: 'accepted',
        source_hash: String(index + 1).repeat(40),
        category: 'sonarr-anime',
      }),
    )
    const { downloads } = await collectDownloadProgress(config, downloadClients(config))
    assert.deepEqual(
      Object.values(downloads).map(download => [download.phase, download.progress, download.speed]),
      [
        ['downloading', 0.6, 0],
        ['downloading', 0.6, 0],
      ],
    )
  } finally {
    cleanup()
  }
})
