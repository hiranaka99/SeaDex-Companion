import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { consumePlan } from '../server/download-plans.js'
import { acceptDownloadPlan, receiptFromJob } from '../server/download-submit.js'
import { downloadJobs } from '../server/download-jobs.js'
import {
  addDownloadRecord,
  downloadRecords,
  downloadRows,
  setDownloadPhase,
  updateDownloadImport,
  type NewDownloadRecord,
} from '../server/download-store.js'
import { settleImports } from '../server/import-follow.js'
import type { LiveJob, SelectableFile } from '../server/download-client-types.js'
import type { Config, ResultItem } from '../server/types.js'
import type { DownloadPhase, DownloadProtocol } from '../shared/download-contracts.js'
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

const files = (states: Record<string, boolean>): SelectableFile[] =>
  Object.entries(states).map(([name, on]) => ({ name, on }))

interface Situation {
  tracked?: NewDownloadRecord[]
  inQbittorrent?: SelectableFile[] | null
  config?: Partial<Config>
  ask: { cour: 1 | 2; protocol: DownloadProtocol }
  results?: ResultItem[]
  offline?: DownloadProtocol
  absent?: boolean
  failed?: DownloadProtocol[]
  lastPhase?: DownloadPhase
}

async function situation<T>(
  {
    tracked = [],
    inQbittorrent,
    config: settings,
    ask,
    results = publicSeason(),
    offline,
    absent,
    failed,
    lastPhase,
  }: Situation,
  use: (world: {
    config: ReturnType<typeof baseConfig>
    results: ResultItem[]
    memory: ReturnType<typeof memoryDownloadClients>
    built: Awaited<ReturnType<typeof buildDownloadPlan>>
  }) => Promise<T> | T,
): Promise<T> {
  const restore = installRouter({ calls: [], animetosho: () => animetoshoMatch() })
  try {
    const config = baseConfig({
      ...(results[0].releases[0].private_sources
        ? { prowlarr_enabled: true, prowlarr_url: 'http://prowlarr.test', prowlarr_key: 'key', tracker_mode: 'private' }
        : {}),
      ...settings,
    })
    for (const record of tracked) {
      const { id } = addDownloadRecord(record)
      if (lastPhase) setDownloadPhase(id, lastPhase)
    }
    const jobs = (protocol: DownloadProtocol, id: string) => {
      const job: LiveJob = failed?.includes(protocol) ? { ...running, phase: 'error' } : running
      return new Map<string, LiveJob>(absent ? [] : [[id, job]])
    }
    const memory = memoryDownloadClients({
      config,
      torrent: {
        jobs:
          inQbittorrent !== undefined || tracked.some(record => record.protocol === 'torrent')
            ? jobs('torrent', HASH)
            : new Map(),
        ...(inQbittorrent === undefined ? {} : { files: new Map([[HASH, inQbittorrent]]) }),
        presenceComplete: offline !== 'torrent',
      },
      usenet: { jobs: jobs('usenet', 'nzo-old'), presenceComplete: offline !== 'usenet' },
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
    name: 'a failed NZB does not cover its release for a torrent',
    given: { tracked: [nzb()], ask: { cour: 1, protocol: 'torrent' }, failed: ['usenet'] },
    expected: ['new'],
  },
  {
    name: 'a failed NZB is sent again over Usenet',
    given: { tracked: [nzb()], ask: { cour: 1, protocol: 'usenet' }, failed: ['usenet'] },
    expected: ['new'],
  },
  ...(['torrent', 'usenet'] as const).map(protocol => ({
    name: `an NZB last seen failed at another address does not cover its release for ${protocol}`,
    given: {
      tracked: [nzb({ endpoint: 'http://old-sab.test' })],
      ask: { cour: 1 as const, protocol },
      lastPhase: 'error' as const,
    },
    expected: ['new'],
  })),
  {
    name: 'a torrent last seen failed at another address leaves its release to Usenet',
    given: {
      tracked: [torrent({ endpoint: 'http://old-qb.test' })],
      ask: { cour: 1, protocol: 'usenet' },
      lastPhase: 'error',
    },
    expected: ['new'],
  },
  {
    name: 'a torrent last seen failed at another address blocks its release as a torrent',
    given: {
      tracked: [torrent({ endpoint: 'http://old-qb.test' })],
      ask: { cour: 1, protocol: 'torrent' },
      lastPhase: 'error',
      absent: true,
    },
    expected: ['torrent_failed'],
  },
  {
    name: 'a torrent of Cour 1 is widened for Cour 2 beside a failed NZB',
    given: {
      tracked: [torrent({ scope: [COUR_1] }), nzb()],
      ask: { cour: 2, protocol: 'torrent' },
      failed: ['usenet'],
    },
    expected: ['widens'],
  },
  {
    name: 'a failed torrent does not cover its release over Usenet',
    given: { tracked: [torrent()], ask: { cour: 1, protocol: 'usenet' }, failed: ['torrent'] },
    expected: ['new'],
  },
  {
    name: 'a failed torrent blocks its release as a torrent',
    given: { tracked: [torrent()], ask: { cour: 1, protocol: 'torrent' }, failed: ['torrent'] },
    expected: ['torrent_failed'],
  },
  {
    name: 'a failed torrent leaves its release to the NZB that has it',
    given: { tracked: [torrent(), nzb()], ask: { cour: 1, protocol: 'torrent' }, failed: ['torrent'] },
    expected: ['existing'],
  },
  {
    name: 'a failed torrent of Cour 1 is widened, and so started again, for Cour 2',
    given: { tracked: [torrent({ scope: [COUR_1] })], ask: { cour: 2, protocol: 'torrent' }, failed: ['torrent'] },
    expected: ['widens'],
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

const COUR_1_ON = files({ [COUR_1]: true, [COUR_2]: false })
const ALL_ON = files({ [COUR_1]: true, [COUR_2]: true })
const ALL_OFF = files({ [COUR_1]: false, [COUR_2]: false })
const OTHER_CUT = 'Show - 02 (Director).mkv'
const withCut = () =>
  [
    resultFixture([
      cour(1),
      cour(2, {
        torrent_files: [{ hash: HASH, files: [...FILES, { name: OTHER_CUT, length: 1_000_000 }] }],
        cuts: [
          {
            episode: 2,
            cuts: [
              { file: COUR_2, size: 1_000_000, label: 'TV' },
              { file: OTHER_CUT, size: 1_000_000, label: 'Director' },
            ],
          },
        ],
      }),
    ]),
  ] as unknown as ResultItem[]
const wholeListedAs = (listed: unknown[]) =>
  [resultFixture([releaseFixture({ torrent_files: [{ hash: HASH, files: listed }] })])] as unknown as ResultItem[]

const eitherWay = (name: string, given: Omit<Situation, 'ask'>, part: 1 | 2, asTorrent: string, overUsenet: string) =>
  (['torrent', 'usenet'] as const).map(protocol => ({
    name: `${name}, asked for as ${protocol}`,
    given: { ...given, ask: { cour: part, protocol } },
    expected: [protocol === 'torrent' ? asTorrent : overUsenet],
  }))

const untracked: typeof cases = [
  ...eitherWay(
    'an untracked torrent with every file on covers any part',
    { inQbittorrent: ALL_ON },
    2,
    'existing',
    'existing',
  ),
  ...eitherWay(
    'an untracked torrent with Cour 1 on covers Cour 1',
    { inQbittorrent: COUR_1_ON },
    1,
    'existing',
    'existing',
  ),
  ...eitherWay(
    'an untracked torrent with Cour 1 on does not cover Cour 2',
    { inQbittorrent: COUR_1_ON },
    2,
    'untracked_partial',
    'new',
  ),
  ...eitherWay(
    'an untracked torrent with every file off covers nothing',
    { inQbittorrent: ALL_OFF },
    1,
    'untracked_partial',
    'new',
  ),
  ...eitherWay(
    'an untracked torrent without a file list yet covers nothing',
    { inQbittorrent: [] },
    1,
    'untracked_unreadable',
    'new',
  ),
  ...eitherWay(
    'an untracked torrent whose files cannot be read covers nothing',
    { inQbittorrent: null },
    1,
    'untracked_unreadable',
    'new',
  ),
  ...eitherWay(
    'an untracked torrent with every file on covers a release whose files are not all listed',
    { inQbittorrent: files({ 'Renamed - 01.mkv': true }), results: wholeListedAs([]) },
    1,
    'existing',
    'existing',
  ),
  ...eitherWay(
    'an untracked torrent with a file off does not cover a release whose files are not all listed',
    { inQbittorrent: COUR_1_ON, results: wholeListedAs([]) },
    1,
    'untracked_partial',
    'new',
  ),
  ...eitherWay(
    'an untracked torrent with only an unlisted file on covers nothing',
    { inQbittorrent: files({ 'Extras/Menu.mkv': true, [COUR_1]: false, [COUR_2]: false }) },
    1,
    'untracked_partial',
    'new',
  ),
  ...eitherWay(
    'an untracked torrent with another cut of the episode on covers it',
    { inQbittorrent: files({ [COUR_1]: false, [COUR_2]: false, [`Show/${OTHER_CUT}`]: true }), results: withCut() },
    2,
    'existing',
    'existing',
  ),
  ...eitherWay(
    'an untracked torrent is read past the root folder qBittorrent shows',
    { inQbittorrent: files({ [`Show/${COUR_1}`]: true, [`Show/${COUR_2}`]: false }) },
    1,
    'existing',
    'existing',
  ),
  ...eitherWay(
    'an untracked torrent is read past the root folder SeaDex lists',
    {
      inQbittorrent: files({ [COUR_1]: true, [COUR_2]: false }),
      results: wholeListedAs([{ name: `Show/${COUR_1}`, length: 1_000_000 }]),
    },
    1,
    'existing',
    'existing',
  ),
  ...eitherWay(
    'a file two paths of an untracked torrent could be is held only when both are on',
    { inQbittorrent: files({ [`A/${COUR_1}`]: true, [`B/${COUR_1}`]: false }) },
    1,
    'untracked_partial',
    'new',
  ),
  ...eitherWay(
    'an untracked torrent that failed covers nothing',
    { inQbittorrent: ALL_ON, failed: ['torrent'] },
    1,
    'torrent_failed',
    'new',
  ),
  {
    name: 'an NZB beside a partial untracked torrent covers Cour 2 for a torrent',
    given: { tracked: [nzb()], inQbittorrent: COUR_1_ON, ask: { cour: 2, protocol: 'torrent' } },
    expected: ['existing'],
  },
  {
    name: 'a tracked torrent of Cour 1 is widened for Cour 2 whatever is on in qBittorrent',
    given: { tracked: [torrent({ scope: [COUR_1] })], inQbittorrent: ALL_ON, ask: { cour: 2, protocol: 'torrent' } },
    expected: ['widens'],
  },
  {
    name: 'a tracked torrent of Cour 1 leaves Cour 2 to Usenet whatever is on in qBittorrent',
    given: { tracked: [torrent({ scope: [COUR_1] })], inQbittorrent: ALL_ON, ask: { cour: 2, protocol: 'usenet' } },
    expected: ['new'],
  },
  ...eitherWay(
    'a torrent tracked at another address and present here too, with every file on',
    { tracked: [torrent({ scope: [COUR_1], endpoint: 'http://old-qb.test' })], inQbittorrent: ALL_ON },
    2,
    'other_address',
    'existing',
  ),
  ...eitherWay(
    'a torrent last seen failed at another address and running here with every file on',
    { tracked: [torrent({ endpoint: 'http://old-qb.test' })], inQbittorrent: ALL_ON, lastPhase: 'error' },
    1,
    'existing',
    'existing',
  ),
  ...eitherWay(
    'a torrent last seen failed at another address and running here with a file off',
    { tracked: [torrent({ endpoint: 'http://old-qb.test' })], inQbittorrent: COUR_1_ON, lastPhase: 'error' },
    2,
    'torrent_failed',
    'new',
  ),
  {
    name: 'an unreachable qBittorrent without a tracked torrent does not stop Usenet',
    given: { inQbittorrent: ALL_ON, offline: 'torrent', ask: { cour: 1, protocol: 'usenet' } },
    expected: ['new'],
  },
  {
    name: 'an untracked torrent is not looked for in Usenet only mode',
    given: { inQbittorrent: ALL_ON, config: { download_mode: 'usenet_only' }, ask: { cour: 1, protocol: 'usenet' } },
    expected: ['new'],
  },
]

for (const { name, given, expected } of [...cases, ...untracked])
  test(name, async () => assert.deepEqual(await answer(given), expected))

test('a send an untracked torrent covers names qBittorrent, sends nothing and tracks nothing', async () => {
  for (const protocol of ['torrent', 'usenet'] as const)
    await situation(
      { inQbittorrent: ALL_ON, ask: { cour: 2, protocol } },
      async ({ config, results, memory, built }) => {
        const [unit] = built.review.units
        assert.deepEqual(
          [unit.size_bytes, unit.existing_protocol, unit.existing_record_id, built.review.total_new_bytes],
          [0, 'torrent', undefined, 0],
        )
        const { job, completion } = await acceptDownloadPlan(
          config,
          consumePlan(built.plan.id)!,
          undefined,
          results,
          memory.clients,
        )
        await completion
        const receipt = receiptFromJob(downloadJobs.get(job.id)!)
        assert.ok('ok' in receipt)
        assert.deepEqual([receipt.ok, receipt.client, receipt.covered], [true, 'qbittorrent', true])
        assert.deepEqual([memory.torrent.submitted, memory.usenet.submitted], [[], []])
        assert.deepEqual(downloadRecords(), [])
      },
    )
})

test('a private-tracker release is not looked for in qBittorrent by its file list', async () => {
  await situation(
    { inQbittorrent: ALL_ON, results: privateSeason(), ask: { cour: 1, protocol: 'usenet' } },
    ({ memory, built }) => {
      assert.deepEqual(built.review.units, [])
      assert.deepEqual(memory.torrent.filesRead, [])
    },
  )
})

test('the files of a tracked torrent are not read from qBittorrent', async () => {
  for (const protocol of ['torrent', 'usenet'] as const)
    await situation(
      { tracked: [torrent({ scope: [COUR_1] })], inQbittorrent: ALL_ON, ask: { cour: 2, protocol } },
      ({ memory }) => assert.deepEqual(memory.torrent.filesRead, []),
    )
})

test('files switched off in an untracked torrent after the review are noticed when it is confirmed', async () => {
  await situation({ inQbittorrent: ALL_ON, ask: { cour: 2, protocol: 'torrent' } }, async world => {
    world.memory.torrent.files.set(HASH, COUR_1_ON)
    const plan = consumePlan(world.built.plan.id)!
    const { completion } = await acceptDownloadPlan(world.config, plan, undefined, world.results, world.memory.clients)
    assert.deepEqual(
      (await completion).rows.map(row => row.status),
      ['failed'],
    )
    assert.deepEqual(world.memory.torrent.submitted, [])
  })
})

test('the block on a torrent already in qBittorrent suggests Usenet only when the release can go over it', async () => {
  const reason = (config: Partial<Config>, given: Partial<Situation> = { inQbittorrent: COUR_1_ON }) =>
    situation(
      { ...given, config, ask: { cour: 2, protocol: 'torrent' } },
      ({ built }) => built.review.blocked[0].reason,
    )
  const failed: Partial<Situation> = { tracked: [torrent()], failed: ['torrent'] }
  assert.match(
    await reason({}, failed),
    /failed in qBittorrent.*send this release again\. You can also .* over Usenet\.$/,
  )
  assert.match(await reason({ download_mode: 'torrent_only' }, failed), /send this release again\.$/)
  const elsewhere: Partial<Situation> = {
    tracked: [torrent({ endpoint: 'http://old-qb.test' })],
    lastPhase: 'error',
    absent: true,
  }
  assert.match(
    await reason({}, elsewhere),
    /send this release again\. It was added through another qBittorrent address, so set that address again first\. You can also .* over Usenet\.$/,
  )
  assert.match(
    await reason({}),
    /did not add it.*Switch them on in qBittorrent\. You can also download .* over Usenet\.$/,
  )
  assert.match(await reason({ download_mode: 'torrent_only' }), /Switch them on in qBittorrent\.$/)
  assert.match(await reason({ sabnzbd_key: '' }), /Switch them on in qBittorrent\.$/)
})

test('a bulk review sends the parts an untracked torrent leaves to others and reads its files once', async () => {
  const restore = installRouter({ calls: [], animetosho: () => animetoshoMatch() })
  try {
    const config = baseConfig()
    const memory = memoryDownloadClients({
      config,
      torrent: { jobs: new Map([[HASH, running]]), files: new Map([[HASH, COUR_1_ON]]) },
    })
    const { review } = await buildDownloadPlan(
      config,
      [0, 1].map(release => ({ key: 'show-1', release, protocol: 'torrent' as const })),
      { kind: 'bulk', results: publicSeason(), clients: memory.clients },
    )
    assert.deepEqual(
      review.units.map(unit => [unit.status, unit.selections.map(row => row.release)]),
      [['existing', [0]]],
    )
    assert.deepEqual(
      review.blocked.map(row => [row.release, row.code]),
      [[1, 'untracked_partial']],
    )
    assert.deepEqual(memory.torrent.filesRead, [HASH])
  } finally {
    restore()
  }
})

test('a Usenet send fetches only the sources of a release that no untracked torrent covers', async () => {
  const other = 'c'.repeat(40)
  const state = { calls: [] as string[], animetosho: () => animetoshoMatch(other) }
  const restore = installRouter(state)
  try {
    const config = baseConfig()
    const results = [
      resultFixture([
        releaseFixture({
          info_hashes: [HASH, other],
          torrent_files: [
            { hash: HASH, files: [FILES[0]] },
            { hash: other, files: [FILES[1]] },
          ],
        }),
      ]),
    ] as unknown as ResultItem[]
    const memory = memoryDownloadClients({
      config,
      torrent: { jobs: new Map([[HASH, running]]), files: new Map([[HASH, files({ [COUR_1]: true })]]) },
    })
    const { review } = await buildDownloadPlan(config, [{ key: 'show-1', release: 0, protocol: 'usenet' }], {
      kind: 'single',
      results,
      clients: memory.clients,
    })
    assert.deepEqual(Object.fromEntries(review.units.map(unit => [unit.source_hash, unit.status])), {
      [HASH]: 'existing',
      [other]: 'new',
    })
    assert.ok(!state.calls.some(call => call.includes('animetosho') && call.toLowerCase().includes(HASH)))
  } finally {
    restore()
  }
})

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

const LIBRARY_KEY = 'Sonarr:item1'
const season = (library_key = LIBRARY_KEY) =>
  [resultFixture([cour(1), cour(2)], { library_key })] as unknown as ResultItem[]
const target = (part: string, key = LIBRARY_KEY) => ({ key, season: 1, part, group: 'Group' })
const sentForCour1 = (changes: Partial<NewDownloadRecord> = {}) =>
  torrent({ rows: [{ key: 'show-1', release: 0 }], library: [target('Cour 1')], ...changes })

async function sendCovered(given: Situation, prepare: (id: string) => void = () => {}) {
  return situation(given, async ({ config, results, memory, built }) => {
    assert.deepEqual(
      built.review.units.map(unit => unit.status),
      ['existing'],
    )
    const [{ id }] = downloadRecords()
    prepare(id)
    const { completion } = await acceptDownloadPlan(
      config,
      consumePlan(built.plan.id)!,
      undefined,
      results,
      memory.clients,
    )
    await completion
    const [record] = downloadRecords()
    return { rows: downloadRows(id).map(row => row.release), record }
  })
}

for (const protocol of ['torrent', 'usenet'] as const)
  test(`a part asked for as ${protocol} is linked to the download that covers it, and its import is followed`, async () => {
    const { rows, record } = await sendCovered(
      { tracked: [sentForCour1()], ask: { cour: 2, protocol }, results: season() },
      id => updateDownloadImport(id, { state: 'imported' }),
    )
    assert.deepEqual(rows, [0, 1])
    assert.deepEqual(
      record.library?.map(({ part }) => part),
      ['Cour 1', 'Cour 2'],
    )
    assert.equal(record.import?.state, 'waiting')
    assert.equal(record.scope, undefined)
  })

test('asking again for a part a download was sent for leaves its import as it is', async () => {
  const { rows, record } = await sendCovered(
    { tracked: [sentForCour1()], ask: { cour: 1, protocol: 'torrent' }, results: season() },
    id => updateDownloadImport(id, { state: 'imported' }),
  )
  assert.deepEqual(rows, [0])
  assert.equal(record.library?.length, 1)
  assert.equal(record.import?.state, 'imported')
})

test('asking again for a part that got its name since the send leaves its import as it is', async () => {
  const { rows, record } = await sendCovered(
    {
      tracked: [sentForCour1({ library: [target('')] })],
      ask: { cour: 1, protocol: 'torrent' },
      results: season(),
    },
    id => updateDownloadImport(id, { state: 'imported' }),
  )
  assert.deepEqual(rows, [0])
  assert.equal(record.library?.length, 1)
  assert.equal(record.import?.state, 'imported')
})

test('linking a part keeps the finding that the files are not the listed release', async () => {
  const { rows, record } = await sendCovered(
    { tracked: [sentForCour1()], ask: { cour: 2, protocol: 'torrent' }, results: season() },
    id => updateDownloadImport(id, { state: 'mismatch' }),
  )
  assert.deepEqual(rows, [0, 1])
  assert.equal(record.import?.state, 'mismatch')
})

test('a season of an instance that watches the category of a download is linked, though another instance asked for it', async () => {
  const { rows, record } = await sendCovered({
    tracked: [sentForCour1({ library: [target('Cour 1', 'Sonarr@uhd4k:item1')] })],
    ask: { cour: 2, protocol: 'usenet' },
    results: season(),
  })
  assert.deepEqual(rows, [0, 1])
  assert.deepEqual(
    record.library?.map(({ key, part }) => [key, part]),
    [
      ['Sonarr@uhd4k:item1', 'Cour 1'],
      [LIBRARY_KEY, 'Cour 2'],
    ],
  )
})

test('a download at another address shows on the new part, but no import is followed there', async () => {
  const { rows, record } = await sendCovered({
    tracked: [sentForCour1({ endpoint: 'http://old-qb.test' })],
    ask: { cour: 2, protocol: 'torrent' },
    results: season(),
  })
  assert.deepEqual(rows, [0, 1])
  assert.deepEqual(
    record.library?.map(({ part }) => part),
    ['Cour 1'],
  )
})

async function sendTogether(
  given: {
    results: ResultItem[]
    ask: { key: string; release: number; protocol: DownloadProtocol }[]
    tracked?: NewDownloadRecord[]
    config?: Partial<Config>
  },
  use: (world: {
    rows: (string | number | DownloadProtocol[])[][]
    memory: ReturnType<typeof memoryDownloadClients>
  }) => void,
): Promise<void> {
  const restore = installRouter({ calls: [], animetosho: () => animetoshoMatch() })
  try {
    const config = baseConfig(given.config)
    const tracked = given.tracked ?? []
    for (const record of tracked) addDownloadRecord(record)
    const inClient = (protocol: DownloadProtocol, id: string) =>
      new Map(tracked.some(record => record.protocol === protocol) ? [[id, running]] : [])
    const memory = memoryDownloadClients({
      config,
      torrent: { jobs: inClient('torrent', HASH) },
      usenet: { jobs: inClient('usenet', 'nzo-old') },
    })
    const { plan } = await buildDownloadPlan(config, given.ask, {
      kind: 'bulk',
      results: given.results,
      clients: memory.clients,
    })
    const { completion } = await acceptDownloadPlan(
      config,
      consumePlan(plan.id)!,
      { whole_source: true, disk_space: true },
      given.results,
      memory.clients,
    )
    const { rows } = await completion
    use({ rows: rows.map(row => [row.key, row.release, row.status, row.protocols]), memory })
  } finally {
    restore()
  }
}

const bothCours = (order: (0 | 1)[], protocol: DownloadProtocol) =>
  order.map(release => ({ key: 'show-1', release, protocol }))

for (const order of [
  [0, 1],
  [1, 0],
] as (0 | 1)[][])
  test(`both cours asked over Usenet, Cour ${order[0] + 1} first, fetch only the one the torrent lacks`, async () => {
    await sendTogether(
      { tracked: [sentForCour1({ scope: [COUR_1] })], results: season(), ask: bothCours(order, 'usenet') },
      ({ rows, memory }) => {
        assert.deepEqual(rows.sort(), [
          ['show-1', 0, 'existing', ['torrent']],
          ['show-1', 1, 'added', ['usenet']],
        ])
        assert.equal(memory.usenet.submitted.length, 1)
        const [sent, added] = downloadRecords()
        assert.deepEqual(
          sent.library?.map(({ part }) => part),
          ['Cour 1'],
          'The torrent is not followed for files it never fetches',
        )
        assert.deepEqual(
          downloadRows(added.id).map(row => row.release),
          [1],
        )
      },
    )
  })

test('parts covered by different downloads are each linked to their own', async () => {
  await sendTogether(
    {
      tracked: [torrent({ scope: [COUR_1] }), nzb({ category: 'sonarr-anime' })],
      results: season(),
      ask: bothCours([0, 1], 'usenet'),
    },
    ({ rows }) => {
      assert.deepEqual(rows, [
        ['show-1', 0, 'existing', ['torrent']],
        ['show-1', 1, 'existing', ['usenet']],
      ])
      assert.deepEqual(
        downloadRecords().map(record => downloadRows(record.id).map(row => row.release)),
        [[0], [1]],
      )
    },
  )
})

const FOUR_K_KEY = 'Sonarr@uhd4k:item9'
const inBothInstances = () =>
  [
    ...season(),
    resultFixture([cour(1), cour(2)], {
      key: 'show-4k',
      library_key: FOUR_K_KEY,
      instance: 'uhd4k',
      instance_name: 'Sonarr 4K',
    }),
  ] as unknown as ResultItem[]
const cour2OfBoth = ['show-1', 'show-4k'].map(key => ({ key, release: 1, protocol: 'torrent' as const }))
const followed = () => downloadRecords()[0].library?.map(({ key, part }) => [key, part])

test('a covered part is linked though the same part of another library instance is in the plan', async () => {
  await sendTogether({ tracked: [sentForCour1()], results: inBothInstances(), ask: cour2OfBoth }, () => {
    const [{ id }] = downloadRecords()
    assert.deepEqual(
      downloadRows(id).map(row => [row.key, row.release]),
      [
        ['show-1', 0],
        ['show-1', 1],
      ],
    )
    assert.deepEqual(followed(), [
      [LIBRARY_KEY, 'Cour 1'],
      [LIBRARY_KEY, 'Cour 2'],
    ])
  })
})

test('files added to a torrent are followed only in the library instance it is filed under', async () => {
  const tracked = [sentForCour1({ scope: [COUR_1] })]
  await sendTogether({ tracked, results: inBothInstances(), ask: cour2OfBoth }, ({ memory }) => {
    assert.equal(memory.torrent.submitted.length, 1)
    assert.deepEqual(followed(), [
      [LIBRARY_KEY, 'Cour 1'],
      [LIBRARY_KEY, 'Cour 2'],
    ])
  })
})

const uhd = {
  id: 'uhd4k',
  kind: 'sonarr' as const,
  name: 'Sonarr 4K',
  url: 'http://sonarr4k.test',
  key: 'key',
  category: 'sonarr-4k',
  sabnzbd_category: 'sonarr-4k',
  scope: { anime_only: false, include_tags: [], exclude_tags: [], root_folders: [] },
}

async function reviewOfBoth(
  ask: { key: string; release: number; protocol: DownloadProtocol }[],
  {
    tracked = [],
    instance = {},
    config: settings,
    inQbittorrent,
  }: {
    tracked?: NewDownloadRecord[]
    instance?: Partial<typeof uhd>
    config?: Partial<Config>
    inQbittorrent?: SelectableFile[]
  } = {},
) {
  const restore = installRouter({ calls: [], animetosho: () => animetoshoMatch() })
  try {
    const config = baseConfig({
      sonarr_url: 'http://sonarr.test',
      sonarr_key: 'key',
      arr_instances: [{ ...uhd, ...instance }],
      ...settings,
    })
    for (const record of tracked) addDownloadRecord(record)
    const holds = (protocol: DownloadProtocol) => tracked.some(record => record.protocol === protocol)
    const { clients } = memoryDownloadClients({
      config,
      torrent: {
        jobs: new Map(holds('torrent') ? [[HASH, running]] : []),
        ...(inQbittorrent ? { files: new Map([[HASH, inQbittorrent]]) } : {}),
      },
      usenet: { jobs: new Map(holds('usenet') ? [['nzo-old', running]] : []) },
    })
    const { review } = await buildDownloadPlan(config, ask, { kind: 'bulk', results: inBothInstances(), clients })
    return {
      units: review.units.map(unit => [
        unit.protocol,
        unit.category,
        unit.selections.map(row => row.key),
        ...(unit.status === 'existing' ? [`in ${unit.existing_protocol}`] : []),
      ]),
      blocked: review.blocked.map(row => [row.key, row.code, row.reason]),
    }
  } finally {
    restore()
  }
}

const HELD_ONCE =
  'qBittorrent holds a torrent once, under one category, so only one Sonarr or Radarr instance imports it.'
const OVER_USENET = 'You can also download this release over Usenet.'
const goesTo = (one: string, other: string) => `${HELD_ONCE} This one goes to ${one}, not to ${other}. ${OVER_USENET}`
const removedInstance = `${HELD_ONCE} This one was sent for an instance that is no longer in the settings, under the category sonarr-4k. Remove it from qBittorrent, then send this release again. ${OVER_USENET}`

test('a torrent asked for in two library instances is blocked for the second, which would not import it', async () => {
  assert.deepEqual(await reviewOfBoth(cour2OfBoth), {
    units: [['torrent', 'sonarr-anime', ['show-1']]],
    blocked: [['show-4k', 'other_instance', goesTo('Sonarr', 'Sonarr 4K')]],
  })
  assert.deepEqual(await reviewOfBoth([...cour2OfBoth].reverse()), {
    units: [['torrent', 'sonarr-4k', ['show-4k']]],
    blocked: [['show-1', 'other_instance', goesTo('Sonarr 4K', 'Sonarr')]],
  })
})

test('a torrent already sent for one library instance is blocked for another, with or without the files it asks for', async () => {
  for (const scope of [undefined, [COUR_1]])
    assert.deepEqual(await reviewOfBoth([cour2OfBoth[1]], { tracked: [sentForCour1({ scope })] }), {
      units: [],
      blocked: [['show-4k', 'other_instance', goesTo('Sonarr', 'Sonarr 4K')]],
    })
})

test('a torrent recorded before library targets were stored is taken to be for the instance of its result key, or the primary one', async () => {
  const bySonarr = goesTo('Sonarr', 'Sonarr 4K')
  for (const [record, reason] of [
    [{ rows: [{ key: 'Sonarr:123:1:Group', release: 0 }] }, bySonarr],
    [{ category: '', rows: [{ key: `torrent:${HASH}`, release: 0 }] }, bySonarr],
    [{ category: '' }, bySonarr],
    [
      { category: 'radarr-anime', rows: [{ key: 'Radarr:123:0:Group', release: 0 }] },
      `${HELD_ONCE} This one was sent for an instance that is no longer in the settings, under the category radarr-anime. Remove it from qBittorrent, then send this release again. ${OVER_USENET}`,
    ],
  ] as const) {
    const tracked = [torrent(record as Partial<NewDownloadRecord>)]
    assert.deepEqual(await reviewOfBoth([cour2OfBoth[1]], { tracked }), {
      units: [],
      blocked: [['show-4k', 'other_instance', reason]],
    })
  }
  const asked = await reviewOfBoth([cour2OfBoth[0]], { tracked: [torrent({ category: '' })] })
  assert.deepEqual(asked, { units: [['torrent', 'sonarr-anime', ['show-1'], 'in torrent']], blocked: [] })
  const shared = await reviewOfBoth([cour2OfBoth[1]], {
    tracked: [torrent({ category: '' })],
    instance: { category: 'sonarr-anime' },
  })
  assert.deepEqual(shared, { units: [['torrent', 'sonarr-anime', ['show-4k'], 'in torrent']], blocked: [] })
})

const sentFor4k = (record: Partial<NewDownloadRecord> = {}) =>
  sentForCour1({ category: 'sonarr-4k', library: [target('Cour 1', FOUR_K_KEY)], ...record })

test('a torrent sent for an instance no longer in the settings is blocked with what to do about it', async () => {
  const tracked = [sentFor4k()]
  const [forPrimary] = cour2OfBoth
  assert.deepEqual(await reviewOfBoth([forPrimary], { tracked, config: { arr_instances: [] } }), {
    units: [],
    blocked: [['show-1', 'other_instance', removedInstance]],
  })
  const elsewhere = [sentFor4k({ endpoint: 'http://old-qb.test' })]
  const { blocked } = await reviewOfBoth([forPrimary], { tracked: elsewhere, config: { arr_instances: [] } })
  assert.deepEqual(blocked, [
    [
      'show-1',
      'other_instance',
      removedInstance.replace(
        OVER_USENET,
        `It was added through another qBittorrent address, so set that address again first. ${OVER_USENET}`,
      ),
    ],
  ])
  const addedAgain = await reviewOfBoth([forPrimary], { tracked, instance: { id: 'another', name: 'Sonarr UHD' } })
  assert.deepEqual(addedAgain.blocked, [['show-1', 'other_instance', goesTo('Sonarr UHD', 'Sonarr')]])
  const withoutKey = await reviewOfBoth([forPrimary], { tracked, instance: { key: '' } })
  assert.deepEqual(withoutKey.blocked, [['show-1', 'other_instance', goesTo('Sonarr 4K', 'Sonarr')]])
  const removed = { tracked, results: season(), ask: { cour: 2, protocol: 'torrent' }, absent: true } as const
  assert.deepEqual(await answer(removed), ['new'], 'Removing it from qBittorrent opens the way')
})

test('a download of another library instance does not stop a release going to the other client', async () => {
  const fourK = (protocol: DownloadProtocol) => [{ ...cour2OfBoth[1], protocol }]
  const forPrimary = nzb({ library: [target('Cour 1')] })
  for (const tracked of [[sentForCour1()], [forPrimary], [sentForCour1(), forPrimary]])
    assert.deepEqual(await reviewOfBoth(fourK('usenet'), { tracked }), {
      units: [['usenet', 'sonarr-4k', ['show-4k']]],
      blocked: [],
    })
  const elsewhere = { tracked: [sentForCour1({ endpoint: 'http://old-qb.test' })], inQbittorrent: ALL_ON }
  assert.deepEqual(await reviewOfBoth(fourK('torrent'), elsewhere), {
    units: [],
    blocked: [['show-4k', 'other_instance', goesTo('Sonarr', 'Sonarr 4K')]],
  })
  const overUsenet = [{ ...cour2OfBoth[0], protocol: 'usenet' as const }, ...fourK('usenet')]
  for (const ask of [overUsenet, [...overUsenet].reverse()]) {
    const { units, blocked } = await reviewOfBoth(ask, elsewhere)
    assert.deepEqual(
      units.sort((left, right) => String(left[1]).localeCompare(String(right[1]))),
      [
        ['usenet', 'sonarr-4k', ['show-4k']],
        ['usenet', 'sonarr-anime', ['show-1'], 'in torrent'],
      ],
    )
    assert.deepEqual(blocked, [])
  }
  assert.deepEqual(await reviewOfBoth(fourK('torrent'), { tracked: [forPrimary] }), {
    units: [['torrent', 'sonarr-4k', ['show-4k']]],
    blocked: [],
  })
  const own = nzb({ category: 'sonarr-4k', library: [target('Cour 2', FOUR_K_KEY)] })
  for (const protocol of ['torrent', 'usenet'] as const)
    assert.deepEqual(await reviewOfBoth(fourK(protocol), { tracked: [sentForCour1(), own] }), {
      units: [[protocol, 'sonarr-4k', ['show-4k'], 'in usenet']],
      blocked: [],
    })
})

test('one review sends a release to one library instance as a torrent and to the other over Usenet', async () => {
  const [primary, fourK] = cour2OfBoth
  const ask = [primary, { ...fourK, protocol: 'usenet' as const }]
  assert.deepEqual(await reviewOfBoth(ask), {
    units: [
      ['torrent', 'sonarr-anime', ['show-1']],
      ['usenet', 'sonarr-4k', ['show-4k']],
    ],
    blocked: [],
  })
  const sharing = await reviewOfBoth(ask, { instance: { category: 'sonarr-anime' } })
  assert.deepEqual(
    sharing.blocked.map(([key, code]) => [key, code]),
    [
      ['show-1', 'conflict'],
      ['show-4k', 'conflict'],
    ],
    'Both instances import the torrent',
  )
})

test('an NZB covers only its own instance among those that share a torrent category', async () => {
  const { units, blocked } = await reviewOfBoth(cour2OfBoth, {
    tracked: [nzb({ library: [target('Cour 1')] })],
    instance: { category: 'sonarr-anime' },
  })
  assert.deepEqual(units, [
    ['torrent', 'sonarr-anime', ['show-1'], 'in usenet'],
    ['torrent', 'sonarr-anime', ['show-4k']],
  ])
  assert.deepEqual(blocked, [])
})

test('two library instances that watch one category share a torrent', async () => {
  const { units, blocked } = await reviewOfBoth(cour2OfBoth, { instance: { category: 'sonarr-anime' } })
  assert.deepEqual(units, [['torrent', 'sonarr-anime', ['show-1', 'show-4k']]])
  assert.deepEqual(blocked, [])
})

test('a torrent two library instances share is followed in both, sent for them together or one after the other', async () => {
  const sharing = { arr_instances: [{ ...uhd, category: 'sonarr-anime' }] }
  const inBoth = [
    [LIBRARY_KEY, 'Cour 2'],
    [FOUR_K_KEY, 'Cour 2'],
  ]
  await sendTogether({ results: inBothInstances(), ask: cour2OfBoth, config: sharing }, ({ memory }) => {
    assert.equal(memory.torrent.submitted.length, 1)
    assert.deepEqual(followed(), inBoth)
  })
  const tracked = [torrent({ rows: [{ key: 'show-1', release: 1 }], library: [target('Cour 2')] })]
  await sendTogether({ tracked, results: inBothInstances(), ask: [cour2OfBoth[1]], config: sharing }, ({ memory }) => {
    assert.equal(memory.torrent.submitted.length, 0)
    assert.deepEqual(followed(), inBoth)
    assert.deepEqual(
      downloadRows(downloadRecords()[0].id).map(row => row.key),
      ['show-1', 'show-4k'],
    )
  })
})

test('two library instances each get their own NZB of one release', async () => {
  const { units, blocked } = await reviewOfBoth(cour2OfBoth.map(row => ({ ...row, protocol: 'usenet' as const })))
  assert.deepEqual(units, [
    ['usenet', 'sonarr-anime', ['show-1']],
    ['usenet', 'sonarr-4k', ['show-4k']],
  ])
  assert.deepEqual(blocked, [])
})

test('a torrent asked for in two library instances is sent, shown and followed only for the one it is filed under', async () => {
  const results = inBothInstances()
  await sendTogether({ results, ask: cour2OfBoth, config: { arr_instances: [uhd] } }, ({ rows, memory }) => {
    assert.equal(memory.torrent.submitted.length, 1)
    assert.deepEqual(rows, [
      ['show-1', 1, 'added', ['torrent']],
      ['show-4k', 1, 'failed', ['torrent']],
    ])
    const [record] = downloadRecords()
    assert.equal(record.category, 'sonarr-anime')
    assert.deepEqual(followed(), [[LIBRARY_KEY, 'Cour 2']])
    assert.deepEqual(
      downloadRows(record.id).map(row => row.key),
      ['show-1'],
    )

    setDownloadPhase(record.id, 'complete')
    const imported = resultFixture([cour(1), cour(2, { ownership: 'named' })], { library_key: LIBRARY_KEY })
    settleImports([imported, results[1]] as unknown as ResultItem[])
    assert.equal(downloadRecords()[0].import?.state, 'imported')
  })
})
