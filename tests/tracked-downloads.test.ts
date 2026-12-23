import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { consumePlan } from '../server/download-plans.js'
import { acceptDownloadPlan, receiptFromJob } from '../server/download-submit.js'
import { downloadJobs } from '../server/download-jobs.js'
import { addDownloadRecord, downloadRecords, type NewDownloadRecord } from '../server/download-store.js'
import type { LiveJob } from '../server/download-client-types.js'
import type { ResultItem } from '../server/types.js'
import type { DownloadProtocol } from '../shared/download-contracts.js'
import { memoryDownloadClients } from './support/download-clients.js'
import {
  HASH,
  animetoshoMatch,
  baseConfig,
  installRouter,
  releaseFixture,
  resultFixture,
} from './support/download-fixtures.js'

const COUR_1 = 'Show - 01.mkv'
const COUR_2 = 'Show - 02.mkv'
const FILES = [COUR_1, COUR_2].map(name => ({ name, length: 1_000_000 }))
const LISTED = 'files:' + 'b'.repeat(40)
const QBITTORRENT = 'memory://qbittorrent'
const SABNZBD = 'memory://sabnzbd'

const cour = (number: 1 | 2, overrides: Record<string, unknown> = {}) =>
  releaseFixture({
    part: `Cour ${number}`,
    torrent_files: [{ hash: HASH, files: FILES }],
    selected_files: [number === 1 ? COUR_1 : COUR_2],
    ...overrides,
  })
const publicSeason = () => [resultFixture([cour(1), cour(2)])] as unknown as ResultItem[]
const privateSeason = () =>
  [
    resultFixture(
      [1, 2].map(number =>
        cour(number as 1 | 2, {
          tracker: 'AB',
          info_hashes: [],
          torrent_files: [],
          torrent_available: false,
          private_sources: [{ id: LISTED, files: FILES }],
        }),
      ),
    ),
  ] as unknown as ResultItem[]

const torrent = (changes: Partial<NewDownloadRecord> = {}): NewDownloadRecord => ({
  protocol: 'torrent',
  client: 'qbittorrent',
  endpoint: QBITTORRENT,
  state: 'accepted',
  source_hash: HASH,
  category: 'sonarr-anime',
  ...changes,
})
const nzb = (changes: Partial<NewDownloadRecord> = {}): NewDownloadRecord => ({
  protocol: 'usenet',
  client: 'sabnzbd',
  endpoint: SABNZBD,
  native_id: 'nzo-old',
  state: 'accepted',
  source_hash: HASH,
  category: 'sonarr-anime',
  ...changes,
})
const running: LiveJob = {
  phase: 'downloading',
  state: 'downloading',
  progress: 0.1,
  downloaded: 1,
  total_size: 10,
  speed: 1,
  capabilities: { pause: true, resume: false, remove: true, remove_files: true },
  active: true,
}

interface Situation {
  tracked: NewDownloadRecord[]
  ask: { cour: 1 | 2; protocol: DownloadProtocol }
  results?: ResultItem[]
  offline?: DownloadProtocol
  absent?: boolean
}

async function situation<T>(
  { tracked, ask, results = publicSeason(), offline, absent }: Situation,
  use: (world: {
    config: ReturnType<typeof baseConfig>
    results: ResultItem[]
    memory: ReturnType<typeof memoryDownloadClients>
    built: Awaited<ReturnType<typeof buildDownloadPlan>>
  }) => Promise<T> | T,
): Promise<T> {
  const restore = installRouter({ calls: [], animetosho: () => animetoshoMatch() })
  try {
    const config = baseConfig(
      results[0].releases[0].private_sources
        ? { prowlarr_enabled: true, prowlarr_url: 'http://prowlarr.test', prowlarr_key: 'key', tracker_mode: 'private' }
        : {},
    )
    for (const record of tracked) addDownloadRecord(record)
    const jobs = (id: string) => (absent ? new Map<string, LiveJob>() : new Map([[id, running]]))
    const memory = memoryDownloadClients({
      config,
      torrent: {
        jobs: tracked.some(record => record.protocol === 'torrent') ? jobs(HASH) : new Map(),
        presenceComplete: offline !== 'torrent',
      },
      usenet: { jobs: jobs('nzo-old'), presenceComplete: offline !== 'usenet' },
    })
    const built = await buildDownloadPlan(config, [{ key: 'show-1', release: ask.cour - 1, protocol: ask.protocol }], {
      kind: 'single',
      results,
      clients: memory.clients,
    })
    return await use({ config, results, memory, built })
  } finally {
    restore()
  }
}

const answer = (given: Situation) =>
  situation(given, ({ built: { review } }) => [
    ...review.units.map(unit => (unit.widens ? 'widens' : unit.status)),
    ...review.blocked.map(row => row.code),
  ])

const cases: { name: string; given: Situation; expected: string[] }[] = [
  {
    name: 'a torrent of Cour 1 does not cover Cour 2 over Usenet',
    given: { tracked: [torrent({ scope: [COUR_1] })], ask: { cour: 2, protocol: 'usenet' } },
    expected: ['new'],
  },
  {
    name: 'a torrent of Cour 1 covers Cour 1 over Usenet',
    given: { tracked: [torrent({ scope: [COUR_1] })], ask: { cour: 1, protocol: 'usenet' } },
    expected: ['existing'],
  },
  {
    name: 'a whole torrent covers Cour 2 over Usenet',
    given: { tracked: [torrent()], ask: { cour: 2, protocol: 'usenet' } },
    expected: ['existing'],
  },
  {
    name: 'a torrent of Cour 1 is widened for Cour 2',
    given: { tracked: [torrent({ scope: [COUR_1] })], ask: { cour: 2, protocol: 'torrent' } },
    expected: ['widens'],
  },
  {
    name: 'an NZB covers every part of its release for a torrent',
    given: { tracked: [nzb()], ask: { cour: 2, protocol: 'torrent' } },
    expected: ['existing'],
  },
  {
    name: 'an NZB sent beside a torrent of Cour 1 covers Cour 2 for a torrent',
    given: { tracked: [torrent({ scope: [COUR_1] }), nzb()], ask: { cour: 2, protocol: 'torrent' } },
    expected: ['existing'],
  },
  {
    name: 'a torrent of Cour 1 at another address blocks Cour 2 as a torrent',
    given: {
      tracked: [torrent({ scope: [COUR_1], endpoint: 'http://old-qb.test' })],
      ask: { cour: 2, protocol: 'torrent' },
    },
    expected: ['other_address'],
  },
  {
    name: 'a torrent of Cour 1 at another address still covers Cour 1',
    given: {
      tracked: [torrent({ scope: [COUR_1], endpoint: 'http://old-qb.test' })],
      ask: { cour: 1, protocol: 'torrent' },
    },
    expected: ['existing'],
  },
  {
    name: 'a torrent of Cour 1 at another address does not stop Cour 2 over Usenet',
    given: {
      tracked: [torrent({ scope: [COUR_1], endpoint: 'http://old-qb.test' })],
      ask: { cour: 2, protocol: 'usenet' },
    },
    expected: ['new'],
  },
  {
    name: 'an unreachable client holding only Cour 1 does not stop Cour 2 in the other',
    given: {
      tracked: [torrent({ scope: [COUR_1] })],
      ask: { cour: 2, protocol: 'usenet' },
      offline: 'torrent',
    },
    expected: ['new'],
  },
  {
    name: 'an unreachable client that may hold Cour 1 stops Cour 1 in the other',
    given: {
      tracked: [torrent({ scope: [COUR_1] })],
      ask: { cour: 1, protocol: 'usenet' },
      offline: 'torrent',
    },
    expected: ['client_unreachable'],
  },
  {
    name: 'an unconfirmed torrent of Cour 1 does not stop Cour 2 over Usenet',
    given: {
      tracked: [torrent({ scope: [COUR_1], state: 'acceptance_unknown' })],
      ask: { cour: 2, protocol: 'usenet' },
    },
    expected: ['new'],
  },
  {
    name: 'an unconfirmed torrent of Cour 1 blocks Cour 2 as a torrent',
    given: {
      tracked: [torrent({ scope: [COUR_1], state: 'acceptance_unknown' })],
      ask: { cour: 2, protocol: 'torrent' },
    },
    expected: ['acceptance_unknown'],
  },
  {
    name: 'a torrent that left its client covers nothing',
    given: { tracked: [torrent()], ask: { cour: 1, protocol: 'usenet' }, absent: true },
    expected: ['new'],
  },
  {
    name: 'a private torrent covers the same release over Usenet',
    given: {
      tracked: [torrent({ source_alias: LISTED })],
      ask: { cour: 1, protocol: 'usenet' },
      results: privateSeason(),
    },
    expected: ['existing'],
  },
  {
    name: 'an unconfirmed private torrent blocks the same release over Usenet',
    given: {
      tracked: [torrent({ source_alias: LISTED, state: 'acceptance_unknown' })],
      ask: { cour: 1, protocol: 'usenet' },
      results: privateSeason(),
    },
    expected: ['acceptance_unknown'],
  },
]

for (const { name, given, expected } of cases) test(name, async () => assert.deepEqual(await answer(given), expected))

test('a send a tracked download covers reports the client that has it, and sends nothing', async () => {
  await situation(
    { tracked: [torrent()], ask: { cour: 2, protocol: 'usenet' } },
    async ({ config, results, memory, built }) => {
      const { job, completion } = await acceptDownloadPlan(
        config,
        consumePlan(built.plan.id)!,
        undefined,
        results,
        memory.clients,
      )
      const settled = await completion
      const receipt = receiptFromJob(downloadJobs.get(job.id)!)
      assert.ok('ok' in receipt)
      assert.deepEqual([receipt.ok, receipt.client, receipt.covered], [true, 'qbittorrent', true])
      assert.deepEqual(
        settled.rows.map(row => [row.status, row.protocols]),
        [['existing', ['torrent']]],
      )
      assert.deepEqual([memory.torrent.submitted, memory.usenet.submitted], [[], []])
      assert.equal(downloadRecords().length, 1)
    },
  )
})

test('Cour 2 fetched over Usenet is tracked beside the torrent of Cour 1', async () => {
  await situation(
    { tracked: [torrent({ scope: [COUR_1] })], ask: { cour: 2, protocol: 'usenet' } },
    async ({ config, results, memory, built }) => {
      const { job, completion } = await acceptDownloadPlan(
        config,
        consumePlan(built.plan.id)!,
        { whole_source: true, disk_space: true },
        results,
        memory.clients,
      )
      await completion
      const receipt = receiptFromJob(downloadJobs.get(job.id)!)
      assert.ok('ok' in receipt)
      assert.deepEqual([receipt.ok, receipt.client, receipt.covered], [true, 'sabnzbd', undefined])
      assert.deepEqual(
        downloadRecords().map(record => [record.protocol, record.scope]),
        [
          ['torrent', [COUR_1]],
          ['usenet', undefined],
        ],
      )
    },
  )
})
