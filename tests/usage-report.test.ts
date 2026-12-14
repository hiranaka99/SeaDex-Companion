import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { beforeEach, describe, test } from 'node:test'
import { applyConfigUpdate, DEFAULT_CONFIG } from '../server/config.js'
import type { Config } from '../server/types.js'
import {
  buildUsageReport,
  reportUsage,
  usageReportsOff,
  USAGE_REPORT_FILE,
  type RunningFacts,
} from '../server/usage-report.js'
import { librarySizeBand, parseUsageReport, USAGE_REPORT_FIELDS, type UsageReport } from '../shared/usage-report.js'
import { HTOSHO_REPORT_FIELDS, USAGE_APPS, type UsageApp } from '../usage-worker/apps.js'
import {
  handleRequest,
  prune,
  type D1Database,
  type D1PreparedStatement,
  type Env,
  type UsageStats,
} from '../usage-worker/handler.js'

const ENDPOINT = 'https://usage.test/v1/reports'
const INSTALL_ID = '0b5f8e8a-3c1d-4e2f-9a6b-7c8d9e0f1a2b'
const facts: RunningFacts = {
  version: '3.5.0',
  image_version: '3.4.0',
  docker: true,
  arch: 'x64',
  platform: 'linux',
  node_major: 26,
  titles: 120,
}

const config = (changes: Partial<Config> = {}): Config => ({ ...structuredClone(DEFAULT_CONFIG), ...changes })

/** A configuration with every kind of address, name and secret filled in, none of which may reach a report. */
const busyConfig = config({
  sonarr_url: 'http://sonarr.private-host.lan:8989',
  sonarr_key: 'sonarr-secret-key',
  radarr_url: 'http://radarr.private-host.lan:7878',
  arr_instances: [
    {
      id: 'anime4k',
      kind: 'sonarr',
      name: 'Sonarr 4K',
      url: 'http://sonarr4k.private-host.lan',
      key: 'sonarr4k-secret-key',
      category: 'sonarr-anime',
      sabnzbd_category: 'sonarr-anime',
      scope: DEFAULT_CONFIG.sonarr_scope,
    },
  ],
  qbittorrent_url: 'http://qbit.private-host.lan',
  qbittorrent_user: 'someone',
  qbittorrent_pass: 'qbit-password',
  prowlarr_enabled: true,
  prowlarr_url: 'http://prowlarr.private-host.lan',
  prowlarr_key: 'prowlarr-secret-key',
  webhook: 'https://discord.com/api/webhooks/1/secret-token',
  arr_tags_enabled: true,
})

/** A `fetch` that answers every request with `status` and keeps the reports it was given. */
function recordingFetch(status = 204) {
  const reports: unknown[] = []
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    reports.push(JSON.parse(String(init?.body)))
    return new Response(null, { status })
  }) as typeof globalThis.fetch
  return { fetch, reports }
}

const storedState = () => JSON.parse(readFileSync(USAGE_REPORT_FILE, 'utf8')) as { install_id: string }

describe('the usage report', () => {
  test('names the features in use and nothing that identifies the install', () => {
    const report = buildUsageReport(busyConfig, INSTALL_ID, facts)
    assert.deepEqual(parseUsageReport(report), report, 'The Worker accepts what the server builds')
    assert.equal(report.sonarr_instances, 2)
    assert.equal(report.radarr_instances, 0, 'An instance without an API key cannot be scanned')
    assert.equal(report.library_size, '50-199')
    assert.equal(report.qbittorrent, true)
    assert.equal(report.prowlarr, true)
    assert.equal(report.discord, true)
    assert.equal(report.sabnzbd, false)
    const sent = JSON.stringify(report)
    for (const secret of ['private-host', 'secret', 'someone', 'qbit-password', 'Sonarr 4K', 'anime4k'])
      assert.ok(!sent.includes(secret), `The report leaves out "${secret}"`)
  })

  test('reports library sizes and unknown platforms as bands', () => {
    assert.deepEqual([0, 1, 49, 50, 199, 200, 999, 1000, 25_000].map(librarySizeBand), [
      '0',
      '1-49',
      '1-49',
      '50-199',
      '50-199',
      '200-499',
      '500-999',
      '1000+',
      '1000+',
    ])
    const report = buildUsageReport(config(), INSTALL_ID, { ...facts, arch: 'riscv64', platform: 'freebsd' })
    assert.equal(report.arch, 'other')
    assert.equal(report.platform, 'other')
  })

  test('is refused with a missing, extra or invalid field', () => {
    const report = buildUsageReport(config(), INSTALL_ID, facts)
    const { tracker_mode: _dropped, ...missing } = report
    for (const value of [
      missing,
      { ...report, hostname: 'nas' },
      { ...report, install_id: 'not-a-uuid' },
      { ...report, version: '3.4' },
      { ...report, sonarr_instances: 12 },
      { ...report, sonarr_instances: 1.5 },
      { ...report, library_size: '120' },
      { ...report, docker: 'yes' },
      { ...report, schema: 2 },
      [report],
      null,
    ])
      assert.equal(parseUsageReport(value), null, JSON.stringify(value))
  })

  test('is on by default and the setting takes only a boolean', () => {
    assert.equal(DEFAULT_CONFIG.send_usage_data, true)
    assert.equal(applyConfigUpdate(config(), { send_usage_data: false }).send_usage_data, false)
    assert.throws(() => applyConfigUpdate(config(), { send_usage_data: 'no' }), /send_usage_data must be a boolean/)
  })

  test('is off when the setting, DO_NOT_TRACK or the missing endpoint says so', () => {
    assert.equal(usageReportsOff({ send_usage_data: true }, {}, ENDPOINT), null)
    assert.match(String(usageReportsOff({ send_usage_data: false }, {}, ENDPOINT)), /turned off/)
    assert.match(String(usageReportsOff({ send_usage_data: true }, { DO_NOT_TRACK: '1' }, ENDPOINT)), /DO_NOT_TRACK/)
    assert.equal(usageReportsOff({ send_usage_data: true }, { DO_NOT_TRACK: '0' }, ENDPOINT), null)
    assert.match(String(usageReportsOff({ send_usage_data: true }, {}, '')), /no endpoint/)
  })
})

describe('sending usage reports', () => {
  beforeEach(() => rmSync(USAGE_REPORT_FILE, { force: true }))
  const now = Date.UTC(2026, 11, 14, 12)
  const hours = (count: number) => count * 60 * 60 * 1000
  const send = (options: Parameters<typeof reportUsage>[0]) =>
    reportUsage({ config: config(), endpoint: ENDPOINT, env: {}, facts, now, ...options })

  test('sends once a day under one random ID', async () => {
    const { fetch, reports } = recordingFetch()
    assert.equal(await send({ fetch }), 'sent')
    const { install_id: installId } = storedState()
    assert.equal((reports[0] as UsageReport).install_id, installId)
    assert.equal(await send({ fetch, now: now + hours(23) }), 'not_due')
    assert.equal(await send({ fetch, now: now + hours(24) }), 'sent')
    assert.equal(reports.length, 2)
    assert.equal((reports[1] as UsageReport).install_id, installId, 'The ID is kept between reports')
  })

  test('tries again on the next check when a report is not accepted', async () => {
    assert.equal(await send(recordingFetch(503)), 'failed')
    const failing = (async () => {
      throw new Error('getaddrinfo ENOTFOUND')
    }) as typeof fetch
    assert.equal(await send({ fetch: failing, now: now + hours(1) }), 'failed')
    const { fetch, reports } = recordingFetch()
    assert.equal(await send({ fetch, now: now + hours(2) }), 'sent')
    assert.equal(reports.length, 1)
  })

  test('turned off, sends nothing and forgets the ID; turned on again, uses a new one', async () => {
    const { fetch, reports } = recordingFetch()
    await send({ fetch })
    const first = storedState().install_id
    assert.equal(await send({ fetch, config: config({ send_usage_data: false }), now: now + hours(48) }), 'off')
    assert.equal(existsSync(USAGE_REPORT_FILE), false)
    assert.equal(await send({ fetch, env: { DO_NOT_TRACK: '1' }, now: now + hours(48) }), 'off')
    assert.equal(existsSync(USAGE_REPORT_FILE), false, 'DO_NOT_TRACK makes no ID either')
    assert.equal(reports.length, 1)
    assert.equal(await send({ fetch, now: now + hours(48) }), 'sent')
    assert.notEqual(storedState().install_id, first)
  })
})

/** The rows a query answers, as plain objects (node:sqlite gives them no prototype). */
const rowsOf = (db: DatabaseSync, sql: string, values: SQLInputValue[] = []): Record<string, unknown>[] =>
  db
    .prepare(sql)
    .all(...values)
    .map(row => ({ ...row }))

/** Cloudflare's D1 binding over an in-memory SQLite database, which D1 is. */
function memoryD1(): { db: DatabaseSync; d1: D1Database } {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync(new URL('../../usage-worker/schema.sql', import.meta.url), 'utf8'))
  type Statement = D1PreparedStatement & { rows(): Record<string, unknown>[] }
  const statement = (sql: string, values: SQLInputValue[] = []): Statement => ({
    bind: (...next: unknown[]) => statement(sql, next as SQLInputValue[]),
    rows: () => rowsOf(db, sql, values),
    run: async () => statement(sql, values).rows(),
    all: async <Row>() => ({ results: statement(sql, values).rows() as Row[] }),
  })
  const d1: D1Database = {
    prepare: sql => statement(sql),
    batch: async <Row>(statements: D1PreparedStatement[]) => {
      db.exec('BEGIN')
      try {
        const results = statements.map(item => ({ results: (item as Statement).rows() as Row[] }))
        db.exec('COMMIT')
        return results
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
  return { db, d1 }
}

describe('the usage Worker', () => {
  const TOKEN = 'stats-token-of-some-length'
  const OTHER_ID = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'
  const day = (date: string) => new Date(`${date}T12:00:00Z`)
  /** A second app, so tests can tell apps apart: reports carry a colour and a flag. */
  const otherApp: UsageApp = {
    id: 'other-app',
    name: 'Other app',
    parse(value) {
      const record = value as { install_id?: unknown; version?: unknown; colour?: unknown; beta?: unknown } | null
      if (!record || typeof record.install_id !== 'string' || typeof record.version !== 'string') return null
      if (record.colour !== 'red' && record.colour !== 'blue') return null
      return {
        installId: record.install_id,
        version: record.version,
        details: { version: record.version, colour: record.colour, beta: record.beta === true },
      }
    },
    fields: [
      { key: 'colour', label: 'Colour', kind: 'category' },
      { key: 'beta', label: 'Beta', kind: 'flag' },
    ],
  }
  const apps = [...USAGE_APPS, otherApp]
  const report = (changes: Partial<UsageReport> = {}): UsageReport => ({
    ...buildUsageReport(config(), INSTALL_ID, facts),
    ...changes,
  })
  const post = (env: Env, body: unknown, when = day('2026-12-14'), path = '/v1/reports') =>
    handleRequest(
      new Request(`https://usage.test${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      env,
      when,
      apps,
    )
  const getStats = (env: Env, query = '', token = TOKEN) =>
    handleRequest(
      new Request(`https://usage.test/v1/stats${query}`, { headers: { Authorization: `Bearer ${token}` } }),
      env,
      day('2026-12-14'),
      apps,
    )

  test('keeps one row per install and per day it reported, and nothing about the sender', async () => {
    const { db, d1 } = memoryD1()
    const env: Env = { DB: d1 }
    assert.equal((await post(env, report())).status, 204)
    assert.equal((await post(env, report({ version: '3.5.1' }), undefined, '/v1/seadex-companion/reports')).status, 204)
    assert.equal((await post(env, report({ version: '3.5.1' }), day('2026-12-15'))).status, 204)
    assert.deepEqual(rowsOf(db, 'SELECT app, install_id, first_seen, last_seen FROM installs'), [
      { app: 'seadex-companion', install_id: INSTALL_ID, first_seen: '2026-12-14', last_seen: '2026-12-15' },
    ])
    assert.deepEqual(rowsOf(db, 'SELECT app, day, version FROM active_days ORDER BY day'), [
      { app: 'seadex-companion', day: '2026-12-14', version: '3.5.1' },
      { app: 'seadex-companion', day: '2026-12-15', version: '3.5.1' },
    ])
    const stored = JSON.stringify([rowsOf(db, 'SELECT * FROM installs'), rowsOf(db, 'SELECT * FROM active_days')])
    assert.ok(!stored.includes('203.0.113.9'), 'The address is not stored')
    for (const { report: saved } of rowsOf(db, 'SELECT report FROM installs'))
      assert.equal('install_id' in JSON.parse(String(saved)), false, 'The stored report leaves out the install ID')
  })

  test('refuses what is not a report of a known app', async () => {
    const env: Env = { DB: memoryD1().d1 }
    assert.equal((await post(env, '{not json')).status, 400)
    assert.equal((await post(env, { ...report(), hostname: 'nas' })).status, 400)
    assert.equal((await post(env, { ...report(), padding: 'x'.repeat(5000) })).status, 413)
    assert.equal((await post(env, report(), undefined, '/v1/other-app/reports')).status, 400, "Not the app's shape")
    assert.equal((await post(env, report(), undefined, '/v1/unknown-app/reports')).status, 404)
    assert.equal((await post(env, report(), undefined, '/v1/Other_App/reports')).status, 404)
    assert.equal((await handleRequest(new Request('https://usage.test/v1/reports'), env)).status, 405)
    assert.equal((await handleRequest(new Request('https://usage.test/v1/unknown'), env)).status, 404)
    const limited: Env = { ...env, REPORT_LIMIT: { limit: async () => ({ success: false }) } }
    assert.equal((await post(limited, report())).status, 429)
  })

  test('counts each app on its own, and only for the holder of the stats token', async () => {
    const { d1 } = memoryD1()
    assert.equal((await getStats({ DB: d1 })).status, 404, 'No token configured, no stats route')
    const env: Env = { DB: d1, STATS_TOKEN: TOKEN }
    assert.equal((await getStats(env, '', 'wrong')).status, 401)
    const stale = '9c858901-8a57-4791-81fe-4c455b099bc9'
    // An install that reports every day is one active install, however many days it reported on.
    for (const date of ['2026-12-01', '2026-12-09', '2026-12-13', '2026-12-14']) await post(env, report(), day(date))
    await post(env, report({ install_id: OTHER_ID, docker: false, arch: 'arm64' }), day('2026-12-10'))
    await post(env, report({ install_id: stale }), day('2026-10-01'))
    // The same install ID in another app is another install.
    const otherReport = { install_id: INSTALL_ID, version: '1.0.0', colour: 'red', beta: true }
    assert.equal((await post(env, otherReport, day('2026-12-14'), '/v1/other-app/reports')).status, 204)

    const seadex = (await (await getStats(env)).json()) as UsageStats
    assert.deepEqual(seadex.app, { id: 'seadex-companion', name: 'SeaDex Companion' })
    assert.deepEqual(seadex.apps, [
      { id: 'seadex-companion', name: 'SeaDex Companion' },
      { id: 'h-tosho', name: 'H-Tosho' },
      { id: 'other-app', name: 'Other app' },
    ])
    assert.deepEqual(seadex.active, { today: 1, last_7_days: 2, last_30_days: 2 })
    assert.deepEqual(seadex.installs, { total: 3, new_last_30_days: 2 })
    assert.deepEqual(seadex.breakdown.docker, { true: 1, false: 1 })
    assert.deepEqual(seadex.breakdown.arch, { arm64: 1, x64: 1 })
    assert.deepEqual(seadex.breakdown.node_major, { 26: 2 })
    assert.equal(seadex.fields.find(field => field.key === 'library_size')?.label, 'Library size (titles)')
    assert.deepEqual(seadex.daily, [
      { day: '2026-10-01', installs: 1 },
      { day: '2026-12-01', installs: 1 },
      { day: '2026-12-09', installs: 1 },
      { day: '2026-12-10', installs: 1 },
      { day: '2026-12-13', installs: 1 },
      { day: '2026-12-14', installs: 1 },
    ])

    const other = (await (await getStats(env, '?app=other-app')).json()) as UsageStats
    assert.deepEqual(other.active, { today: 1, last_7_days: 1, last_30_days: 1 })
    assert.deepEqual(other.installs, { total: 1, new_last_30_days: 1 })
    assert.deepEqual(other.breakdown, { colour: { red: 1 }, beta: { true: 1 } })
    assert.deepEqual(
      other.fields.map(field => field.key),
      ['colour', 'beta'],
    )
    assert.equal((await getStats(env, '?app=nope')).status, 404)
  })

  test("shows every field of SeaDex Companion's report on the dashboard, and nothing else", () => {
    const shown = USAGE_APPS[0].fields.map(field => field.key)
    assert.deepEqual(
      [...shown].sort(),
      USAGE_REPORT_FIELDS.filter(field => field !== 'install_id' && field !== 'schema').sort(),
    )
  })

  test("takes H-Tosho's reports at its own address and shows every field of them", async () => {
    const htosho = USAGE_APPS.find(app => app.id === 'h-tosho')
    assert.ok(htosho)
    assert.deepEqual(
      htosho.fields.map(field => field.key).sort(),
      HTOSHO_REPORT_FIELDS.filter(field => field !== 'install_id' && field !== 'schema').sort(),
    )
    const sample = {
      schema: 1,
      install_id: OTHER_ID,
      version: '2.4.0',
      install_mode: 'docker',
      image_version: '2.4.0',
      arch: 'arm64',
      platform: 'linux',
      node_major: 24,
      kavita: true,
      anilist: true,
      mangadex: false,
      myanimelist: false,
      matched_series: '50-199',
      auto_scan: true,
      match_refresh: false,
      library_path_mappings: 10,
      download_folder: true,
      download_format: 'cbz',
      downloaded_galleries: '1000+',
      hitomi: true,
      nhentai: false,
      ehentai: true,
      ehentai_account: 'exhentai',
      nhentai_api_key: false,
      followed_searches: '10-49',
      better_edition_search: true,
      protected_fields: false,
      discord: true,
      cover_history: false,
      update_checks: true,
    }
    const env: Env = { DB: memoryD1().d1, STATS_TOKEN: TOKEN }
    const path = '/v1/h-tosho/reports'
    assert.equal((await post(env, sample, undefined, path)).status, 204)
    for (const refused of [
      { ...sample, hostname: 'nas' },
      { ...sample, library_path_mappings: 11 },
      { ...sample, image_version: 'latest' },
      { ...sample, install_id: INSTALL_ID.toUpperCase() },
      Object.fromEntries(Object.entries(sample).filter(([key]) => key !== 'discord')),
      report(),
    ])
      assert.equal((await post(env, refused, undefined, path)).status, 400)
    assert.equal((await post(env, sample)).status, 400, 'H-Tosho reports do not go to the SeaDex address')

    const stats = (await (await getStats(env, '?app=h-tosho')).json()) as UsageStats
    assert.deepEqual(stats.installs, { total: 1, new_last_30_days: 1 })
    assert.deepEqual(stats.breakdown.install_mode, { docker: 1 })
    assert.deepEqual(stats.breakdown.library_path_mappings, { 10: 1 })
    assert.deepEqual(stats.breakdown.kavita, { true: 1 })
  })

  test('serves the dashboard, and every answer, under its security headers', async () => {
    const served: string[] = []
    const env: Env = {
      DB: memoryD1().d1,
      ASSETS: {
        fetch: async request => {
          served.push(new URL(request.url).pathname)
          return new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } })
        },
      },
    }
    const page = await handleRequest(new Request('https://usage.test/'), env)
    assert.equal(page.status, 200)
    assert.equal(await page.text(), '<!doctype html>')
    assert.match(String(page.headers.get('Content-Security-Policy')), /script-src 'self'/)
    assert.equal(page.headers.get('X-Content-Type-Options'), 'nosniff')
    assert.equal((await handleRequest(new Request('https://usage.test/', { method: 'POST' }), env)).status, 404)
    assert.equal((await handleRequest(new Request('https://usage.test/v1/nothing'), env)).status, 404)
    assert.deepEqual(served, ['/'], 'API paths never fall through to the files')
    const refused = await post(env, '{not json')
    assert.match(String(refused.headers.get('Content-Security-Policy')), /default-src 'none'/)
  })

  test('forgets days and installs not seen for 400 days', async () => {
    const { db, d1 } = memoryD1()
    const env: Env = { DB: d1 }
    await post(env, report(), day('2025-01-01'))
    await post(env, report({ install_id: OTHER_ID }), day('2026-12-01'))
    await prune(env, day('2026-12-14'))
    assert.deepEqual(rowsOf(db, 'SELECT install_id FROM installs'), [{ install_id: OTHER_ID }])
    assert.deepEqual(rowsOf(db, 'SELECT COUNT(*) AS count FROM active_days'), [{ count: 1 }])
  })
})
