import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { beforeEach, describe, test } from 'node:test'
import { applyConfigUpdate, DEFAULT_CONFIG } from '../server/config.js'
import { saveSettings } from '../server/config-service.js'
import type { Config } from '../server/types.js'
import {
  buildUsageReport,
  reportUsage,
  usageReportsOff,
  USAGE_REPORT_FILE,
  type RunningFacts,
} from '../server/usage-report.js'
import { librarySizeBand, parseUsageReport, type UsageReport } from '../shared/usage-report.js'
import { committedTitleCount } from '../server/current-results.js'
import { seasonResult, seedResults } from './support/results.js'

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

  test('counts titles as the library counts its cards, not one per season', async () => {
    await seedResults([
      seasonResult({
        arr: 'Sonarr',
        key: 'Sonarr:1:1',
        library_key: 'Sonarr:1',
        title: 'Show',
        group_id: 10,
        season: 1,
      }),
      seasonResult({
        arr: 'Sonarr',
        key: 'Sonarr:1:2',
        library_key: 'Sonarr:1',
        title: 'Show',
        group_id: 10,
        season: 2,
      }),
      seasonResult({
        arr: 'Sonarr',
        key: 'Sonarr:1:3',
        library_key: 'Sonarr:1',
        title: 'Show',
        group_id: 10,
        season: 3,
      }),
      seasonResult({
        arr: 'Radarr',
        key: 'Radarr:7:0',
        library_key: 'Radarr:7',
        title: 'Film',
        group_id: 20,
        season: 0,
      }),
    ])
    assert.equal(committedTitleCount(), 2)
    await seedResults([])
    assert.equal(committedTitleCount(), 0)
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

  test('forgets the ID as soon as the setting is saved off, and uses a new one when it is saved on again', async () => {
    const { fetch, reports } = recordingFetch()
    assert.equal(await send({ fetch }), 'sent')
    saveSettings({ send_usage_data: false })
    assert.equal(existsSync(USAGE_REPORT_FILE), false)
    saveSettings({ send_usage_data: true })
    assert.equal(await send({ fetch, now: now + hours(1) }), 'sent')
    const [first, second] = reports as UsageReport[]
    assert.notEqual(second.install_id, first.install_id)
  })

  test('does not bring the ID back when the setting is turned off while a report is on its way', async () => {
    const { fetch } = recordingFetch()
    const turnedOffMeanwhile = (async (...request: Parameters<typeof fetch>) => {
      saveSettings({ send_usage_data: false })
      return fetch(...request)
    }) as typeof fetch
    try {
      assert.equal(await send({ fetch: turnedOffMeanwhile }), 'sent')
      assert.equal(existsSync(USAGE_REPORT_FILE), false)
    } finally {
      saveSettings({ send_usage_data: true })
    }
  })
})
