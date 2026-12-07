// Bulk submission sends units concurrently: torrent and Usenet streams side by side, each within its client's limit,
// with every unit's ownership intent durable before its send and its native IDs durable after acceptance.
// Runs inside the shared temp DATA_DIR (tests/run-tests.mjs) or standalone with DATA_DIR set.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { downloadClients } from '../server/download-clients.js'
import type { DownloadClientAdapter, DownloadClients } from '../server/download-client-types.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { consumePlan } from '../server/download-plans.js'
import { acceptDownloadPlan, receiptFromJob, SUBMISSION_LIMITS } from '../server/download-submit.js'
import { downloadJobs } from '../server/download-jobs.js'
import { DATA_DIR } from '../server/paths.js'
import type { ResultItem } from '../server/types.js'
import type { DownloadProtocol } from '../shared/download-contracts.js'
import {
  animetoshoMatch,
  baseConfig,
  installRouter,
  releaseFixture,
  resultFixture,
  type RouterState,
} from './support/download-fixtures.js'

const torrentHash = (index: number) => `${'c'.repeat(38)}${index.toString(16).padStart(2, '0')}`
const usenetHash = (index: number) => `${'d'.repeat(38)}${index.toString(16).padStart(2, '0')}`
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** A hash indexer that knows every source asked about, so each Usenet row resolves to its own NZB. */
const toshoForAnyHash: typeof fetch = async input => {
  const url = String(input)
  if (url.includes('animetosho.net/json')) return animetoshoMatch(new URL(url).searchParams.get('hash') || '')
  if (url.includes('animetosho.net/nzb/'))
    return new Response(
      '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="test@example.test" date="1700000000" subject="Show - 01.mkv"><groups><group>alt.binaries.anime</group></groups><segments><segment bytes="1000" number="1">show-part-1@example.test</segment></segments></file></nzb>',
      { headers: { 'content-type': 'application/x-nzb' } },
    )
  throw new Error(`unexpected hash indexer request: ${url}`)
}

/** One library season per source: `t-<n>` sent as a torrent, `u-<n>` through Usenet. */
function batch(torrents: number, usenet: number) {
  const season = (key: string, hash: string) =>
    resultFixture(
      [
        releaseFixture({
          info_hashes: [hash],
          torrent_files: [{ hash, files: [{ name: 'Show - 01.mkv', length: 1_000_000 }] }],
        }),
      ],
      { key },
    )
  const results = [
    ...Array.from({ length: torrents }, (_, index) => season(`t-${index}`, torrentHash(index))),
    ...Array.from({ length: usenet }, (_, index) => season(`u-${index}`, usenetHash(index))),
  ] as unknown as ResultItem[]
  const rows = [
    ...Array.from({ length: torrents }, (_, index) => ({
      key: `t-${index}`,
      release: 0,
      protocol: 'torrent' as const,
    })),
    ...Array.from({ length: usenet }, (_, index) => ({ key: `u-${index}`, release: 0, protocol: 'usenet' as const })),
  ]
  return { results, rows }
}

/** The acquisition ledger as written on disk, which is what a crash leaves behind. */
function ledgerOnDisk(): { source_hash: string; state: string }[] {
  const path = join(DATA_DIR, 'owned_downloads.json')
  return fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, 'utf8')).records : []
}

interface FakeSend {
  /** How long the client takes before it answers. */
  takes?: (key: string) => number
  /** Answers with this error instead of accepting. */
  refuses?: (key: string) => Error | undefined
  /** Called just before the client reports acceptance. */
  beforeAccepting?: (key: string) => void
}

/**
 * The real adapters with a fake `submit` that records how many sends each client holds at once, and checks on disk
 * that the unit's intent is durable before it is sent and its native ID once it is accepted.
 */
function recordingClients(real: DownloadClients, fake: FakeSend = {}) {
  const active: Record<DownloadProtocol, number> = { torrent: 0, usenet: 0 }
  const peak: Record<DownloadProtocol, number> = { torrent: 0, usenet: 0 }
  const started: string[] = []
  const problems: string[] = []
  let overlapped = false
  const wrap = (adapter: DownloadClientAdapter): DownloadClientAdapter => ({
    ...adapter,
    async submit(unit, ownership) {
      const key = unit.selections[0].key
      const hash = unit.source_hash.toLowerCase()
      started.push(key)
      if (!ledgerOnDisk().some(record => record.source_hash === hash && record.state === 'acceptance_unknown'))
        problems.push(`${key} was sent before its intent was on disk`)
      active[adapter.protocol]++
      peak[adapter.protocol] = Math.max(peak[adapter.protocol], active[adapter.protocol])
      if (active.torrent && active.usenet) overlapped = true
      try {
        await delay(fake.takes?.(key) ?? 20)
        const refusal = fake.refuses?.(key)
        if (refusal) throw refusal
        const nativeId = adapter.protocol === 'torrent' ? hash : `nzo-${key}`
        fake.beforeAccepting?.(key)
        ownership.accepted([nativeId])
        if (!ledgerOnDisk().some(record => record.source_hash === hash && record.state === 'accepted'))
          problems.push(`${key} was accepted but its native ID was not on disk`)
        return nativeId
      } finally {
        active[adapter.protocol]--
      }
    },
  })
  return {
    clients: { torrent: wrap(real.torrent), usenet: wrap(real.usenet) },
    peak,
    started,
    problems,
    overlapped: () => overlapped,
  }
}

async function accept(torrents: number, usenet: number, fake?: FakeSend) {
  const config = baseConfig()
  const { results, rows } = batch(torrents, usenet)
  const built = await buildDownloadPlan(config, rows, { kind: 'bulk', results, clients: downloadClients(config) })
  assert.ok('review' in built)
  const recording = recordingClients(downloadClients(config), fake)
  const { job, completion } = await acceptDownloadPlan(
    config,
    consumePlan(built.plan.id)!,
    { disk_space: true, whole_source: true },
    results,
    recording.clients,
  )
  return { job, completion, recording }
}

test('a mixed batch sends torrents and Usenet sources side by side, each within its client limit', async () => {
  const cleanup = installRouter({ calls: [] }, { fetch: toshoForAnyHash })
  try {
    const { job, completion, recording } = await accept(9, 5)
    const result = await completion
    assert.deepEqual(recording.problems, [])
    assert.equal(recording.peak.torrent, SUBMISSION_LIMITS.torrent)
    assert.equal(recording.peak.usenet, SUBMISSION_LIMITS.usenet)
    assert.ok(SUBMISSION_LIMITS.torrent >= 3 && SUBMISSION_LIMITS.torrent <= 4)
    assert.ok(SUBMISSION_LIMITS.usenet >= 2 && SUBMISSION_LIMITS.usenet <= 3)
    assert.equal(recording.overlapped(), true)
    assert.equal(result.count, 14)
    assert.deepEqual(downloadJobs.get(job.id)!.failures, [])
  } finally {
    cleanup()
  }
})

test('a storage error stops further sends, and the sends already running settle and are reported', async () => {
  const cleanup = installRouter({ calls: [] }, { fetch: toshoForAnyHash })
  const write = fs.writeFileSync
  let failNextLedgerWrite = false
  try {
    fs.writeFileSync = ((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
      if (failNextLedgerWrite && String(path).endsWith('owned_downloads.json.tmp')) {
        failNextLedgerWrite = false
        throw new Error('ledger disk full')
      }
      return Reflect.apply(write, fs, [path, ...args])
    }) as typeof fs.writeFileSync
    syncBuiltinESMExports()
    // t-0 is accepted first and its native ID cannot be written; every other send is still running then.
    const { job, completion, recording } = await accept(7, 4, {
      takes: key => (key === 't-0' ? 5 : 40),
      beforeAccepting: key => {
        if (key === 't-0') failNextLedgerWrite = true
      },
    })
    await assert.rejects(completion, /ledger disk full/)
    assert.deepEqual([...recording.started].sort(), ['t-0', 't-1', 't-2', 't-3', 'u-0', 'u-1'])
    const finished = downloadJobs.get(job.id)!
    assert.equal(finished.finished, true)
    assert.deepEqual(
      finished.added.map(unit => unit.selections[0].key),
      ['t-1', 't-2', 't-3', 'u-0', 'u-1'],
    )
    assert.deepEqual(
      finished.failures.map(failure => [failure.selections[0].key, failure.code]),
      [
        ['t-0', 'storage'],
        ['t-4', 'unsettled'],
        ['t-5', 'unsettled'],
        ['t-6', 'unsettled'],
        ['u-2', 'unsettled'],
        ['u-3', 'unsettled'],
      ],
    )
  } finally {
    fs.writeFileSync = write
    syncBuiltinESMExports()
    cleanup()
  }
})

test('outcomes, the receipt and row results read as a one-at-a-time submission would, whatever order sends settle in', async () => {
  const cleanup = installRouter({ calls: [] }, { fetch: toshoForAnyHash })
  try {
    // Later units answer first, and two are refused.
    const order = ['t-0', 't-1', 't-2', 't-3', 't-4', 'u-0', 'u-1', 'u-2']
    const { job, completion } = await accept(5, 3, {
      takes: key => 5 + 10 * (order.length - order.indexOf(key)),
      refuses: key => (key === 't-1' || key === 'u-0' ? new Error(`${key} refused`) : undefined),
    })
    const result = await completion
    const finished = downloadJobs.get(job.id)!
    assert.deepEqual(
      finished.added.map(unit => unit.selections[0].key),
      ['t-0', 't-2', 't-3', 't-4', 'u-1', 'u-2'],
    )
    assert.deepEqual(
      finished.failures.map(failure => failure.selections[0].key),
      ['t-1', 'u-0'],
    )
    assert.deepEqual(
      result.rows.map(row => [row.key, row.status]),
      [
        ['t-0', 'added'],
        ['t-2', 'added'],
        ['t-3', 'added'],
        ['t-4', 'added'],
        ['u-1', 'added'],
        ['u-2', 'added'],
        ['t-1', 'failed'],
        ['u-0', 'failed'],
      ],
    )
    const receipt = receiptFromJob(finished)
    assert.ok('ok' in receipt)
    assert.equal(receipt.source_hash, torrentHash(0))
    assert.deepEqual(
      receipt.failures?.map(failure => failure.selections[0].key),
      ['t-1', 'u-0'],
    )
  } finally {
    cleanup()
  }
})

test('scoped magnets wait for their metadata side by side, never more of them than the torrent limit', async () => {
  const state: RouterState = {
    calls: [],
    qbFiles: [
      { name: 'Show - 01.mkv', index: 0, size: 1_000_000 },
      { name: 'Show - Extra.mkv', index: 1, size: 1_000 },
    ],
  }
  const cleanup = installRouter(state)
  const router = globalThis.fetch
  // A magnet's file list stays empty for its first two polls, as while qBittorrent fetches the metadata.
  const polls = new Map<string, number>()
  const waiting = new Set<string>()
  let peak = 0
  try {
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/torrents/add')) {
        const hash = new URLSearchParams(String(init?.body)).get('urls')?.match(/btih:([a-f0-9]{40})/)?.[1]
        if (hash) waiting.add(hash)
        peak = Math.max(peak, waiting.size)
      }
      if (url.includes('/torrents/files?hash=')) {
        const hash = new URL(url).searchParams.get('hash')!
        const poll = (polls.get(hash) ?? 0) + 1
        polls.set(hash, poll)
        if (poll <= 2) return Response.json([])
        waiting.delete(hash)
      }
      return router(input, init)
    }
    const config = baseConfig()
    const results = Array.from({ length: 6 }, (_, index) =>
      resultFixture(
        [
          releaseFixture({
            info_hashes: [torrentHash(index)],
            selected_files: ['Show - 01.mkv'],
            torrent_files: [
              {
                hash: torrentHash(index),
                files: [
                  { name: 'Show - 01.mkv', length: 1_000_000 },
                  { name: 'Show - Extra.mkv', length: 1_000 },
                ],
              },
            ],
          }),
        ],
        { key: `t-${index}` },
      ),
    ) as unknown as ResultItem[]
    const rows = results.map(result => ({ key: result.key, release: 0, protocol: 'torrent' as const }))
    const built = await buildDownloadPlan(config, rows, { kind: 'bulk', results, clients: downloadClients(config) })
    assert.ok('review' in built)
    const { completion } = await acceptDownloadPlan(
      config,
      consumePlan(built.plan.id)!,
      undefined,
      results,
      downloadClients(config),
    )
    const result = await completion
    assert.deepEqual(result.failures, [])
    assert.equal(result.count, 6)
    assert.equal(peak, SUBMISSION_LIMITS.torrent)
    // Each torrent had only its other file switched off.
    assert.equal(state.qbFilePriorities?.length, 6)
  } finally {
    globalThis.fetch = router
    cleanup()
  }
})
