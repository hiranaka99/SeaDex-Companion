import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { DEFAULT_CONFIG, loadConfig, saveConfig } from '../server/config.js'
import { saveSettings } from '../server/config-service.js'
import { downloadRoutes } from '../server/download-routes.js'
import { libraryRoutes } from '../server/library-routes.js'
import { addDownloadRecord, resetOwnedRuntime, setDownloadPhase } from '../server/download-store.js'
import { CONFIG_FILE, DATA_DIR, ENCRYPTED_SECRETS_FILE, RESULTS_FILE, SECRETS_KEY_FILE } from '../server/paths.js'
import { prowlarrFingerprint, prowlarrIndexers } from '../server/prowlarr.js'
import { routeTable } from '../server/router.js'
import { createScanCoordinator } from '../server/scan-coordinator.js'
import { seedResults } from './support/results.js'
import { countRecordCopies } from './support/record-copies.js'
import { filesSourceId } from '../server/source-files.js'
import type { Config, PrivateSource, ResultItem } from '../server/types.js'
import { SWEEP_CONCURRENCY, usenetPrefetchProgress, usenetSearchStatus } from '../server/usenet-prefetch.js'
import { SEARCH_PACING, searchSnapshot, searchSource } from '../server/usenet-search.js'
import type { UsenetRuntimeOptions } from '../server/usenet-runtime.js'
import { settleOnFakeClock } from './support/fake-clock.js'
import type { ProwlarrSearchStatus } from '../shared/contracts.js'
import { expectedSearchesText } from '../frontend/src/usenet-review.js'
import { testAniListRuntime } from './support/anilist.js'
import { sweepResults, testUsenetRuntime, type TestUsenetRuntime } from './support/usenet-runtime.js'

const PROWLARR = 'http://prowlarr-sweep.test:9696'
const KEY = 'prowlarr-key-sweep-7a3b'
const FINGERPRINT = prowlarrFingerprint({ baseUrl: PROWLARR, apiKey: KEY })
const GEEK = { id: 2, name: 'Geek', protocol: 'usenet', privacy: 'private', enable: true }
const NZB_SITE = { id: 9, name: 'Torrents', protocol: 'torrent', privacy: 'private', enable: true }
const SLUG = { ...GEEK, id: 5, name: 'Slug' }
const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const SIZES = [1_512_345_678, 1_398_765_432]
const TOTAL = SIZES.reduce((sum, size) => sum + size, 0)
const LEDGER_FILE = join(DATA_DIR, 'owned_downloads.json')
const SCHEDULE_FILE = join(DATA_DIR, 'scan_schedule_state.json')

function config(overrides: Partial<Config> = {}): Config {
  return {
    ...DEFAULT_CONFIG,
    tracker_mode: 'private',
    prowlarr_enabled: true,
    prowlarr_url: PROWLARR,
    prowlarr_key: KEY,
    prowlarr_background_search: true,
    sabnzbd_url: 'http://sab.test:8080/',
    sabnzbd_key: 'sab-key',
    download_mode: 'choose',
    animetosho_enabled: false,
    amenzb_enabled: false,
    ...overrides,
  }
}

function show(tag: string): PrivateSource {
  const files = SIZES.map((length, index) => ({ name: `[Vault] ${tag} - 0${index + 1} (BD 1080p).mkv`, length }))
  return { id: filesSourceId(files), files }
}

let hashCounter = 0
const nextHash = () => (0x5eed00 + hashCounter++).toString(16).padStart(40, '0')

function privateRow(tag: string, status = 'missing'): ResultItem {
  return {
    key: tag.toLowerCase(),
    title: tag,
    season: 1,
    status,
    releases: [
      {
        kind: 'best',
        releaseGroup: 'Vault',
        tracker: 'AB',
        torrent_available: false,
        info_hashes: [],
        size: TOTAL,
        private_sources: [show(tag)],
      },
    ],
  } as unknown as ResultItem
}

function publicRow(tag: string, status = 'missing', hash = nextHash()): { row: ResultItem; hash: string } {
  const row = {
    key: tag.toLowerCase(),
    title: tag,
    season: 1,
    status,
    releases: [
      {
        kind: 'best',
        releaseGroup: 'Vault',
        tracker: 'Nyaa',
        torrent_available: true,
        info_hashes: [hash],
        size: TOTAL,
        torrent_files: [{ hash, files: show(tag).files }],
      },
    ],
  } as unknown as ResultItem
  return { row, hash }
}

const escapeXml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function feed(indexerId: number, query: string, found: ReadonlySet<string>): Response {
  const items = [...found]
    .filter(tag => query.toLowerCase().includes(tag.toLowerCase()))
    .map(tag => {
      const proxy = escapeXml(
        `http://localhost:9696/${indexerId}/download?${new URLSearchParams({ apikey: KEY, link: tag, file: tag })}`,
      )
      const page = `https://indexer${indexerId}.test/details/${tag}`
      return [
        `<item><title>[Vault] ${escapeXml(tag)} (BD 1080p)</title><guid>${page}</guid><link>${proxy}</link>`,
        `<enclosure url="${proxy}" type="application/x-nzb" />`,
        `<newznab:attr name="size" value="${Math.round(TOTAL * 1.08)}" /></item>`,
      ].join('')
    })
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>Prowlarr</title>${items.join('')}</channel></rss>`,
    { headers: { 'content-type': 'application/rss+xml' } },
  )
}

interface Fake {
  calls: URL[]
  indexers: unknown[]
  found: Set<string>
  hold?: Promise<void>
  tosho: (hash: string) => Response
  latencyMs?: (indexerId: number) => number
  refuses?: number
  asked: { indexer: number; at: number; query: string }[]
}

let usenet: TestUsenetRuntime

function setup(t: TestContext, overrides: Partial<Fake> = {}, options: UsenetRuntimeOptions = {}): Fake {
  const fake: Fake = {
    calls: [],
    asked: [],
    indexers: [GEEK],
    found: new Set(),
    tosho: () => new Response('nope', { status: 404 }),
    ...overrides,
  }
  const send = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    fake.calls.push(url)
    if (url.origin === 'https://feed.animetosho.net') return fake.tosho(url.searchParams.get('hash') ?? '')
    if (url.origin !== PROWLARR) throw new Error(`unexpected request: ${url.origin}`)
    if (new Headers(init?.headers).get('x-api-key') !== KEY) return new Response('unauthorized', { status: 401 })
    if (url.pathname === '/api/v1/indexer') return Response.json(fake.indexers)
    const search = url.pathname.match(/^\/(\d+)\/api$/)
    if (search) {
      fake.asked.push({ indexer: Number(search[1]), at: Date.now(), query: url.searchParams.get('q') ?? '' })
      await fake.hold
      const latency = fake.latencyMs?.(Number(search[1])) ?? 0
      if (latency) await new Promise(resolve => setTimeout(resolve, latency))
      if (fake.refuses === Number(search[1]))
        return new Response('<error code="100" description="Incorrect user credentials"/>')
      return feed(Number(search[1]), url.searchParams.get('q') ?? '', fake.found)
    }
    throw new Error(`unexpected request: ${url.pathname}`)
  }
  usenet = testUsenetRuntime(t, { fetch: send, sweep: true, ...options })
  return fake
}

const searches = (fake: Fake) =>
  fake.calls.filter(url => /^\/\d+\/api$/.test(url.pathname)).map(url => url.searchParams.get('q') ?? '')
const searchedTags = (fake: Fake, tags: string[]) => [
  ...new Set(searches(fake).map(query => tags.find(tag => query.includes(tag)) ?? query)),
]
const downloads = (fake: Fake) => fake.calls.filter(url => url.pathname.endsWith('/download'))
const hashLookups = (fake: Fake) => fake.calls.filter(url => url.origin === 'https://feed.animetosho.net')

async function relist(): Promise<void> {
  await prowlarrIndexers({ baseUrl: PROWLARR, apiKey: KEY }, undefined, true)
}

async function until(condition: () => boolean, rounds = 500): Promise<void> {
  for (let round = 0; round < rounds && !condition(); round++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'the awaited condition never held')
}

async function idle(): Promise<void> {
  for (let round = 0; round < 20; round++) await new Promise(resolve => setTimeout(resolve, 5))
}

const TAGS = ['Alpha', 'Beta', 'Gamma', 'Delta']
const STARTED = TAGS.slice(0, SWEEP_CONCURRENCY.sources)

async function summaryStored(): Promise<void> {
  for (let turn = 0; usenet.runtime.searchStore.summary() === undefined; turn++) {
    if (turn > 200_000) throw new Error('the sweep stored no summary')
    await nextTurn()
  }
}

const FIRST_DAY = Date.UTC(2026, 0, 1, 12)

/** Sweeps once a day from `FIRST_DAY`; `before` runs ahead of each day's sweep. */
async function sweepDaily(
  t: TestContext,
  results: ResultItem[],
  days: number,
  before: (day: number) => void = () => {},
): Promise<void> {
  let now = FIRST_DAY
  t.mock.method(Date, 'now', () => now)
  const settings = config()
  const sources = results.flatMap(result => result.releases ?? []).flatMap(release => release.private_sources ?? [])
  for (let day = 0; day <= days; day++) {
    now = FIRST_DAY + day * DAY
    before(day)
    const due = sources.some(source => searchSnapshot(settings, source.id).stale)
    sweepResults(settings, results, 'test')
    const finished = new Date(now).toISOString()
    if (due) await until(() => usenet.runtime.searchStore.summary()?.finished_at === finished)
    else for (let turn = 0; turn < 10; turn++) await nextTurn()
  }
}

const daysAsked = (fake: Fake, indexer: { id: number }) => [
  ...new Set(fake.asked.filter(call => call.indexer === indexer.id).map(call => (call.at - FIRST_DAY) / DAY)),
]

const askedTags = (fake: Fake) =>
  [...new Set(fake.asked.map(call => `${TAGS.find(tag => call.query.includes(tag))} ${call.indexer}`))].sort()
const storedSearch = (tag: string) => usenet.runtime.searchStore.get(FINGERPRINT, show(tag).id)!

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>()
  return { opened: promise, open: () => resolve() }
}

function storeConfig(t: TestContext, settings: Config): void {
  const files = [CONFIG_FILE, ENCRYPTED_SECRETS_FILE, SECRETS_KEY_FILE, SCHEDULE_FILE, RESULTS_FILE]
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
}

test('the sweep searches eligible sources in priority order after the hash lookups and never fetches an NZB', async t => {
  const fake = setup(t, { found: new Set(['Missing']) })
  const owned = privateRow('Owned', 'best')
  const upgrade = privateRow('Upgrade', 'upgrade')
  const missing = privateRow('Missing', 'missing')
  const fallback = publicRow('Fallback', 'partial')
  const duplicate = { ...privateRow('Upgrade', 'upgrade'), key: 'upgrade-again' }
  const tags = ['Owned', 'Upgrade', 'Missing', 'Fallback']
  sweepResults(config({ animetosho_enabled: true }), [owned, upgrade, missing, fallback.row, duplicate], 'test')
  await until(() => usenet.runtime.searchStore.summary() !== undefined)

  assert.deepEqual(searchedTags(fake, tags), ['Missing', 'Fallback', 'Upgrade', 'Owned'])
  assert.deepEqual(downloads(fake), [], 'no NZB is fetched')
  const firstSearch = fake.calls.findIndex(url => /^\/\d+\/api$/.test(url.pathname))
  assert.ok(
    fake.calls.findLastIndex(url => url.origin === 'https://feed.animetosho.net') < firstSearch,
    'every hash lookup finished before the first search',
  )
  assert.deepEqual(
    hashLookups(fake).map(url => url.searchParams.get('hash')),
    [fallback.hash],
  )
  const summary = usenet.runtime.searchStore.summary()!
  assert.deepEqual(
    { ...summary, finished_at: '' },
    {
      finished_at: '',
      searched: 4,
      with_candidates: 1,
      without_candidates: 3,
      failed: 0,
      deferred: 0,
      queries: [{ indexer: 'Geek', count: searches(fake).length }],
    },
  )
  assert.ok(Date.parse(summary.finished_at) > 0)
  assert.equal(usenetPrefetchProgress().running, false)

  fake.calls.length = 0
  sweepResults(config({ animetosho_enabled: true }), [owned, upgrade, missing, fallback.row], 'again')
  await idle()
  assert.deepEqual(searches(fake), [])
  assert.deepEqual(usenet.runtime.searchStore.summary(), summary)
})

test('the sweep does not search with the setting off, with Torrent only, without SABnzbd or without a Usenet indexer', async t => {
  const fake = setup(t)
  const results = [privateRow('Alpha')]
  for (const settings of [
    config({ prowlarr_background_search: false }),
    config({ download_mode: 'torrent_only' }),
    config({ sabnzbd_url: '' }),
    config({ prowlarr_enabled: false }),
  ]) {
    sweepResults(settings, results, 'test')
    await idle()
    assert.deepEqual(fake.calls, [], 'not even the indexer list is read')
  }

  fake.indexers = [NZB_SITE]
  sweepResults(config(), results, 'test')
  await until(() => fake.calls.length > 0)
  await idle()
  assert.deepEqual(
    fake.calls.map(url => url.pathname),
    ['/api/v1/indexer'],
    'the indexer list is read once and shows no Usenet indexer',
  )
  assert.equal(usenet.runtime.searchStore.summary(), undefined)
  assert.equal(usenetPrefetchProgress().running, false)

  usenet.restart()
  fake.calls.length = 0
  fake.indexers = 'broken' as unknown as unknown[]
  sweepResults(config(), results, 'test')
  await until(() => fake.calls.length > 0)
  await idle()
  assert.deepEqual(searches(fake), [])
  assert.equal(usenet.runtime.searchStore.summary(), undefined)
})

test('the sweep runs for private-only releases when both hash indexers are off, and reports the search stage', async t => {
  const hold = gate()
  const fake = setup(t, { hold: hold.opened })
  sweepResults(config(), [privateRow('Alpha'), privateRow('Beta')], 'test')
  await until(() => searches(fake).length > 0)
  assert.deepEqual(usenetPrefetchProgress(), {
    running: true,
    checked: 0,
    total: 0,
    search: { checked: 0, total: 2 },
  })
  hold.open()
  await until(() => usenet.runtime.searchStore.summary() !== undefined)
  assert.deepEqual(hashLookups(fake), [])
  assert.deepEqual(searchedTags(fake, ['Alpha', 'Beta']), ['Alpha', 'Beta'])
  assert.equal(usenet.runtime.searchStore.summary()?.searched, 2)
  assert.deepEqual(usenetPrefetchProgress(), { running: false, checked: 0, total: 0 })
})

test('the search stage follows the hash stage in the progress and keeps it complete', async t => {
  const hold = gate()
  const fake = setup(t, { hold: hold.opened })
  const fallback = publicRow('Fallback')
  sweepResults(config({ animetosho_enabled: true }), [privateRow('Alpha'), fallback.row], 'test')
  await until(() => searches(fake).length > 0)
  assert.deepEqual(usenetPrefetchProgress(), {
    running: true,
    checked: 2,
    total: 2,
    search: { checked: 0, total: 2 },
  })
  hold.open()
  await until(() => usenet.runtime.searchStore.summary() !== undefined)
})

test('the search stage overlaps sources across indexers while each indexer is searched 2 seconds apart', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 10, 27, 12) })
  const slow = { ...GEEK, id: 4, name: 'Slow' }
  const fake = setup(
    t,
    { found: new Set(TAGS), indexers: [GEEK, slow], latencyMs: id => (id === slow.id ? 3_000 : 500) },
    { pacing: { search: SEARCH_PACING } },
  )
  const started = Date.now()
  sweepResults(
    config(),
    TAGS.map(tag => privateRow(tag)),
    'test',
  )
  await settleOnFakeClock(t.mock.timers, summaryStored())
  const elapsed = Date.now() - started

  assert.deepEqual(searchedTags(fake, TAGS), TAGS, 'sources start in priority order')
  for (const indexer of [GEEK.id, slow.id]) {
    const marks = fake.asked.filter(entry => entry.indexer === indexer).map(entry => entry.at)
    assert.equal(marks.length, TAGS.length, 'one query per source finds its strong post')
    for (let index = 1; index < marks.length; index++)
      assert.ok(marks[index] - marks[index - 1] >= 2_000, `indexer ${indexer} was searched less than 2 seconds apart`)
  }
  assert.ok(elapsed < TAGS.length * 3_000, `the stage took ${elapsed} ms, as long as one source after the other`)
  assert.deepEqual(
    { ...usenet.runtime.searchStore.summary()!, finished_at: '' },
    {
      finished_at: '',
      searched: 4,
      with_candidates: 4,
      without_candidates: 0,
      failed: 0,
      deferred: 0,
      queries: [
        { indexer: 'Geek', count: 4 },
        { indexer: 'Slow', count: 4 },
      ],
    },
  )
})

test('a failed or still-processing hash lookup never starts a search', async t => {
  const processing = publicRow('Processing')
  const failing = publicRow('Failing')
  const absent = publicRow('Absent')
  const fake = setup(t, {
    tosho: hash =>
      hash === processing.hash
        ? Response.json({ id: 123, info_hash: hash, nzb_url: null })
        : hash === failing.hash
          ? new Response('bad request', { status: 400 })
          : new Response('nope', { status: 404 }),
  })
  sweepResults(config({ animetosho_enabled: true }), [processing.row, failing.row, absent.row], 'test')
  await until(() => usenet.runtime.searchStore.summary() !== undefined)
  assert.equal(hashLookups(fake).length, 3)
  assert.deepEqual(searchedTags(fake, ['Processing', 'Failing', 'Absent']), ['Absent'])
  assert.equal(usenet.runtime.searchStore.summary()?.searched, 1)
})

test('the sweep stops at the search limit, counts the rest as deferred, and goes on once usage ages out', async t => {
  let now = Date.UTC(2026, 10, 27, 12)
  t.mock.method(Date, 'now', () => now)
  const tags = ['Alpha', 'Beta', 'Gamma', 'Delta']
  const fake = setup(t, { found: new Set(tags) })
  const results = tags.map(tag => privateRow(tag))
  const limited = config({ prowlarr_search_limit: 2 })
  sweepResults(limited, results, 'test')
  await until(() => usenet.runtime.searchStore.summary() !== undefined)
  assert.deepEqual(searchedTags(fake, tags), ['Alpha', 'Beta'])
  assert.equal(searches(fake).length, 2, 'a strong candidate ends each search after one query')
  const first = usenet.runtime.searchStore.summary()!
  assert.deepEqual(
    { ...first, finished_at: '' },
    {
      finished_at: '',
      searched: 2,
      with_candidates: 2,
      without_candidates: 0,
      failed: 0,
      deferred: 2,
      queries: [{ indexer: 'Geek', count: 2 }],
    },
  )

  now += HOUR
  sweepResults(limited, results, 'test')
  await until(() => usenet.runtime.searchStore.summary()?.finished_at !== first.finished_at)
  assert.equal(searches(fake).length, 2)
  assert.deepEqual(
    { ...usenet.runtime.searchStore.summary()!, finished_at: '' },
    {
      finished_at: '',
      searched: 0,
      with_candidates: 0,
      without_candidates: 0,
      failed: 0,
      deferred: 2,
      queries: [],
    },
  )

  now += 25 * HOUR
  sweepResults(limited, results, 'test')
  await until(() => usenet.runtime.searchStore.summary()?.searched === 2)
  assert.deepEqual(searchedTags(fake, tags), tags)
  assert.equal(usenet.runtime.searchStore.summary()?.deferred, 0)
})

test('with one indexer failing for good, the working one keeps its schedule and finds a release posted later', async t => {
  const fake = setup(t, { indexers: [GEEK, SLUG], refuses: SLUG.id })
  await sweepDaily(t, [privateRow('Alpha')], 4, day => {
    if (day === 2) fake.found.add('Alpha')
  })
  assert.deepEqual(daysAsked(fake, GEEK), [0, 1, 4])
  const { availability } = searchSnapshot(config(), show('Alpha').id)
  assert.equal(availability.state, 'unverified')
  assert.deepEqual(
    availability.candidates?.map(candidate => candidate.indexer),
    ['Geek'],
  )
})

test('a failing indexer is retried once a sweep and named, while the working one goes to 30 days', async t => {
  const fake = setup(t, { indexers: [GEEK, SLUG], refuses: SLUG.id })
  await sweepDaily(t, [privateRow('Alpha')], 75)
  assert.deepEqual(daysAsked(fake, GEEK), [0, 1, 4, 11, 41, 71])
  assert.equal(fake.asked.filter(call => call.indexer === SLUG.id).length, 76, 'one request a day')
  const { availability } = searchSnapshot(config(), show('Alpha').id)
  assert.equal(availability.state, 'lookup_failed')
  assert.match(availability.error ?? '', /^Slug refused its API key/)
  assert.equal(storedSearch('Alpha').negative_streak, undefined, 'Slug never answered')
})

test('indexers that all answer are searched together after 1, 3, 7 and then every 30 days', async t => {
  const fake = setup(t, { indexers: [GEEK, SLUG] })
  await sweepDaily(t, [privateRow('Alpha')], 75)
  for (const indexer of [GEEK, SLUG]) assert.deepEqual(daysAsked(fake, indexer), [0, 1, 4, 11, 41, 71])
  assert.equal(storedSearch('Alpha').negative_streak, 6)
})

const LIMITED_GEEK = { ...GEEK, fields: [{ name: 'baseSettings.queryLimit', value: 8 }] }

/** Other releases take the background searches Geek may get; what they spend still counts a day later. */
function spendGeek(): void {
  for (let search = 0; search < 4; search++) usenet.runtime.searchStore.countSearch(FINGERPRINT, GEEK.id)
}

test('an indexer skipped for its daily limit stays due and is asked at the first sweep its limit allows', async t => {
  const fake = setup(t, { indexers: [LIMITED_GEEK, SLUG] })
  const streaks = new Map<number, number | undefined>()
  await sweepDaily(t, [privateRow('Alpha')], 50, day => {
    if (day) streaks.set(day - 1, storedSearch('Alpha').negative_streak)
    if ([1, 2, 3, 41, 42, 43].includes(day)) spendGeek()
  })
  assert.deepEqual(daysAsked(fake, GEEK), [0, 5, 8, 11, 45])
  assert.deepEqual(daysAsked(fake, SLUG), [0, 1, 4, 11, 41])
  assert.deepEqual(
    [0, 1, 4, 5, 8, 11, 41, 45].map(day => streaks.get(day)),
    [1, 1, 1, 2, 3, 4, 4, 5],
    'the run of absences grows once both have answered',
  )
})

test('an indexer skipped while another found a post is still asked once its limit allows', async t => {
  const fake = setup(t, { indexers: [LIMITED_GEEK, SLUG] })
  await sweepDaily(t, [privateRow('Alpha')], 9, day => {
    if (day !== 1) return
    spendGeek()
    fake.found.add('Alpha')
  })
  assert.deepEqual(daysAsked(fake, GEEK), [0, 3, 8])
  assert.deepEqual(daysAsked(fake, SLUG), [0, 1, 8])
})

test('an indexer skipped from the first search on starts its run of absences when it answers', async t => {
  const fake = setup(t, { indexers: [LIMITED_GEEK, SLUG] })
  const streaks: (number | undefined)[] = []
  await sweepDaily(t, [privateRow('Alpha')], 6, day => {
    if (day) streaks.push(storedSearch('Alpha').negative_streak)
    if (day <= 3) spendGeek()
  })
  assert.deepEqual(daysAsked(fake, GEEK), [5, 6])
  assert.deepEqual(daysAsked(fake, SLUG), [0, 1, 4])
  assert.deepEqual(streaks, [undefined, undefined, undefined, undefined, undefined, 1])
})

test('searches stored by 3.5.3 keep their results and their time, and only held-back indexers are asked at once', async t => {
  const at = (day: number) => FIRST_DAY + day * DAY
  const stored = (tag: string, searched: number, overrides: object) => ({
    source_id: show(tag).id,
    fingerprint: FINGERPRINT,
    searched_at: at(searched),
    last_attempt_at: at(searched),
    retry_at: 0,
    indexers: [GEEK, SLUG].map(({ id, name }) => ({ id, name, answered: true, at: at(searched) })),
    candidates: [],
    ...overrides,
  })
  const candidate = {
    entry_id: `2-${'a'.repeat(20)}`,
    indexer_id: 2,
    indexer: 'Geek',
    title: '[Vault] Beta (BD 1080p)',
    size: TOTAL,
    download: { link: 'link-a', file: 'Beta' },
  }
  const answered = { id: 2, name: 'Geek', answered: true }
  const records = [
    stored('Alpha', -2, { negative_streak: 3 }),
    stored('Beta', -3, { candidates: [candidate] }),
    stored('Gamma', -20, {
      last_attempt_at: at(-1),
      retry_at: at(-1) + 60_000,
      indexers: [
        { ...answered, at: at(-20) },
        { id: 5, name: 'Slug', answered: false, at: at(-1) },
      ],
    }),
    stored('Delta', -1, {
      negative_streak: 4,
      indexers: [
        { ...answered, at: at(-12) },
        { id: 5, name: 'Slug', answered: true, at: at(-1) },
      ],
    }),
  ]
  const fake = setup(t, { indexers: [GEEK, SLUG] })
  fs.writeFileSync(usenet.paths.search, JSON.stringify({ version: 1, records, usage: [] }))
  usenet.restart()

  const asked: string[][] = []
  await sweepDaily(
    t,
    TAGS.map(tag => privateRow(tag)),
    5,
    day => {
      if (day) asked.push(askedTags(fake))
      fake.asked.length = 0
      if (!day)
        assert.deepEqual(
          searchSnapshot(config(), show('Beta').id).availability.candidates?.map(({ title }) => title),
          [candidate.title],
        )
    },
  )
  asked.push(askedTags(fake))
  assert.deepEqual(asked, [
    ['Delta 2', 'Gamma 2', 'Gamma 5'],
    ['Gamma 5'],
    [],
    ['Gamma 2', 'Gamma 5'],
    ['Beta 2', 'Beta 5'],
    ['Alpha 2', 'Alpha 5'],
  ])
})

test('a superseded sweep stops reporting progress, searches nothing more and writes no summary', async t => {
  const fake = setup(t, { found: new Set(['Alpha']) })
  for (const supersede of [() => usenet.runtime.shutdown(), () => sweepResults(config(), [], 'replaced')]) {
    const hold = gate()
    fake.hold = hold.opened
    fake.calls.length = 0
    usenet.fresh()
    sweepResults(
      config(),
      TAGS.map(tag => privateRow(tag)),
      'test',
    )
    await until(() => searchedTags(fake, TAGS).length === SWEEP_CONCURRENCY.sources)
    assert.ok(usenetPrefetchProgress().search)
    supersede()
    assert.deepEqual(usenetPrefetchProgress(), { running: false, checked: 0, total: 0 })
    hold.open()
    await idle()
    assert.deepEqual(usenetPrefetchProgress(), { running: false, checked: 0, total: 0 })
    assert.deepEqual(searchedTags(fake, TAGS), STARTED, 'only the sources already started are searched')
    assert.equal(usenet.runtime.searchStore.summary(), undefined)
  }
})

test('a runtime that is shutting down starts no more sweeps, and still writes what is pending', async t => {
  const fake = setup(t, { found: new Set(['Alpha']) })
  usenet.runtime.shutdown()
  sweepResults(config(), [privateRow('Alpha'), privateRow('Beta')], 'scan finished')
  await idle()
  assert.deepEqual(usenetPrefetchProgress(), { running: false, checked: 0, total: 0 })
  assert.deepEqual(fake.calls, [], 'nothing is asked of Prowlarr')
  assert.equal(usenet.runtime.flush(), true)
})

test('clearing the scanned data stops the running sweep', async t => {
  const fake = setup(t, { found: new Set(['Alpha']) })
  storeConfig(t, config())
  testAniListRuntime(t)
  const hold = gate()
  fake.hold = hold.opened
  sweepResults(
    config(),
    TAGS.map(tag => privateRow(tag)),
    'test',
  )
  await until(() => searchedTags(fake, TAGS).length === SWEEP_CONCURRENCY.sources)
  const answer = { status: 0 }
  const response = {
    writeHead: (status: number) => {
      answer.status = status
    },
    end: () => {},
  } as unknown as ServerResponse
  const url = new URL('http://companion.test/api/scanned-data')
  await routeTable(libraryRoutes)
    .match('DELETE', url.pathname)!
    .route.handle({
      request: {} as never,
      response,
      url,
      params: [],
    })
  assert.equal(answer.status, 200)
  assert.deepEqual(usenetPrefetchProgress(), { running: false, checked: 0, total: 0 })
  hold.open()
  await idle()
  assert.deepEqual(searchedTags(fake, TAGS), STARTED, 'nothing more is searched')
  assert.equal(usenet.runtime.searchStore.summary(), undefined)
})

async function searchStatusRoute(): Promise<{ status: number; text: string }> {
  const answer = { status: 0, text: '' }
  const response = {
    writeHead: (status: number) => {
      answer.status = status
    },
    end: (data: Buffer) => {
      answer.text = data.toString('utf8')
    },
  } as unknown as ServerResponse
  const url = new URL('http://companion.test/api/prowlarr/search-status')
  const match = routeTable(downloadRoutes).match('GET', url.pathname)!
  assert.equal(match.route.access, 'session', 'the route needs a session like the other Prowlarr routes')
  await match.route.handle({ request: {} as never, response, url, params: [] })
  return answer
}

test('the search status reports eligible and pending sources and the latest summary, with no key or link', async t => {
  const fake = setup(t, { found: new Set(['Alpha']) })
  const searched = [privateRow('Alpha'), privateRow('Beta')]
  const fallback = publicRow('Fallback')
  const unknownHash = publicRow('Unknown')
  storeConfig(t, config({ animetosho_enabled: true }))
  sweepResults(loadConfig(), searched, 'test')
  await until(() => usenet.runtime.searchStore.summary() !== undefined)
  const summary = usenet.runtime.searchStore.summary()!

  sweepResults(
    config({ animetosho_enabled: true, prowlarr_background_search: false }),
    [...searched, fallback.row],
    'hashes',
  )
  await until(() => hashLookups(fake).length === 1 && !usenetPrefetchProgress().running)
  const results = [...searched, privateRow('Gamma'), fallback.row, unknownHash.row]
  await seedResults(results)
  t.after(() => seedResults([]))
  fake.calls.length = 0

  const copies = countRecordCopies(t)
  const answer = await searchStatusRoute()
  assert.equal(copies(), 0, 'the stored records are read in place, not copied')
  assert.equal(answer.status, 200)
  const body = JSON.parse(answer.text) as { ok: boolean; status: ProwlarrSearchStatus }
  assert.deepEqual(body, {
    ok: true,
    status: { eligible_sources: 4, pending_sources: 2, usenet_indexers: 1, summary },
  })
  assert.deepEqual(fake.calls, [], 'the route contacts nobody')
  for (const secret of [KEY, 'apikey', 'http', 'download', 'link'])
    assert.ok(!answer.text.includes(secret), `the response carries no ${secret}`)

  assert.equal(
    usenetSearchStatus(config({ prowlarr_background_search: false, animetosho_enabled: true }), results)
      .eligible_sources,
    4,
  )
  assert.deepEqual(usenetSearchStatus(config({ prowlarr_enabled: false }), results), {
    eligible_sources: 0,
    pending_sources: 0,
    usenet_indexers: 0,
  })
  usenet.restart()
  assert.equal(usenetSearchStatus(config(), results).usenet_indexers, null, 'the list has not been read yet')
})

test('pruning drops search records no result references and keeps those an active download still needs', async t => {
  setup(t)
  const cleanLedger = () => {
    for (const file of [LEDGER_FILE, `${LEDGER_FILE}.tmp`]) fs.rmSync(file, { force: true })
    resetOwnedRuntime()
  }
  cleanLedger()
  t.after(cleanLedger)
  const [kept, gone, downloading, imported, fallback] = ['Kept', 'Gone', 'Downloading', 'Done', 'Fallback'].map(show)
  const hash = nextHash()
  const publicSource = { id: hash, files: fallback.files }
  for (const source of [kept, gone, downloading, imported, publicSource])
    await searchSource(config(), source, { titles: ['Show'], releaseGroup: 'Vault' })
  const record = (source: PrivateSource) => usenet.runtime.searchStore.get(FINGERPRINT, source.id)
  assert.ok([kept, gone, downloading, imported, publicSource].every(source => record(source)))

  const sent = (source: PrivateSource) =>
    addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: 'http://sab.test:8080',
      state: 'accepted',
      source_hash: source.id,
      category: 'tv',
      provider: 'prowlarr',
    })
  sent(downloading)
  setDownloadPhase(sent(imported).id, 'complete')

  const results = [privateRow('Kept'), publicRow('Fallback', 'missing', hash).row]
  sweepResults(config({ download_mode: 'torrent_only' }), [], 'empty')
  assert.ok(record(gone), 'empty results prune nothing')
  sweepResults(config({ download_mode: 'torrent_only' }), results, 'prune')
  assert.ok(record(kept), 'a source the results reference is kept')
  assert.ok(record(publicSource), 'a hash the results reference is kept')
  assert.ok(record(downloading), 'a source an active download names is kept')
  assert.equal(record(gone), undefined)
  assert.equal(record(imported), undefined, 'a finished download no longer holds its record')
})

test('switching the background search on and off through the settings starts and stops the sweep', async t => {
  const hold = gate()
  const fake = setup(t, { hold: hold.opened, found: new Set(['Alpha']) })
  storeConfig(t, config({ prowlarr_background_search: false }))
  fs.writeFileSync(RESULTS_FILE, JSON.stringify({ results: TAGS.map(tag => privateRow(tag)), last_run: null }))

  saveSettings({ notify_enabled: !DEFAULT_CONFIG.notify_enabled })
  await idle()
  assert.deepEqual(fake.calls, [], 'an unrelated setting starts nothing')

  saveSettings({ prowlarr_background_search: true })
  await until(() => searchedTags(fake, TAGS).length === SWEEP_CONCURRENCY.sources)
  assert.deepEqual(usenetPrefetchProgress().search, { checked: 0, total: TAGS.length })

  saveSettings({ prowlarr_background_search: false })
  assert.deepEqual(usenetPrefetchProgress(), { running: false, checked: 0, total: 0 })
  hold.open()
  await idle()
  assert.deepEqual(searchedTags(fake, TAGS), STARTED, 'the stopped sweep searches nothing more')
  assert.equal(usenet.runtime.searchStore.summary(), undefined)

  saveSettings({ prowlarr_background_search: true })
  await until(() => usenet.runtime.searchStore.summary() !== undefined)
  assert.deepEqual(searchedTags(fake, TAGS), TAGS)
})

test('the sweep asks a Usenet indexer newly added in Prowlarr while the other answers are still fresh', async t => {
  let now = FIRST_DAY
  t.mock.method(Date, 'now', () => now)
  const fake = setup(t, { indexers: [GEEK] })
  sweepResults(config(), [privateRow('Alpha')], 'test')
  await until(() => usenet.runtime.searchStore.summary() !== undefined)
  assert.deepEqual(askedTags(fake), ['Alpha 2'])

  fake.indexers = [GEEK, SLUG]
  fake.asked.length = 0
  now += 6 * HOUR
  sweepResults(config(), [privateRow('Alpha')], 'test')
  await idle()
  assert.deepEqual(askedTags(fake), ['Alpha 5'])

  fake.indexers = [GEEK, SLUG, { ...GEEK, id: 6, name: 'Third' }]
  await relist()
  assert.equal(usenetSearchStatus(config(), [privateRow('Alpha')]).pending_sources, 1, 'the settings count it as well')
})

test('the settings do not say that Prowlarr has no Usenet indexer before its list was read', async t => {
  const fake = setup(t, { indexers: [GEEK] })
  storeConfig(t, config({ prowlarr_background_search: false, prowlarr_enabled: false }))
  await seedResults([privateRow('Alpha')])
  t.after(() => seedResults([]))
  const shown = async () =>
    expectedSearchesText((JSON.parse((await searchStatusRoute()).text) as { status: ProwlarrSearchStatus }).status)

  saveSettings({ prowlarr_enabled: true })
  assert.equal(
    await shown(),
    'For the current library: about 1 search on each Usenet indexer in Prowlarr. 1 release of 1 still needs a search.',
  )
  await until(() => fake.calls.length > 0)
  await idle()
  assert.equal(
    await shown(),
    'For the current library: about 1 search on your Usenet indexer. 1 release of 1 still needs a search.',
  )
})
