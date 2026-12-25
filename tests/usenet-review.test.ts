import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { loadConfig, saveConfig } from '../server/config.js'
import { saveSettings } from '../server/config-service.js'
import { consumePlan } from '../server/download-plans.js'
import { downloadClients } from '../server/download-clients.js'
import { buildDownloadPlan, parseSelections } from '../server/download-preflight.js'
import { downloadRoutes } from '../server/download-routes.js'
import { settleImports } from '../server/import-follow.js'
import { downloadRecords, markDownloadRemoved, resetOwnedRuntime, setDownloadPhase } from '../server/download-store.js'
import { acceptDownloadPlan, type PlanRejected } from '../server/download-submit.js'
import { CONFIG_FILE, DATA_DIR, ENCRYPTED_SECRETS_FILE, SECRETS_KEY_FILE } from '../server/paths.js'
import { prowlarrIndexers } from '../server/prowlarr.js'
import { routeTable } from '../server/router.js'
import { createScanCoordinator } from '../server/scan-coordinator.js'
import { seedResults } from './support/results.js'
import { filesSourceId, type SourceFile } from '../server/source-files.js'
import type { Config, PrivateSource, ReleaseCandidate, ResultItem } from '../server/types.js'
import { resolveUsenetHash } from '../server/usenet.js'
import { resolveUsenetCopies, usenetAvailability, type CopyIntent } from '../server/usenet-copies.js'
import { awaitsCheck } from '../frontend/src/send-routes.js'
import { chosenSearchCandidate, prowlarrIndexerUsage, searchSnapshot, searchSource } from '../server/usenet-search.js'
import { candidateEntryId } from '../server/usenet-search-terms.js'
import type { LookupPacing } from '../server/usenet-scheduler.js'
import type { DownloadSelection, ReviewKind } from '../shared/download-contracts.js'
import { releaseOwnership } from '../shared/release-ownership.js'
import type { UsenetAvailabilityResponse, UsenetAvailabilityResult } from '../shared/usenet-contracts.js'
import {
  animetoshoMatch,
  baseConfig,
  fakeAnimeTosho,
  HASH,
  installRouter,
  purgeTestDataDir,
  releaseFixture,
  resultFixture,
  SAB,
  type RouterState,
} from './support/download-fixtures.js'
import type { TestUsenetRuntime } from './support/usenet-runtime.js'
import { assessTitle } from './support/assessment.js'
import { seadexEntry } from './support/seadex-entry.js'
import { DEFAULT_ASSESSMENT } from '../server/assessment.js'
import { seriesEpisodes } from '../server/library.js'
import { usenetSearchJournalFile } from '../server/usenet-search-store.js'

const PROWLARR = 'http://prowlarr-review.test:9696'
const KEY = 'prowlarr-review-key-71f0'
const DOWNLOAD_HOST = 'https://dl.geek-review.test'
const AMENZB = 'https://amenzb-review.test'
const AMENZB_KEY = 'amenzb-review-key-5d2c'
const INDEXER_SECRET = 'indexer-secret-93ab'
const GEEK = { id: 2, name: 'Geek', protocol: 'usenet', privacy: 'private', enable: true }
const OVERHEAD = 1.031
const SIZES = [1_512_345_678, 1_398_765_432, 1_287_654_321]
const TOTAL = SIZES.reduce((sum, size) => sum + size, 0)

function show(tag: string): PrivateSource {
  const files = SIZES.map((length, index) => ({ name: `[Vault] ${tag} - 0${index + 1} (BD 1080p).mkv`, length }))
  return { id: filesSourceId(files), files }
}

function privateRow(tag: string, overrides: Record<string, unknown> = {}): ResultItem {
  const release = releaseFixture({
    releaseGroup: 'Vault',
    tracker: 'AB',
    torrent_available: false,
    info_hashes: [],
    torrent_files: undefined,
    private_sources: [show(tag)],
    size: TOTAL,
    part: '',
    ...overrides,
  })
  return resultFixture([release], { key: tag.toLowerCase(), title: tag }) as unknown as ResultItem
}

function publicRow(tag: string, hash: string, key = tag.toLowerCase()): ResultItem {
  const release = releaseFixture({
    releaseGroup: 'Vault',
    info_hashes: [hash],
    torrent_files: [{ hash, files: show(tag).files }],
    size: TOTAL,
    part: '',
  })
  return resultFixture([release], { key, title: tag }) as unknown as ResultItem
}

const row = (tag: string) => ({ key: tag.toLowerCase(), release: 0 })

function config(overrides: Partial<Config> = {}): Config {
  return baseConfig({
    tracker_mode: 'private',
    download_mode: 'usenet_only',
    prowlarr_enabled: true,
    prowlarr_url: PROWLARR,
    prowlarr_key: KEY,
    ...overrides,
  })
}

interface Posted {
  subject: string
  segments: number[]
}

function nzb(files: Posted[]) {
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  const body = files
    .map((file, index) => {
      const segments = file.segments
        .map((bytes, part) => `<segment bytes="${bytes}" number="${part + 1}">${index}.${part}@test</segment>`)
        .join('')
      return `<file poster="p@test" date="1700000000" subject="${escape(file.subject)}"><groups><group>alt.binaries.test</group></groups><segments>${segments}</segments></file>`
    })
    .join('')
  return new TextEncoder().encode(`<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${body}</nzb>`)
}

function segments(length: number): number[] {
  const total = Math.round(length * OVERHEAD)
  const part = Math.floor(total / 3)
  return [part, part, total - 2 * part]
}

const stated = (file: SourceFile): Posted => ({
  subject: `"${file.name}" yEnc (1/3) ${file.length}`,
  segments: segments(file.length),
})
const named = (file: SourceFile): Posted => ({ subject: `"${file.name}" yEnc (1/3)`, segments: segments(file.length) })
const obfuscated = (file: SourceFile, index: number): Posted => ({
  subject: `"${((index + 1) * 0x9e3779b1).toString(16)}" yEnc (1/3)`,
  segments: segments(file.length),
})

const exactNzb = (tag: string) => nzb(show(tag).files.map(stated))
const nearExactNzb = (tag: string) => nzb(show(tag).files.map(named))
const probableNzb = (tag: string) => nzb(show(tag).files.map(obfuscated))
const SIZE_ONLY_NZB = nzb(
  [1, 2, 3].map(part => ({
    subject: `"8f1c2e7a.part0${part}.rar" yEnc (1/3)`,
    segments: segments(Math.ceil(TOTAL / 3)),
  })),
)
const OTHER_NZB = nzb(
  SIZES.map((length, index) => stated({ name: `[Other] Show - 0${index + 1} (720p).mkv`, length: length >> 1 })),
)

type Nzb = ReturnType<typeof nzb>

const text = (bytes: Nzb) => new TextDecoder().decode(bytes)

interface Post {
  title: string
  link: string
  size: number
}

interface Fake {
  calls: URL[]
  indexers: unknown[]
  posts: Record<string, Post[]>
  bodies: Record<string, Nzb>
  beforeNzb: () => Promise<void>
  redirect: boolean
  animetosho: (hash: string) => Response | Promise<Response>
  hashLookups: string[]
  sent: { nzb: string; name: string; category: string }[]
  router: RouterState
}

const escapeXml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const pageOf = (link: string) => `https://indexer2.test/details/${link}`
const entryOf = (link: string) => candidateEntryId(2, pageOf(link))

function feed(indexerId: number, posts: Post[]): Response {
  const items = posts.map(post => {
    const proxy = escapeXml(
      `http://localhost:9696/${indexerId}/download?${new URLSearchParams({ apikey: KEY, link: post.link, file: post.title })}`,
    )
    return [
      `<item><title>${escapeXml(post.title)}</title><guid>${pageOf(post.link)}</guid>`,
      `<comments>${escapeXml(`${pageOf(post.link)}?apikey=${INDEXER_SECRET}`)}</comments><link>${proxy}</link>`,
      `<enclosure url="${proxy}" type="application/x-nzb" />`,
      `<newznab:attr name="size" value="${Math.round(TOTAL * post.size)}" /></item>`,
    ].join('')
  })
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>Prowlarr</title>${items.join('')}</channel></rss>`,
    { headers: { 'content-type': 'application/rss+xml' } },
  )
}

const amenzbMatch = (hash: string) =>
  new Response(
    `<rss xmlns:newznab="http://newznab.in/xmlns/newznab/"><channel><item><newznab:attr name="guid" value="entry-123"/><title>Show</title><enclosure url="${AMENZB}/api?t=get&amp;id=entry-123&amp;apikey=${AMENZB_KEY}" length="100" type="application/x-nzb"/><newznab:attr name="infohash" value="${hash}"/></item></channel></rss>`,
    { headers: { 'content-type': 'application/xml' } },
  )

let usenet: TestUsenetRuntime

async function relist(): Promise<void> {
  await prowlarrIndexers({ baseUrl: PROWLARR, apiKey: KEY }, undefined, true)
}

function setup(t: TestContext, searchPacing: Partial<LookupPacing> = {}): Fake {
  const router: RouterState = { calls: [], sabQueue: [] }
  const fake: Fake = {
    calls: [],
    indexers: [GEEK],
    posts: {},
    bodies: {},
    beforeNzb: async () => {},
    redirect: false,
    animetosho: () => new Response('gone', { status: 404 }),
    hashLookups: [],
    sent: [],
    router,
  }
  const sendNzb = async (link: string) => {
    await fake.beforeNzb()
    return new Response(fake.bodies[link] ?? exactNzb(link))
  }
  const tosho = fakeAnimeTosho(router)
  const indexers = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    if (url.origin === PROWLARR) {
      fake.calls.push(url)
      if (headers.get('x-api-key') !== KEY) return new Response('unauthorized', { status: 401 })
      if (url.pathname === '/api/v1/indexer') return Response.json(fake.indexers)
      const search = url.pathname.match(/^\/(\d+)\/api$/)
      if (search) {
        const tag = (url.searchParams.get('q') ?? '').replace(/^Vault /, '')
        const posts = fake.posts[tag] ?? [{ title: `[Vault] ${tag} (BD 1080p)`, link: tag, size: 1.08 }]
        return feed(Number(search[1]), posts)
      }
      if (/^\/\d+\/download$/.test(url.pathname)) {
        const link = url.searchParams.get('link') ?? ''
        if (!fake.redirect) return sendNzb(link)
        const location = `${DOWNLOAD_HOST}/getnzb?id=${encodeURIComponent(link)}&apikey=${INDEXER_SECRET}`
        return new Response(null, { status: 301, headers: { location } })
      }
      throw new Error(`unexpected Prowlarr request: ${url.pathname}`)
    }
    if (url.origin === DOWNLOAD_HOST) {
      fake.calls.push(url)
      // The indexer must never receive the Prowlarr API key.
      if (headers.get('x-api-key')) return new Response('leaked', { status: 400 })
      return sendNzb(url.searchParams.get('id') ?? '')
    }
    if (url.href.includes('animetosho.net/json')) {
      fake.hashLookups.push('animetosho')
      return fake.animetosho(url.searchParams.get('hash') ?? '')
    }
    if (url.origin === AMENZB) {
      fake.hashLookups.push('amenzb')
      return amenzbMatch(HASH)
    }
    return tosho(input, init)
  }
  const restoreRouter = installRouter(router, { fetch: indexers, pacing: { search: searchPacing } })
  usenet = restoreRouter.usenet
  const routed = globalThis.fetch
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.origin === SAB && init?.method === 'POST') {
      const form = init.body as FormData
      const job = {
        nzb: await (form.get('name') as Blob).text(),
        name: String(form.get('nzbname')),
        category: String(form.get('cat')),
      }
      fake.sent.push(job)
      const id = `nzo_review_${fake.sent.length}`
      router.sabQueue!.push({
        nzo_id: id,
        status: 'Downloading',
        filename: job.name,
        cat: job.category,
        mb: '4200',
        mbleft: '4000',
        percentage: '5',
      })
      return Response.json({ status: true, nzo_ids: [id] })
    }
    return routed(input, init)
  }
  t.after(restoreRouter)
  return fake
}

const searches = (fake: Fake) =>
  fake.calls.filter(url => /^\/\d+\/api$/.test(url.pathname)).map(url => url.searchParams.get('q'))
const downloads = (fake: Fake) =>
  fake.calls.filter(url => /^\/\d+\/download$/.test(url.pathname)).map(url => url.searchParams.get('link'))
const spent = (fake: Fake) => searches(fake).length + downloads(fake).length

type Work = NonNullable<Parameters<typeof usenetAvailability>[3]>

async function observe(
  settings: Config,
  rows: { key: string; release: number }[],
  results: ResultItem[],
  work: Work = {},
): Promise<UsenetAvailabilityResult[]> {
  let snapshot = await usenetAvailability(settings, rows, results, work)
  const deadline = Date.now() + 10_000
  while (snapshot.some(entry => entry.refreshing)) {
    assert.ok(Date.now() < deadline, 'Usenet availability never settled')
    await nextTurn()
    snapshot = await usenetAvailability(settings, rows, results)
  }
  return snapshot
}

async function accept(
  settings: Config,
  plan: { id: string },
  results: ResultItem[],
  acknowledge: { whole_source?: boolean; disk_space?: boolean } = { disk_space: true },
) {
  const { completion } = await acceptDownloadPlan(
    settings,
    consumePlan(plan.id)!,
    acknowledge,
    results,
    downloadClients(settings),
  )
  return completion
}

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>()
  return { opened: promise, open: () => resolve() }
}

/** Nothing that lets a browser fetch from Prowlarr or from the indexer may appear in what it is sent. */
function assertNoReference(sent: unknown, what: string): void {
  const json = JSON.stringify(sent)
  for (const secret of [KEY, INDEXER_SECRET, 'apikey', 'link=', '/download', new URL(DOWNLOAD_HOST).host])
    assert.ok(!json.includes(secret), `${what} contains ${secret}`)
}

test('a proven match survives a restart, and a bulk review then plans and sends it without asking Prowlarr', async t => {
  const fake = setup(t)
  const results = [privateRow('Alpha'), privateRow('Beta')]
  const rows = [row('Alpha'), row('Beta')]
  const [searched] = await observe(config(), [row('Alpha')], results, { search: [row('Alpha')] })
  assert.deepEqual([searched.aggregate, searched.hashes[0].proof], ['available', 'exact'])
  assert.deepEqual([searches(fake), downloads(fake)], [['Vault Alpha'], ['Alpha']])

  usenet.restart()
  fake.calls.length = 0
  const settings = config()
  const built = await buildDownloadPlan(settings, rows, { kind: 'bulk', results, clients: downloadClients(settings) })
  assert.deepEqual(
    built.review.units.map(unit => [unit.source_hash, unit.status, unit.provider, unit.proof]),
    [[show('Alpha').id, 'new', 'prowlarr', 'exact']],
  )
  assert.deepEqual(built.review.blocked, [
    {
      key: 'beta',
      release: 0,
      code: 'not_searched',
      reason: 'This release has not been searched on Usenet yet. Open the review again, or search it in its details.',
    },
  ])
  assert.equal(built.review.requires_whole_ack, false)

  const outcome = await accept(settings, built.plan, results)
  assert.deepEqual(
    outcome.rows.map(entry => [entry.key, entry.status]),
    [
      ['alpha', 'added'],
      ['beta', 'failed'],
    ],
  )
  assert.equal(fake.sent.length, 1)
  assert.equal(fake.sent[0].nzb, text(exactNzb('Alpha')), 'SABnzbd gets the bytes that were checked')
  assert.equal(fake.sent[0].name, '[Vault] Alpha (BD 1080p)')
  assert.deepEqual(fake.calls, [], 'neither the review nor the submission asked Prowlarr anything')

  const [record] = downloadRecords()
  assert.deepEqual(
    [record.protocol, record.source_hash, record.provider, record.proof, record.entry_id],
    ['usenet', show('Alpha').id, 'prowlarr', 'exact', entryOf('Alpha')],
  )
  const again = await buildDownloadPlan(settings, rows, { kind: 'bulk', results, clients: downloadClients(settings) })
  assert.deepEqual(
    again.review.units.map(unit => [unit.status, unit.existing_record_id]),
    [['existing', record.id]],
  )
  assert.equal(again.review.new_nzbs, 0)
  assert.deepEqual(fake.calls, [])
})

test('each intent spends on a private-tracker source only what the resolver budgets for it', async t => {
  const fake = setup(t)
  const budget: [CopyIntent, number, number][] = [
    ['look', 0, 0],
    ['search', 1, 3],
    ['check', 1, 1],
    ['single_review', 1, 3],
    ['bulk_review', 0, 0],
    ['acceptance', 0, 0],
    ['sweep', 0, 0],
  ]
  for (const [intent, searched, fetched] of budget) {
    const tag = intent.replace(/_(.)/, (_, letter: string) => letter.toUpperCase()).replace(/^./, c => c.toUpperCase())
    fake.posts[tag] = [1, 2, 3, 4].map(index => ({
      title: `[Vault] ${tag} (BD 1080p) v${index}`,
      link: `${tag}-${index}`,
      size: 1.08,
    }))
    for (const post of fake.posts[tag]) fake.bodies[post.link] = OTHER_NZB
    const result = privateRow(tag)
    const request = { release: result.releases[0], result }
    fake.calls.length = 0
    let [copies] = await resolveUsenetCopies(config(), [{ ...request, intent }])
    const deadline = Date.now() + 10_000
    while (copies.hashes.some(copy => copy.refreshing)) {
      assert.ok(Date.now() < deadline, `${intent} never settled`)
      await nextTurn()
      ;[copies] = await resolveUsenetCopies(config(), [{ ...request, intent: 'look' }])
    }
    assert.equal(copies.by, 'file_list')
    assert.deepEqual([searches(fake).length, downloads(fake).length], [searched, fetched], intent)
  }
})

test('a near-exact NZB is planned without a confirmation and labelled on the unit and in the ledger', async t => {
  const fake = setup(t)
  fake.bodies.Alpha = nearExactNzb('Alpha')
  const results = [privateRow('Alpha')]
  const settings = config()
  const [checked] = await observe(settings, [row('Alpha')], results, { verify: [row('Alpha')] })
  assert.deepEqual([checked.aggregate, checked.hashes[0].proof], ['available', 'near_exact'])

  const built = await buildDownloadPlan(settings, [row('Alpha'), { key: 'gone', release: 0 }], {
    kind: 'bulk',
    results,
    clients: downloadClients(settings),
  })
  assert.deepEqual(
    built.review.units.map(unit => [unit.status, unit.proof, unit.whole_source, unit.scope_expanded]),
    [['new', 'near_exact', true, false]],
  )
  assert.equal(built.review.requires_whole_ack, false)
  assert.deepEqual(
    built.review.blocked.map(blocked => blocked.key),
    ['gone'],
  )
  assert.deepEqual(built.plan.selections, [
    { key: 'alpha', release: 0, identity: built.plan.selections[0].identity, protocol: 'usenet' },
  ])

  await accept(config(), built.plan, results)
  assert.equal(fake.sent[0].nzb, text(nearExactNzb('Alpha')))
  assert.deepEqual(
    downloadRecords().map(record => [record.source_hash, record.proof]),
    [[show('Alpha').id, 'near_exact']],
  )
  assert.deepEqual(downloads(fake), ['Alpha'])
})

test('probable, size-only and unverified candidates are sent only when chosen, and never for a torrent row', async t => {
  const fake = setup(t)
  const links = ['probable', 'size_only', 'unverified', 'unopened']
  fake.posts.Alpha = links.map((link, index) => ({
    title: `[Vault] Alpha ${index + 1}`,
    link,
    size: 1.08 + index * 0.02,
  }))
  Object.assign(fake.bodies, { probable: probableNzb('Alpha'), size_only: SIZE_ONLY_NZB, unverified: OTHER_NZB })
  const results = [privateRow('Alpha')]
  const settings = config()
  const [searched] = await observe(settings, [row('Alpha')], results, { search: [row('Alpha')] })
  assert.equal(searched.aggregate, 'no_match')
  assert.deepEqual(
    searched.hashes[0].candidates?.map(candidate => [candidate.entry_id, candidate.checked, candidate.proof]),
    [
      [entryOf('probable'), true, 'probable'],
      [entryOf('size_only'), true, 'size_only'],
      [entryOf('unverified'), true, 'unverified'],
      [entryOf('unopened'), false, undefined],
    ],
  )
  assert.deepEqual(downloads(fake), ['probable', 'size_only', 'unverified'])

  for (const [kind, selections] of [
    ['single', [row('Alpha')]],
    ['bulk', [row('Alpha'), { key: 'gone', release: 0 }]],
  ] as const) {
    const plain = await buildDownloadPlan(settings, [...selections], {
      results,
      clients: downloadClients(settings),
      kind,
    })
    assert.deepEqual(plain.review.units, [])
    const blocked = plain.review.blocked.find(entry => entry.key === 'alpha')
    assert.equal(blocked?.code, 'no_match')
    assert.match(blocked.reason, /Prowlarr found 4 possible NZBs; none of those checked so far could be shown/)
  }

  for (const proof of ['probable', 'size_only', 'unverified'] as const) {
    const chosen = { ...row('Alpha'), protocol: 'usenet' as const, nzb: entryOf(proof) }
    const built = await buildDownloadPlan(settings, [chosen], {
      kind: 'single',
      results,
      clients: downloadClients(settings),
    })
    assert.deepEqual(built.review.blocked, [], proof)
    assert.deepEqual(
      built.review.units.map(unit => [unit.status, unit.provider, unit.proof]),
      [['new', 'prowlarr', proof]],
    )
    assert.equal(built.plan.selections[0].nzb, entryOf(proof))
  }
  for (const link of ['unopened', 'elsewhere']) {
    const chosen = { ...row('Alpha'), protocol: 'usenet' as const, nzb: entryOf(link) }
    const refused = await buildDownloadPlan(settings, [chosen], {
      kind: 'single',
      results,
      clients: downloadClients(settings),
    })
    assert.deepEqual(refused.review.units, [])
    assert.deepEqual(refused.review.blocked, [
      {
        key: 'alpha',
        release: 0,
        code: 'not_searched',
        reason: 'The chosen NZB is no longer known or could not be fetched; search Prowlarr again.',
      },
    ])
  }

  const torrent = { ...row('Alpha'), protocol: 'torrent', nzb: entryOf('probable') }
  assert.throws(() => parseSelections([torrent]), /A chosen NZB needs the Usenet protocol/)
  assert.throws(() => parseSelections([{ ...row('Alpha'), nzb: entryOf('probable') }]), /needs the Usenet protocol/)
  for (const nzb of [{}, { source: 'nzb' }, [entryOf('probable')], null])
    assert.throws(() => parseSelections([{ ...row('Alpha'), protocol: 'usenet', nzb }]), /a valid entry ID/)
  const chooseConfig = config({ download_mode: 'choose' })
  const asTorrent = await buildDownloadPlan(
    chooseConfig,
    [torrent as { key: string; release: number; protocol: 'torrent'; nzb: string }],
    { kind: 'single', results, clients: downloadClients(chooseConfig) },
  )
  assert.deepEqual(asTorrent.review.units, [])
  assert.deepEqual(
    asTorrent.review.blocked.map(blocked => [blocked.code, blocked.reason]),
    [['invalid', 'A chosen NZB can only be sent over Usenet.']],
  )

  const chosen = { ...row('Alpha'), protocol: 'usenet' as const, nzb: entryOf('size_only') }
  const built = await buildDownloadPlan(settings, [chosen], {
    kind: 'single',
    results,
    clients: downloadClients(settings),
  })
  await accept(config(), built.plan, results)
  assert.equal(fake.sent[0].nzb, text(SIZE_ONLY_NZB))
  assert.deepEqual(
    downloadRecords().map(record => [record.source_hash, record.entry_id, record.proof]),
    [[show('Alpha').id, entryOf('size_only'), 'size_only']],
  )
  assert.deepEqual(downloads(fake), ['probable', 'size_only', 'unverified'], 'no NZB was fetched a second time')
  assert.deepEqual(searches(fake), ['Vault Alpha'], 'and no review searched again')
})

test('a bulk review checks one NZB for each row it names, plans the proven ones and keeps the rest blocked', async t => {
  const fake = setup(t)
  fake.posts.Beta = [
    { title: '[Vault] Beta (BD 1080p)', link: 'beta-first', size: 1.08 },
    { title: '[Vault] Beta (BD 1080p) repost', link: 'beta-second', size: 1.12 },
  ]
  Object.assign(fake.bodies, { 'beta-first': OTHER_NZB, 'beta-second': exactNzb('Beta') })
  const results = [privateRow('Alpha'), privateRow('Beta'), privateRow('Gamma')]
  const rows = [row('Alpha'), row('Beta'), row('Gamma')]
  const named = [row('Alpha'), row('Beta')]

  const [alpha, beta, gamma] = await observe(config(), rows, results, { verify: named })
  assert.deepEqual(searches(fake).sort(), ['Vault Alpha', 'Vault Beta'])
  assert.deepEqual(downloads(fake).sort(), ['Alpha', 'beta-first'], 'one NZB for each source')
  assert.deepEqual([alpha.aggregate, alpha.search, alpha.hashes[0].proof], ['available', 'prowlarr', 'exact'])
  assert.equal(beta.aggregate, 'no_match')
  assert.equal(beta.hashes[0].candidate_count, 2)
  assert.deepEqual(
    beta.hashes[0].candidates?.map(candidate => [candidate.entry_id, candidate.checked, candidate.proof]),
    [
      [entryOf('beta-first'), true, 'unverified'],
      [entryOf('beta-second'), false, undefined],
    ],
  )
  assert.deepEqual([gamma.aggregate, gamma.search, gamma.refreshing], ['not_checked', 'prowlarr', false])

  await observe(config(), rows, results, { verify: named })
  await observe(config(), rows, results, { verify: named, refresh: true })
  assert.equal(spent(fake), 4)
  fake.indexers = [GEEK, { ...GEEK, id: 5, name: 'Slug' }]
  await relist()
  await observe(config(), rows, results, { verify: named })
  assert.equal(spent(fake), 4)
  fake.indexers = [GEEK]
  await relist()

  const settings = config()
  const built = await buildDownloadPlan(settings, rows, { kind: 'bulk', results, clients: downloadClients(settings) })
  assert.deepEqual(
    built.review.units.map(unit => [unit.source_hash, unit.proof]),
    [[show('Alpha').id, 'exact']],
  )
  assert.deepEqual(
    built.review.blocked.map(blocked => [blocked.key, blocked.code]),
    [
      ['beta', 'no_match'],
      ['gamma', 'not_searched'],
    ],
  )
  assert.match(built.review.blocked[0].reason, /^Not found on Usenet indexers\. Prowlarr found 2 possible NZBs; none/)
  const outcome = await accept(config(), built.plan, results)
  assert.deepEqual(
    outcome.rows.map(entry => entry.status),
    ['added', 'failed', 'failed'],
  )
  assert.equal(fake.sent.length, 1)
  assert.equal(spent(fake), 4, 'neither the review nor the acceptance searched or fetched')
  assert.equal(searchSnapshot(config(), show('Gamma').id).availability.state, 'not_checked')
})

test('rows beyond the daily fetch limit stay unchecked and say when the next check is possible', async t => {
  const fake = setup(t)
  const limited = config({ prowlarr_fetch_limit: 1 })
  const results = [privateRow('Alpha'), privateRow('Beta')]
  const rows = [row('Alpha'), row('Beta')]
  const checked = await observe(limited, rows, results, { verify: rows })
  assert.equal(downloads(fake).length, 1)
  assert.deepEqual(checked.map(entry => entry.aggregate).sort(), ['available', 'unverified'])
  const waiting = checked.find(entry => entry.aggregate === 'unverified')!
  const reason = /Daily NZB check limit reached for Geek\. Next check at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.$/
  assert.match(waiting.hashes[0].error ?? '', reason)
  assert.equal(waiting.hashes[0].error_code, undefined, 'a reached limit is no failure')
  const [usage] = prowlarrIndexerUsage(limited)
  assert.deepEqual([usage.indexer, usage.fetches_left], ['Geek', 0])

  const built = await buildDownloadPlan(limited, rows, { kind: 'bulk', results, clients: downloadClients(limited) })
  assert.equal(built.review.units.length, 1)
  assert.deepEqual(
    built.review.blocked.map(blocked => [blocked.key, blocked.code]),
    [[waiting.key, 'not_verified']],
  )
  assert.match(built.review.blocked[0].reason, /^Usenet results for this release have not been checked yet\. Daily/)
  assert.match(built.review.blocked[0].reason, reason)
  await observe(limited, rows, results, { verify: rows })
  assert.equal(downloads(fake).length, 1)
})

test('accepting a plan spends no search and no fetch, also when its stored result has disappeared', async t => {
  const fake = setup(t)
  const settings = config()
  const results = [privateRow('Alpha')]
  const built = await buildDownloadPlan(settings, [row('Alpha')], {
    kind: 'single',
    results,
    clients: downloadClients(settings),
  })
  assert.deepEqual(
    built.review.units.map(unit => unit.proof),
    ['exact'],
  )
  assert.deepEqual([searches(fake), downloads(fake)], [['Vault Alpha'], ['Alpha']])
  const reopened = await buildDownloadPlan(settings, [row('Alpha')], {
    kind: 'single',
    results,
    clients: downloadClients(settings),
  })
  assert.equal(reopened.review.units.length, 1)
  assert.equal(spent(fake), 2)

  usenet.fresh()
  fake.calls.length = 0
  const outcome = await accept(settings, built.plan, results)
  assert.equal(outcome.ok, false)
  assert.deepEqual(
    outcome.failures.map(failure => [failure.code, failure.error]),
    [
      [
        'not_searched',
        'This release has not been searched on Usenet yet. Open the review again, or search it in its details.',
      ],
    ],
  )
  assert.equal(spent(fake), 0)
  assert.equal(fake.sent.length, 0)
  assert.deepEqual(downloadRecords(), [])

  await buildDownloadPlan(settings, [row('Alpha')], { kind: 'single', results, clients: downloadClients(settings) })
  assert.equal(usenet.runtime.flush(), true)
  usenet.restart()
  fake.calls.length = 0
  const sent = await accept(config(), reopened.plan, results)
  assert.equal(sent.ok, true)
  assert.equal(fake.sent[0].nzb, text(exactNzb('Alpha')))
  assert.deepEqual(fake.calls, [])
})

test('a bulk review of one row reads stored results and asks Prowlarr nothing', async t => {
  const fake = setup(t)
  const settings = config()
  const results = [privateRow('Solo')]
  const built = await buildDownloadPlan(settings, [row('Solo')], {
    results,
    clients: downloadClients(settings),
    kind: 'bulk',
  })
  assert.deepEqual(built.review.units, [])
  assert.deepEqual(
    built.review.blocked.map(blocked => blocked.code),
    ['not_searched'],
  )
  assert.equal(spent(fake), 0)
})

test('a review names its kind, and each confirmation route takes plans of its own kind only', async t => {
  setup(t)
  const settings = config()
  const results = [privateRow('Alpha'), privateRow('Beta')]
  await assert.rejects(post('/api/download_bulk/preflight', { selections: [row('Alpha')] }), /Reload the page/)
  await assert.rejects(
    post('/api/download_bulk/preflight', { selections: [row('Alpha')], review: 'several' }),
    /Reload the page/,
  )
  await assert.rejects(
    post('/api/download_bulk/preflight', { selections: [row('Alpha'), row('Beta')], review: 'single' }),
    /A single review takes exactly one release/,
  )
  await assert.rejects(
    buildDownloadPlan(settings, [], { results, clients: downloadClients(settings), kind: 'single' }),
    /A single review takes exactly one release/,
  )

  const bulk = await buildDownloadPlan(settings, [row('Alpha')], {
    results,
    clients: downloadClients(settings),
    kind: 'bulk',
  })
  await assert.rejects(post('/api/download', { plan_id: bulk.plan.id }), /Use the download job endpoint/)
  const single = await buildDownloadPlan(settings, [row('Alpha')], {
    results,
    clients: downloadClients(settings),
    kind: 'single',
  })
  await assert.rejects(post('/api/download-jobs', { plan_id: single.plan.id }), /Use the single download endpoint/)
  for (const plan of [bulk.plan, single.plan])
    assert.equal(consumePlan(plan.id)?.id, plan.id, 'A plan refused at the other endpoint is still held for its own')
})

test('cancelling a review drops the checks that wait, and the one under way finishes', async t => {
  const fake = setup(t, { concurrency: 1 })
  const hang = gate()
  fake.beforeNzb = () => hang.opened
  const tags = ['Alpha', 'Beta', 'Gamma']
  const results = tags.map(tag => privateRow(tag))
  const rows = tags.map(row)
  for (const tag of tags) await searchSource(config(), show(tag), { titles: [tag], releaseGroup: 'Vault' })
  assert.equal(searches(fake).length, 3)

  const started = await usenetAvailability(config(), rows, results, { verify: rows })
  assert.deepEqual(
    started.map(entry => [entry.aggregate, entry.refreshing]),
    rows.map(() => ['unverified', true]),
  )
  for (let turn = 0; turn < 500 && downloads(fake).length < 1; turn++) await nextTurn()
  assert.deepEqual(downloads(fake), ['Alpha'])

  const [fetching] = await usenetAvailability(config(), rows, results, { cancelVerify: rows })
  assert.equal(fetching.refreshing, true, 'the fetch that was already sent goes on')
  hang.open()
  const settled = await observe(config(), rows, results)
  assert.deepEqual(
    settled.map(entry => [entry.aggregate, entry.hashes[0].proof]),
    [
      ['available', 'exact'],
      ['unverified', undefined],
      ['unverified', undefined],
    ],
  )
  assert.deepEqual(downloads(fake), ['Alpha'], 'no further NZB was fetched')
  assert.equal(searches(fake).length, 3)

  const settings = config()
  const built = await buildDownloadPlan(settings, rows, { kind: 'bulk', results, clients: downloadClients(settings) })
  assert.deepEqual(
    built.review.blocked.map(blocked => [blocked.key, blocked.code, blocked.reason]),
    ['beta', 'gamma'].map(key => [key, 'not_verified', 'Usenet results for this release have not been checked yet.']),
  )
  const [, beta] = await observe(config(), rows, results, { cancelVerify: [row('Beta')], verify: [row('Beta')] })
  assert.deepEqual([beta.aggregate, beta.hashes[0].proof], ['available', 'exact'])
  assert.deepEqual(downloads(fake), ['Alpha', 'Beta'])
})

test('a hash-linked NZB is used as before, and a failed or processing hash lookup never starts a Prowlarr search', async t => {
  const fake = setup(t)
  const hashes = { Linked: 'a1'.repeat(20), Failing: 'b2'.repeat(20), Pending: 'c3'.repeat(20) }
  fake.animetosho = hash => {
    if (hash === hashes.Linked) return animetoshoMatch(hash)
    if (hash === hashes.Failing) return new Response('down', { status: 500 })
    return Response.json({ id: 77, info_hash: hash, status: 'processing', title: 'Pending' })
  }
  const tags = ['Linked', 'Failing', 'Pending'] as const
  const results = tags.map(tag => publicRow(tag, hashes[tag]))
  const rows = tags.map(row)

  const [linked, failing, pending] = await observe(config(), rows, results, { search: rows, verify: rows })
  assert.deepEqual(
    [linked.aggregate, linked.hashes[0].provider, linked.hashes[0].entry_id],
    ['available', 'animetosho', '1234'],
  )
  assert.deepEqual([linked.hashes[0].proof, linked.search, linked.fallback], [undefined, undefined, undefined])
  assert.deepEqual([failing.aggregate, failing.search, failing.fallback], ['lookup_failed', undefined, undefined])
  assert.deepEqual([pending.aggregate, pending.search, pending.fallback], ['processing', undefined, undefined])
  await observe(config(), rows, results, { search: rows, verify: rows, cancelVerify: rows })
  assert.equal(spent(fake), 0)

  const settings = config()
  const reviews = await Promise.all(
    rows.map(entry =>
      buildDownloadPlan(settings, [entry], { kind: 'single', results, clients: downloadClients(settings) }),
    ),
  )
  assert.deepEqual(
    reviews.map(built => built.review.blocked.map(blocked => blocked.code)),
    [[], ['lookup_failed'], ['processing']],
  )
  const bulk = await buildDownloadPlan(settings, rows, { kind: 'bulk', results, clients: downloadClients(settings) })
  assert.deepEqual(
    bulk.review.blocked.map(blocked => [blocked.key, blocked.code]),
    [
      ['failing', 'lookup_failed'],
      ['pending', 'processing'],
    ],
  )
  assert.equal(spent(fake), 0)
  assert.equal(searchSnapshot(config(), hashes.Failing).availability.state, 'not_checked')

  assert.deepEqual(
    bulk.review.units.map(unit => [unit.source_hash, unit.provider, unit.proof, unit.status]),
    [[hashes.Linked, 'animetosho', undefined, 'new']],
  )
  assert.ok(!('proof' in bulk.review.units[0]))
  await accept(config(), bulk.plan, results)
  assert.equal(fake.sent.length, 1)
  assert.match(fake.sent[0].nzb, /show-part-1@example\.test/, 'the NZB comes from the hash indexer')
  const [record] = downloadRecords()
  assert.deepEqual([record.source_hash, record.provider, record.entry_id], [hashes.Linked, 'animetosho', '1234'])
  assert.ok(!('proof' in record))
  assert.equal(spent(fake), 0)
})

test('public-tracker mode makes no Prowlarr request for a private-tracker release', async t => {
  const fake = setup(t)
  const results = [privateRow('Alpha')]
  const rows = [row('Alpha')]
  for (const mode of ['usenet_only', 'choose'] as const) {
    const settings = config({ tracker_mode: 'public', download_mode: mode })
    const [shown] = await observe(settings, rows, results, { search: rows, verify: rows, cancelVerify: rows })
    assert.deepEqual([shown.aggregate, shown.search, shown.fallback], ['unsupported_hash', undefined, undefined])
    for (const [kind, selections] of [
      ['single', rows],
      ['bulk', [...rows, { key: 'gone', release: 0 }]],
    ] as const) {
      const usenet = selections.map(entry => ({ ...entry, protocol: 'usenet' as const }))
      const built = await buildDownloadPlan(settings, usenet, { results, clients: downloadClients(settings), kind })
      assert.deepEqual(built.review.units, [])
      assert.equal(built.review.blocked.find(blocked => blocked.key === 'alpha')?.code, 'no_match')
    }
  }
  const torrentConfig = config({ tracker_mode: 'public', download_mode: 'torrent_only' })
  const torrent = await buildDownloadPlan(torrentConfig, rows, {
    kind: 'single',
    results,
    clients: downloadClients(torrentConfig),
  })
  assert.equal(torrent.review.blocked[0].code, 'no_torrent')
  assert.deepEqual(fake.calls, [])
  assert.equal(fs.existsSync(usenet.paths.search), false)
})

const prowlarrOnly = (overrides: Partial<Config> = {}) =>
  config({ animetosho_enabled: false, amenzb_enabled: false, download_mode: 'choose', ...overrides })

test('with Prowlarr as the only Usenet source, proven private-tracker copies are sent over Usenet alone and in bulk', async t => {
  setup(t)
  const settings = prowlarrOnly()
  const results = [privateRow('Alpha'), privateRow('Beta')]
  const rows = [row('Alpha'), row('Beta')]
  const found = await observe(settings, rows, results, { search: rows })
  assert.deepEqual(
    found.map(entry => [entry.aggregate, entry.hashes[0].proof]),
    [
      ['available', 'exact'],
      ['available', 'exact'],
    ],
  )

  for (const [kind, tags] of [
    ['single', ['Alpha']],
    ['bulk', ['Alpha', 'Beta']],
  ] as const) {
    const selections = tags.map(tag => ({ ...row(tag), protocol: 'usenet' as const }))
    const built = await buildDownloadPlan(settings, selections, { results, clients: downloadClients(settings), kind })
    assert.deepEqual(built.review.blocked, [])
    assert.deepEqual(
      built.review.units.map(unit => [unit.protocol, unit.source_hash, unit.status, unit.provider, unit.proof]),
      tags.map(tag => ['usenet', show(tag).id, 'new', 'prowlarr', 'exact']),
    )
  }
})

test('with Prowlarr as the only Usenet source, a public-tracker release has no Usenet copy to find', async t => {
  const fake = setup(t)
  const settings = prowlarrOnly()
  const hash = 'e5'.repeat(20)
  const results = [publicRow('Echo', hash)]
  const echo = { key: 'echo', release: 0, protocol: 'usenet' as const }
  const built = await buildDownloadPlan(settings, [echo], {
    kind: 'single',
    results,
    clients: downloadClients(settings),
  })
  assert.deepEqual(built.review.units, [])
  assert.deepEqual(
    built.review.blocked.map(blocked => [blocked.key, blocked.code]),
    [['echo', 'usenet_unconfigured']],
  )
  assert.equal(spent(fake), 0, 'the Prowlarr fallback never runs for it')
})

test('with no hash indexer and no Usenet indexer in Prowlarr, a private-tracker release has no Usenet copy to find', async t => {
  const fake = setup(t)
  fake.indexers = [{ ...GEEK, protocol: 'torrent' }]
  const settings = prowlarrOnly()
  const results = [privateRow('Alpha')]
  const alpha = { ...row('Alpha'), protocol: 'usenet' as const }
  const built = await buildDownloadPlan(settings, [alpha], {
    kind: 'single',
    results,
    clients: downloadClients(settings),
  })
  assert.deepEqual(built.review.units, [])
  assert.deepEqual(
    built.review.blocked.map(blocked => [blocked.key, blocked.code]),
    [['alpha', 'usenet_unconfigured']],
  )
  assert.equal(spent(fake), 0)
})

test('a source requested through both protocols in one review is sent through neither', async t => {
  const fake = setup(t)
  const hash = 'd4'.repeat(20)
  const results = [publicRow('Delta', hash, 'one'), publicRow('Delta', hash, 'two')]
  const settings = config({ download_mode: 'choose' })
  assert.equal((await resolveUsenetHash(settings, hash)).state, 'no_match')
  const one = { key: 'one', release: 0 }
  const [found] = await observe(settings, [one], results, { verify: [one] })
  assert.deepEqual([found.aggregate, found.search, found.hashes[0].provider], ['available', 'prowlarr', 'prowlarr'])
  assert.deepEqual(found.hashes[0].providers_checked, ['animetosho'])
  assert.deepEqual(downloads(fake), ['Delta'])

  const both = await buildDownloadPlan(
    settings,
    [
      { ...one, protocol: 'usenet' },
      { key: 'two', release: 0, protocol: 'torrent' },
    ],
    { kind: 'bulk', results, clients: downloadClients(settings) },
  )
  assert.deepEqual(both.review.units, [])
  assert.deepEqual(both.review.blocked.map(blocked => [blocked.key, blocked.code]).sort(), [
    ['one', 'conflict'],
    ['two', 'conflict'],
  ])
  const usenet = await buildDownloadPlan(
    settings,
    [
      { ...one, protocol: 'usenet' },
      { key: 'gone', release: 0 },
    ],
    { kind: 'bulk', results, clients: downloadClients(settings) },
  )
  assert.deepEqual(
    usenet.review.units.map(unit => [unit.protocol, unit.source_hash, unit.provider, unit.proof]),
    [['usenet', hash, 'prowlarr', 'exact']],
  )
  assert.deepEqual(downloads(fake), ['Delta'])
  assert.equal(fake.sent.length, 0)
})

test('a whole-source NZB with a selected-file scope needs the acknowledgement at exact and at near-exact', async t => {
  const fake = setup(t)
  fake.bodies.Beta = nearExactNzb('Beta')
  const scoped = (tag: string) => privateRow(tag, { selected_files: [show(tag).files[0].name] })
  const results = [scoped('Alpha'), scoped('Beta')]
  const rows = [row('Alpha'), row('Beta')]
  const settings = config()
  await observe(settings, rows, results, { verify: rows })

  const built = await buildDownloadPlan(settings, rows, { kind: 'bulk', results, clients: downloadClients(settings) })
  assert.deepEqual(built.review.blocked, [])
  assert.deepEqual(
    built.review.units.map(unit => [unit.proof, unit.whole_source, unit.scope_expanded, unit.scope_unknown]),
    [
      ['exact', true, true, true],
      ['near_exact', true, true, true],
    ],
  )
  assert.equal(built.review.requires_whole_ack, true)
  for (const tag of ['Alpha', 'Beta']) {
    const single = await buildDownloadPlan(settings, [row(tag)], {
      kind: 'single',
      results,
      clients: downloadClients(settings),
    })
    assert.equal(single.review.requires_whole_ack, true, tag)
    await assert.rejects(
      accept(settings, single.plan, results),
      (error: PlanRejected) => error.status === 409 && error.message.includes('whole Usenet sources'),
    )
  }
  assert.equal(fake.sent.length, 0)

  const outcome = await accept(settings, built.plan, results, { whole_source: true, disk_space: true })
  assert.equal(outcome.ok, true)
  assert.deepEqual(fake.sent.map(job => job.nzb).sort(), [text(exactNzb('Alpha')), text(nearExactNzb('Beta'))].sort())
  assert.deepEqual(
    downloadRecords()
      .map(record => record.proof)
      .sort(),
    ['exact', 'near_exact'],
  )
})

test("a Usenet copy is checked against the season's files and its bundled special, as a torrent send takes them", async t => {
  const fake = setup(t)
  const files = [...show('Gamma').files, { name: '[Vault] Gamma - S00E01 (BD 1080p).mkv', length: 456_789_012 }]
  const size = files.reduce((sum, file) => sum + file.length, 0)
  const candidate: ReleaseCandidate = {
    releaseGroup: 'Vault',
    tracker: 'AB',
    quality: '1080p',
    tags: [],
    size,
    file_count: files.length,
    info_hashes: [],
    is_best: true,
    source_files: files,
    private_sources: [{ id: filesSourceId(files), files }],
  }
  const [result] = assessTitle({
    item: {
      arr: 'Sonarr',
      id: 1,
      title: 'Gamma',
      episodes: seriesEpisodes([
        { seasonNumber: 0, episodeNumber: 1, title: 'Recap' },
        ...[1, 2, 3].map(episodeNumber => ({ seasonNumber: 1, episodeNumber, absoluteEpisodeNumber: episodeNumber })),
      ]),
      seasons: { 1: { groups: [], size: 0, episode_count: 3, episode_numbers: [1, 2, 3] } },
    },
    chain: [{ season: 1, id: 100, ids: [100], episodeCount: 3, parts: [{ id: 100, episodeCount: 3 }] }],
    catalog: new Map([[100, seadexEntry([candidate])]]),
    libraryKey: 'Sonarr:item1',
    arrUrl: null,
    settings: { ...DEFAULT_ASSESSMENT, trackers: 'private' },
  })
  const [listed] = result.releases
  assert.deepEqual(
    listed.bundled_specials?.map(special => special.file),
    [files[3].name],
  )
  assert.equal(listed.selected_files, undefined)
  fake.posts.Gamma = [{ title: '[Vault] Gamma (BD 1080p)', link: 'Gamma', size: (size / TOTAL) * 1.08 }]
  fake.bodies.Gamma = nzb(files.map(stated))
  const settings = config()
  const rows = [{ key: result.key, release: 0 }]
  const [found] = await observe(settings, rows, [result], { search: rows })
  assert.deepEqual([found.aggregate, found.hashes[0].proof], ['available', 'exact'])

  const built = await buildDownloadPlan(settings, rows, {
    kind: 'single',
    results: [result],
    clients: downloadClients(settings),
  })
  assert.deepEqual(
    built.review.units.map(unit => [unit.proof, unit.scope_expanded, unit.scope_unknown]),
    [['exact', false, false]],
  )
  assert.equal(built.review.requires_whole_ack, false, 'the copy holds nothing beyond what the season takes')
})

const SCHEDULE_FILE = join(DATA_DIR, 'scan_schedule_state.json')

function storeConfig(t: TestContext, settings: Config): Config {
  const files = [CONFIG_FILE, ENCRYPTED_SECRETS_FILE, SECRETS_KEY_FILE, SCHEDULE_FILE]
  const saved = files.map(file => (fs.existsSync(file) ? fs.readFileSync(file) : null))
  for (const file of files) fs.rmSync(file, { force: true })
  saveConfig(settings)
  t.after(() => {
    files.forEach((file, index) => {
      const data = saved[index]
      if (data) fs.writeFileSync(file, data)
      else fs.rmSync(file, { force: true })
    })
    createScanCoordinator()
  })
  return loadConfig()
}

test('a changed Prowlarr key or address leaves no usable record and no stored NZB behind, and a changed limit keeps both', async t => {
  const fake = setup(t)
  const results = [privateRow('Alpha')]
  const rows = [row('Alpha')]
  const source = show('Alpha')
  for (const change of [{ prowlarr_key: 'another-key-0d2e' }, { prowlarr_url: 'http://prowlarr-moved.test:9696' }]) {
    usenet.fresh()
    fake.calls.length = 0
    const saved = storeConfig(t, config())
    const [checked] = await observe(saved, rows, results, { verify: rows })
    assert.equal(checked.aggregate, 'available')
    assert.equal(fs.readdirSync(usenet.paths.nzbs).length, 1)

    const relimited = saveSettings({ prowlarr_fetch_limit: 5, prowlarr_search_limit: 50 })
    assert.equal(searchSnapshot(relimited, source.id).availability.state, 'available')
    assert.deepEqual(prowlarrIndexerUsage(relimited), [{ indexer: 'Geek', fetches_left: 4 }])
    assert.equal(fs.readdirSync(usenet.paths.nzbs).length, 1)

    const changed = saveSettings(change)
    assert.equal(searchSnapshot(changed, source.id).availability.state, 'not_checked')
    assert.equal(chosenSearchCandidate(changed, source.id, entryOf('Alpha')), undefined)
    assert.deepEqual(fs.readdirSync(usenet.paths.nzbs), [])
    assert.equal(usenet.runtime.flush(), true)
    const stored = fs.readFileSync(usenet.paths.search, 'utf8')
    assert.ok(!stored.includes(source.id) && !stored.includes('"link"'), 'the record is gone from the file as well')
    assert.equal(fs.existsSync(usenetSearchJournalFile(usenet.paths.search)), false)
    const built = await buildDownloadPlan(changed, [...rows, { key: 'gone', release: 0 }], {
      kind: 'bulk',
      results,
      clients: downloadClients(changed),
    })
    assert.equal(built.review.blocked.find(blocked => blocked.key === 'alpha')?.code, 'not_searched')
    usenet.restart()
    assert.equal(searchSnapshot(saved, source.id).availability.state, 'not_checked')
    assert.deepEqual(downloads(fake), ['Alpha'])
  }
})

async function post(path: string, body: unknown): Promise<{ status: number; text: string }> {
  const request = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
  request.method = 'POST'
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
  await routeTable(downloadRoutes).match('POST', url.pathname)!.route.handle({ request, response, url, params: [] })
  return answer
}

test('the availability response and the review carry no download reference, no key and no indexer address with a credential', async t => {
  const fake = setup(t)
  fake.redirect = true
  fake.posts.Beta = [
    { title: '[Vault] Beta (BD 1080p)', link: 'beta-first', size: 1.08 },
    { title: '[Vault] Beta (BD 1080p) repost', link: 'beta-second', size: 1.12 },
  ]
  fake.bodies['beta-first'] = OTHER_NZB
  const results = [privateRow('Alpha'), privateRow('Beta')]
  const rows = [row('Alpha'), row('Beta')]
  storeConfig(t, config())
  await seedResults(results)
  t.after(() => seedResults([]))

  const availability = async (work: Record<string, unknown> = {}) => {
    const answer = await post('/api/usenet/availability', { selections: rows, ...work })
    assert.equal(answer.status, 200)
    assertNoReference(answer.text, 'the availability response')
    return JSON.parse(answer.text) as UsenetAvailabilityResponse
  }
  let shown = await availability({ verify: rows })
  for (let turn = 0; turn < 5000 && shown.results.some(entry => entry.refreshing); turn++) {
    await nextTurn()
    shown = await availability()
  }
  assert.deepEqual(
    shown.results.map(entry => [entry.key, entry.aggregate, entry.refreshing]),
    [
      ['alpha', 'available', false],
      ['beta', 'no_match', false],
    ],
  )
  assert.deepEqual(
    fake.calls
      .filter(url => url.origin === DOWNLOAD_HOST)
      .map(url => url.searchParams.get('id'))
      .sort(),
    ['Alpha', 'beta-first'],
  )
  assert.equal(shown.prowlarr_configured, true)
  assert.deepEqual(shown.prowlarr_usage, [{ indexer: 'Geek', fetches_left: 18 }])
  assert.deepEqual(
    shown.results[1].hashes[0].candidates?.map(candidate => [candidate.entry_id, candidate.info_url]),
    [
      [entryOf('beta-first'), pageOf('beta-first')],
      [entryOf('beta-second'), pageOf('beta-second')],
    ],
  )
  assert.equal((await availability({ search: [], cancel_verify: rows, verify: [row('Alpha')] })).results.length, 2)
  await assert.rejects(
    post('/api/usenet/availability', { selections: rows, verify: [{ key: 'alpha' }] }),
    /Release must be/,
  )
  await assert.rejects(
    post('/api/usenet/availability', { selections: rows, cancel_verify: [{ release: 0 }] }),
    /No key/,
  )
  assert.deepEqual(downloads(fake).sort(), ['Alpha', 'beta-first'])

  const review = await post('/api/download_bulk/preflight', { selections: rows, review: 'bulk' })
  assert.equal(review.status, 200)
  assertNoReference(review.text, 'the review')
  const { units, blocked } = JSON.parse(review.text) as Awaited<ReturnType<typeof buildDownloadPlan>>['review']
  assert.deepEqual(
    units.map(unit => Object.keys(unit).sort()),
    [
      [
        'approximate',
        'category',
        'client',
        'labels',
        'nzb_name',
        'proof',
        'protocol',
        'provider',
        'scope_expanded',
        'scope_unknown',
        'selections',
        'size_bytes',
        'source_hash',
        'status',
        'unit_id',
        'whole_source',
      ],
    ],
    'a unit carries neither its entry nor the file list it was checked against',
  )
  assert.deepEqual(
    blocked.map(entry => entry.code),
    ['no_match'],
  )
})

test('with Prowlarr turned off, availability neither reports a Prowlarr state nor reads the search store', async t => {
  const fake = setup(t)
  const hash = 'e5'.repeat(20)
  const results = [privateRow('Alpha'), publicRow('Epsilon', hash)]
  const rows = [row('Alpha'), row('Epsilon')]
  await resolveUsenetHash(config(), hash)
  const found = await observe(config(), rows, results, { verify: rows })
  assert.deepEqual(
    found.map(entry => [entry.aggregate, entry.search]),
    [
      ['available', 'prowlarr'],
      ['available', 'prowlarr'],
    ],
  )

  assert.equal(usenet.runtime.flush(), true, 'shut down gracefully, so the file holds everything')
  usenet.restart()
  const aside = `${usenet.paths.search}.aside`
  fs.renameSync(usenet.paths.search, aside)
  t.after(() => fs.rmSync(aside, { force: true }))
  fake.calls.length = 0
  const off = config({ prowlarr_enabled: false })
  const hidden = await observe(off, rows, results, { search: rows, verify: rows, cancelVerify: rows })
  assert.deepEqual(
    hidden.map(entry => [entry.aggregate, entry.search, entry.fallback, entry.hashes[0].provider]),
    [
      ['unsupported_hash', undefined, undefined, undefined],
      ['no_match', undefined, undefined, undefined],
    ],
  )
  assert.deepEqual(prowlarrIndexerUsage(off), [])
  assert.deepEqual(fake.calls, [])
  assert.equal(fs.existsSync(usenet.paths.search), false, 'nothing was written either')

  fs.renameSync(aside, usenet.paths.search)
  const back = await observe(config(), rows, results)
  assert.deepEqual(
    back.map(entry => [entry.aggregate, entry.hashes[0].proof]),
    [
      ['available', 'exact'],
      ['available', 'exact'],
    ],
  )
  assert.equal(spent(fake), 0)
})

test('a ledger record without a proof loads unchanged, and a proof this version does not know is dropped', t => {
  const file = join(DATA_DIR, 'owned_downloads.json')
  resetOwnedRuntime()
  purgeTestDataDir()
  t.after(() => {
    resetOwnedRuntime()
    purgeTestDataDir()
  })
  const record = (id: string, proof?: string) => ({
    id,
    protocol: 'usenet',
    client: 'sabnzbd',
    endpoint: 'sab',
    native_id: `nzo_${id}`,
    state: 'accepted',
    source_hash: show(id).id,
    category: 'sonarr-anime',
    provider: 'prowlarr',
    entry_id: entryOf(id),
    added_at: '2026-11-26T10:00:00.000Z',
    updated_at: '2026-11-26T10:00:00.000Z',
    labels: [],
    ...(proof ? { proof } : {}),
  })
  const stored = [
    record('before'),
    record('near', 'near_exact'),
    record('later', 'certified'),
    record('odd', 'constructor'),
  ]
  fs.writeFileSync(file, JSON.stringify({ version: 2, records: stored, rows: {} }))
  resetOwnedRuntime()
  const loaded = downloadRecords()
  assert.deepEqual(loaded[0], stored[0], 'a record from before proofs were stored is read as it is')
  assert.deepEqual(
    loaded.map(entry => [entry.id, entry.proof, 'proof' in entry]),
    [
      ['before', undefined, false],
      ['near', 'near_exact', true],
      ['later', undefined, false],
      ['odd', undefined, false],
    ],
  )
})

const bothHashIndexers = () => config({ amenzb_enabled: true, amenzb_url: AMENZB, amenzb_key: AMENZB_KEY })
const seasonsOfOneTorrent = () => [publicRow('Batch', HASH, 'season-1'), publicRow('Batch', HASH, 'season-2')]

test('refreshing a review whose rows share a torrent plans every row with one request per indexer', async t => {
  const fake = setup(t)
  const settings = bothHashIndexers()
  const results = seasonsOfOneTorrent()
  const rows = results.map(result => ({ key: result.key, release: 0 }))
  const { review } = await buildDownloadPlan(settings, rows, {
    kind: 'bulk',
    results,
    clients: downloadClients(settings),
    refresh: true,
  })
  assert.deepEqual(review.blocked, [])
  assert.deepEqual(
    review.units.flatMap(unit => unit.selections.map(selection => selection.key)),
    ['season-1', 'season-2'],
  )
  assert.deepEqual(fake.hashLookups, ['animetosho', 'amenzb'])
})

for (const first of ['availability', 'review'] as const)
  test(`a refresh of the availability and one of the review share a lookup when the ${first} starts first`, async t => {
    const fake = setup(t)
    const settings = config()
    const results = seasonsOfOneTorrent()
    const rows = results.map(result => ({ key: result.key, release: 0 }))
    const held = gate()
    fake.animetosho = async hash => {
      await held.opened
      return animetoshoMatch(hash)
    }
    const review = () =>
      buildDownloadPlan(settings, rows, { kind: 'bulk', results, clients: downloadClients(settings), refresh: true })
    let reviewed: ReturnType<typeof review> | undefined
    if (first === 'review') {
      reviewed = review()
      await nextTurn()
    }
    const [observed] = await usenetAvailability(settings, rows, results, { refresh: true })
    assert.equal(observed.refreshing, true)
    await nextTurn()
    reviewed ??= review()
    await nextTurn()
    held.open()

    assert.deepEqual((await reviewed).review.blocked, [])
    const shown = await observe(settings, rows, results)
    assert.deepEqual(
      shown.map(entry => [entry.aggregate, entry.refresh_error]),
      [
        ['available', undefined],
        ['available', undefined],
      ],
    )
    assert.equal(fake.hashLookups.length, 1)
    assert.deepEqual((await review()).review.blocked, [])
    assert.equal(fake.hashLookups.length, 2, 'a refresh after the first has finished asks again')
  })

for (const kind of ['single', 'bulk'] as const)
  test(`a ${kind} review waiting for a lookup that a refresh replaces is planned with the refreshed answer`, async t => {
    const fake = setup(t)
    const settings = config()
    const results = seasonsOfOneTorrent()
    const rows = results.map(result => ({ key: result.key, release: 0 }))
    const unanswered = Promise.withResolvers<Response>()
    fake.animetosho = () => unanswered.promise
    const reviews = (kind === 'bulk' ? [rows] : rows.map(selection => [selection])).map(selections =>
      buildDownloadPlan(settings, selections, { kind, results, clients: downloadClients(settings) }),
    )
    await nextTurn()
    assert.equal(fake.hashLookups.length, 1)
    fake.animetosho = animetoshoMatch
    await usenetAvailability(settings, rows, results, { refresh: true })

    const planned = (await Promise.all(reviews)).map(({ review }) => review)
    assert.deepEqual(
      planned.flatMap(review => review.blocked),
      [],
    )
    assert.equal(planned.flatMap(review => review.units.flatMap(unit => unit.selections)).length, 2)
    assert.equal(fake.hashLookups.length, 2)
  })

const GAMMA_FILES = show('Gamma').files

/** Season 1 of Gamma, whose library files are an older version by the group apart from the sizes given. */
function gammaSeason(parts: SourceFile[][], sizes: Record<number, number> = {}): ResultItem[] {
  const files = parts.flat()
  const held = files.map((file, index) => ({
    group: 'Vault',
    episodes: [index + 1],
    size: sizes[index + 1] ?? file.length - 50_000_000,
  }))
  const candidate: ReleaseCandidate = {
    releaseGroup: 'Vault',
    tracker: 'AB',
    quality: '1080p',
    tags: [],
    size: TOTAL,
    file_count: files.length,
    info_hashes: [],
    is_best: true,
    source_files: files,
    private_sources: parts.map(part => ({ id: filesSourceId(part), files: part })),
  }
  return assessTitle({
    item: {
      arr: 'Sonarr',
      id: 1,
      title: 'Gamma',
      episodes: seriesEpisodes(
        [1, 2, 3].map(episodeNumber => ({ seasonNumber: 1, episodeNumber, absoluteEpisodeNumber: episodeNumber })),
      ),
      seasons: {
        1: {
          groups: ['Vault'],
          size: held.reduce((sum, file) => sum + file.size, 0),
          episode_count: 3,
          episode_numbers: [1, 2, 3],
          groups_by_episode: { Vault: [1, 2, 3] },
          sizes_by_episode: Object.fromEntries(held.map(file => [file.episodes[0], file.size])),
          files: held,
        },
      },
    },
    chain: [{ season: 1, id: 100, ids: [100], episodeCount: 3, parts: [{ id: 100, episodeCount: 3 }] }],
    catalog: new Map([[100, seadexEntry([candidate])]]),
    libraryKey: 'Sonarr:item1',
    arrUrl: null,
    settings: { ...DEFAULT_ASSESSMENT, trackers: 'private' },
  })
}

async function sendGamma(t: TestContext, parts: SourceFile[][]) {
  const fake = setup(t)
  const sum = (part: SourceFile[]) => part.reduce((total, file) => total + file.length, 0)
  fake.posts.Gamma = parts.map((part, index) => ({
    title: `[Vault] Gamma part ${index + 1} (BD 1080p)`,
    link: `part${index + 1}`,
    size: (sum(part) / TOTAL) * 1.08,
  }))
  parts.forEach((part, index) => (fake.bodies[`part${index + 1}`] = nzb(part.map(named))))
  const settings = storeConfig(t, config())
  const before = gammaSeason(parts)
  assert.equal(releaseOwnership(before[0].releases[0]), 'mismatched')
  const rows = [{ key: before[0].key, release: 0 }]
  const [found] = await observe(settings, rows, before, { search: rows })
  assert.deepEqual(
    found.hashes.map(copy => copy.proof),
    parts.map(() => 'near_exact'),
  )
  const built = await buildDownloadPlan(settings, rows, {
    kind: 'bulk',
    results: before,
    clients: downloadClients(settings),
  })
  await accept(settings, built.plan, before)
  return {
    finish: (part: number) => {
      const sent = downloadRecords().find(record => record.source_hash === filesSourceId(parts[part]))
      setDownloadPhase(sent!.id, 'complete')
    },
    outcomes: () =>
      parts.map(part => {
        const id = filesSourceId(part)
        const sent = downloadRecords().find(record => record.source_hash === id)
        return [sent?.import?.state, searchSnapshot(settings, id).availability.state]
      }),
  }
}

test('each upload of a release sent as two is judged by the episodes it brings', async t => {
  const parts = [GAMMA_FILES.slice(0, 2), GAMMA_FILES.slice(2)]
  const listed = { 1: GAMMA_FILES[0].length, 2: GAMMA_FILES[1].length }
  const { finish, outcomes } = await sendGamma(t, parts)
  finish(0)
  settleImports(gammaSeason(parts, listed))
  assert.deepEqual(
    outcomes(),
    [
      ['imported', 'available'],
      ['waiting', 'available'],
    ],
    'Episodes 1 and 2 arrived with the listed sizes while the other upload is still downloading',
  )
  finish(1)
  settleImports(gammaSeason(parts, { ...listed, 3: GAMMA_FILES[2].length + 4096 }))
  assert.deepEqual(outcomes(), [
    ['imported', 'available'],
    ['mismatch', 'no_match'],
  ])
})

test('an upload still being imported is not rejected for the wrong file of the other upload, also after a restart', async t => {
  const parts = [GAMMA_FILES.slice(0, 2), GAMMA_FILES.slice(2)]
  const wrong = { 1: GAMMA_FILES[0].length, 3: GAMMA_FILES[2].length + 4096 }
  const { finish, outcomes } = await sendGamma(t, parts)
  finish(0)
  finish(1)
  resetOwnedRuntime()
  settleImports(gammaSeason(parts, wrong))
  assert.deepEqual(outcomes(), [
    ['pending', 'available'],
    ['mismatch', 'no_match'],
  ])
  settleImports(gammaSeason(parts, { ...wrong, 2: GAMMA_FILES[1].length }))
  assert.deepEqual(outcomes(), [
    ['imported', 'available'],
    ['mismatch', 'no_match'],
  ])
})

test('an NZB is not rejected for the older files of episodes that are still to be imported', async t => {
  const { finish, outcomes } = await sendGamma(t, [GAMMA_FILES])
  finish(0)
  const listed = Object.fromEntries(GAMMA_FILES.map((file, index) => [index + 1, file.length]))
  settleImports(gammaSeason([GAMMA_FILES], { 1: listed[1], 2: listed[2] }))
  assert.deepEqual(outcomes(), [['pending', 'available']], 'A scan ran while Sonarr was still importing')
  settleImports(gammaSeason([GAMMA_FILES], listed))
  assert.deepEqual(outcomes(), [['imported', 'available']])
})

test('an NZB that brings one file of another size among the listed ones is rejected', async t => {
  const { finish, outcomes } = await sendGamma(t, [GAMMA_FILES])
  finish(0)
  settleImports(gammaSeason([GAMMA_FILES], { 1: GAMMA_FILES[0].length, 2: GAMMA_FILES[1].length + 4096 }))
  assert.deepEqual(outcomes(), [['mismatch', 'no_match']])
})

test('a release Prowlarr could not be asked about is checked by the next review once Prowlarr answers', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const fake = setup(t)
  const listed = fake.indexers
  fake.indexers = 'starting' as unknown as typeof fake.indexers
  const settings = config()
  const results = [privateRow('Alpha')]
  const [failed] = await observe(settings, [row('Alpha')], results, { verify: [row('Alpha')] })
  assert.equal(failed.aggregate, 'lookup_failed')

  for (let turn = 0; turn < 5; turn++) await nextTurn()
  fake.indexers = listed
  now += 60 * 60_000
  await relist()
  const [known] = await observe(settings, [row('Alpha')], results)
  assert.equal(awaitsCheck(known), true, `the row is still ${known.aggregate}: ${known.hashes[0].error}`)
  const [checked] = await observe(settings, [row('Alpha')], results, { verify: [row('Alpha')] })
  assert.deepEqual(downloads(fake), ['Alpha'])
  assert.equal(checked.aggregate, 'available')
})

test('an NZB chosen for one source of a release leaves the proven copy of its other source in the plan', async t => {
  const fake = setup(t)
  const [first, second] = [show('Show S1'), show('Show S2')]
  const results = [privateRow('Show', { private_sources: [first, second] })]
  fake.posts.Show = [
    { title: '[Vault] Show Part 1 (BD 1080p)', link: 'packed', size: 1.08 },
    { title: '[Vault] Show Part 2 (BD 1080p)', link: 'Show S2', size: 1.1 },
  ]
  fake.bodies.packed = SIZE_ONLY_NZB
  const settings = config()
  const [searched] = await observe(settings, [row('Show')], results, { search: [row('Show')] })
  assert.deepEqual(
    searched.hashes.map(copy => [copy.hash, copy.state, copy.entry_id]),
    [
      [first.id, 'no_match', undefined],
      [second.id, 'available', entryOf('Show S2')],
    ],
  )

  const review = (link: string) =>
    buildDownloadPlan(settings, [{ ...row('Show'), protocol: 'usenet' as const, nzb: entryOf(link) }], {
      kind: 'single',
      results,
      clients: downloadClients(settings),
    })
  const unknown = await review('elsewhere')
  assert.deepEqual(unknown.review.units, [])
  assert.match(unknown.review.blocked[0].reason, /The chosen NZB is no longer known/)

  const built = await review('packed')
  assert.deepEqual(built.review.blocked, [])
  assert.deepEqual(
    built.review.units.map(unit => [unit.source_hash, unit.proof]),
    [
      [first.id, 'size_only'],
      [second.id, 'exact'],
    ],
  )
  await accept(settings, built.plan, results)
  assert.deepEqual(
    downloadRecords().map(record => [record.source_hash, record.entry_id, record.proof]),
    [
      [first.id, entryOf('packed'), 'size_only'],
      [second.id, entryOf('Show S2'), 'exact'],
    ],
  )
})

async function twoUnprovenUploads(t: TestContext, bodies: Record<string, Nzb> = {}) {
  const fake = setup(t)
  const uploads = [show('Show S1'), show('Show S2')]
  const results = [privateRow('Show', { private_sources: uploads })]
  fake.posts.Show = [
    { title: '[Vault] Show Part 1 (BD 1080p)', link: 'packed-1', size: 1.08 },
    { title: '[Vault] Show Part 2 (BD 1080p)', link: 'packed-2', size: 1.09 },
  ]
  Object.assign(fake.bodies, { 'packed-1': SIZE_ONLY_NZB, 'packed-2': SIZE_ONLY_NZB, ...bodies })
  const settings = config()
  await observe(settings, [row('Show')], results, { search: [row('Show')] })
  const review = async (nzb: DownloadSelection['nzb'], kind: ReviewKind = 'single') =>
    buildDownloadPlan(settings, parseSelections([{ ...row('Show'), protocol: 'usenet', nzb }]), {
      kind,
      results,
      clients: downloadClients(settings),
    })
  return { uploads: uploads.map(source => source.id), results, settings, review }
}

test('one chosen NZB is never sent for two uploads of a release', async t => {
  const { uploads, review } = await twoUnprovenUploads(t)
  const packed = entryOf('packed-1')
  const both = { [uploads[0]]: packed, [uploads[1]]: packed }
  for (const kind of ['single', 'bulk'] as const)
    for (const nzb of [packed, both]) {
      const { review: answer } = await review(nzb, kind)
      assert.deepEqual(answer.units, [])
      assert.deepEqual(
        answer.blocked.map(({ code, reason }) => [code, reason]),
        [
          [
            'invalid',
            'This NZB would be sent for more than one upload of this release, and the others would never be downloaded. Choose a different NZB for each upload in the release details.',
          ],
        ],
      )
    }
})

test('a release of two uploads waits until each of them has an NZB, then sends the one chosen for each', async t => {
  const { uploads, results, settings, review } = await twoUnprovenUploads(t)
  const { review: half } = await review({ [uploads[0]]: entryOf('packed-1') })
  assert.deepEqual(half.units, [])
  assert.deepEqual(
    half.blocked.map(({ code, reason }) => [code, reason]),
    [
      [
        'invalid',
        'Upload 2 of this release has no NZB yet. Choose one for it in the release details, or search Prowlarr again.',
      ],
    ],
  )
  const { review: unknown } = await review({ [uploads[0]]: entryOf('packed-1'), [uploads[1]]: entryOf('elsewhere') })
  assert.match(unknown.blocked[0].reason, /The chosen NZB is no longer known/)

  const { review: whole, plan } = await review({
    [uploads[0]]: entryOf('packed-2'),
    [uploads[1]]: entryOf('packed-1'),
  })
  assert.deepEqual(whole.blocked, [])
  await accept(settings, plan, results)
  assert.deepEqual(
    downloadRecords().map(record => [record.source_hash, record.entry_id]),
    [
      [uploads[0], entryOf('packed-2')],
      [uploads[1], entryOf('packed-1')],
    ],
  )
})

test('the proven copy of one upload is not sent again as the choice for the other', async t => {
  const { uploads, review } = await twoUnprovenUploads(t, { 'packed-2': exactNzb('Show S2') })
  for (const nzb of [entryOf('packed-2'), { [uploads[0]]: entryOf('packed-2') }]) {
    const { review: answer } = await review(nzb)
    assert.deepEqual(answer.units, [])
    assert.match(answer.blocked[0].reason, /would be sent for more than one upload/)
  }
  const { review: apart } = await review({ [uploads[0]]: entryOf('packed-1') })
  assert.deepEqual(apart.blocked, [])
  assert.deepEqual(
    apart.units.map(unit => [unit.source_hash, unit.proof]),
    [
      [uploads[0], 'size_only'],
      [uploads[1], 'exact'],
    ],
  )
})

test('an NZB already sent for one upload is not sent again for the other', async t => {
  const { uploads, results, settings, review } = await twoUnprovenUploads(t)
  const { plan } = await review({ [uploads[0]]: entryOf('packed-1'), [uploads[1]]: entryOf('packed-2') })
  await accept(settings, plan, results)
  markDownloadRemoved(downloadRecords().find(record => record.source_hash === uploads[1])!.id)
  const { review: again } = await review(entryOf('packed-1'))
  assert.deepEqual(again.units, [])
  assert.match(again.blocked[0].reason, /would be sent for more than one upload/)
  const { review: rest } = await review({ [uploads[0]]: entryOf('packed-1'), [uploads[1]]: entryOf('packed-2') })
  assert.deepEqual(rest.blocked, [])
  assert.deepEqual(
    rest.units.map(unit => [unit.source_hash, unit.status]),
    [
      [uploads[0], 'existing'],
      [uploads[1], 'new'],
    ],
  )
})
