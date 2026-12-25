import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import {
  applyConfigUpdate,
  configRevision,
  credentialsProblem,
  DEFAULT_CONFIG,
  loadConfig,
  migrateConfig,
  readOnlyConfig,
  saveConfig,
} from '../server/config.js'
import { encryptSecretValues, type SecretValues } from '../server/config-secrets.js'
import { requireReadableCredentials, saveSettings } from '../server/config-service.js'
import { DEFAULT_SCAN_SCHEDULE } from '../server/config-schedule.js'
import { commitResults } from '../server/current-results.js'
import { addDownloadRecord, setDownloadPhase } from '../server/download-store.js'
import { CONFIG_FILE, DATA_DIR, ENCRYPTED_SECRETS_FILE, SECRETS_KEY_FILE } from '../server/paths.js'
import { prowlarrFingerprint } from '../server/prowlarr.js'
import { qbGetTorrents } from '../server/qbittorrent.js'
import { scanCoordinator } from '../server/scan-coordinator.js'
import { currentStatus } from '../server/scan-routes.js'
import { assessmentSignature, librarySignature } from '../server/scan.js'
import { startScheduler } from '../server/scheduler.js'
import { reportUsage } from '../server/usage-report.js'
import { cachedHashState, resolveUsenetHash } from '../server/usenet.js'
import { missingCredentials } from '../shared/lost-credentials.js'
import { keepConfigFiles } from './support/config-files.js'
import { seasonResult, seedResults } from './support/results.js'
import { resetRuntimeForTests } from './support/runtime.js'
import { startServer } from './support/server-process.js'
import { testUsenetRuntime } from './support/usenet-runtime.js'

const SCHEDULE_FILE = join(DATA_DIR, 'scan_schedule_state.json')
const HASH = 'c'.repeat(40)
const PROWLARR = 'http://prowlarr.test'

const SETTINGS = {
  sonarr_url: 'http://sonarr.test',
  qbittorrent_url: 'http://qbit.test',
  qbittorrent_user: 'user',
  animetosho_enabled: false,
  amenzb_enabled: true,
  amenzb_url: 'https://amenzb.test',
  prowlarr_enabled: true,
  prowlarr_url: PROWLARR,
  arr_instances: [{ id: 'uhd4k', kind: 'sonarr', name: 'Sonarr 4K', url: 'http://sonarr4k.test' }],
}

const CREDENTIALS: SecretValues = {
  sonarr_key: 'sonarr-secret',
  qbittorrent_pass: 'qbit-secret',
  amenzb_key: 'amenzb-secret',
  prowlarr_key: 'prowlarr-secret',
  arr_instance_keys: { uhd4k: 'sonarr4k-secret' },
}

function savedCredentials() {
  const { sonarr_key, qbittorrent_pass, amenzb_key, prowlarr_key, arr_instances } = readOnlyConfig()
  return {
    sonarr_key,
    qbittorrent_pass,
    amenzb_key,
    prowlarr_key,
    arr_instance_keys: Object.fromEntries(arr_instances.map(({ id, key }) => [id, key])),
  }
}

/** Saves settings whose key was then lost, and answers with a way to put the key back. */
function loseKey(t: TestContext, { stored = {} }: { stored?: object } = {}): { restoreKey: () => void } {
  const key = randomBytes(32)
  keepConfigFiles(t)
  resetRuntimeForTests()
  writeFileSync(
    CONFIG_FILE,
    JSON.stringify({ ...SETTINGS, ...stored, _secrets: encryptSecretValues(CREDENTIALS, key) }),
  )
  rmSync(SECRETS_KEY_FILE, { force: true })
  assert.match(credentialsProblem() ?? '', /encryption key file .* is missing/)
  return { restoreKey: () => writeFileSync(SECRETS_KEY_FILE, key) }
}

function failNextRead(t: TestContext, file: string): { stopFailing: () => void } {
  const read = fs.readFileSync
  let failures = 1
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (path === file && failures-- > 0) throw new Error('EIO: i/o error, read')
    return Reflect.apply(read, fs, [path, ...args])
  }) as typeof fs.readFileSync
  syncBuiltinESMExports()
  const stopFailing = () => {
    fs.readFileSync = read
    syncBuiltinESMExports()
  }
  t.after(stopFailing)
  return { stopFailing }
}

async function signUp(baseUrl: string): Promise<(path: string, body?: unknown) => Promise<Response>> {
  const setup = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'administrator', password: 'correct horse battery staple' }),
  })
  assert.equal(setup.status, 201)
  const headers = { Cookie: (setup.headers.get('set-cookie') || '').split(';', 1)[0] }
  return (path, body) =>
    fetch(`${baseUrl}${path}`, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers })
}

for (const { state, keyFile, legacy, problem } of [
  { state: 'its key is missing', keyFile: null, legacy: false, problem: /encryption key file .* is missing/ },
  { state: 'its key is another one', keyFile: randomBytes(32), legacy: false, problem: /key does not match/ },
  { state: 'its key is not a key', keyFile: Buffer.from('broken'), legacy: false, problem: /no valid encryption key/ },
  { state: 'older separate credentials lost their key', keyFile: null, legacy: true, problem: /is missing/ },
])
  test(`the app starts when ${state}, says so, and has every credential back with the right key`, async t => {
    const dataDir = mkdtempSync(join(tmpdir(), 'seadex-lost-key-'))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    const key = randomBytes(32)
    const secrets = encryptSecretValues({ sonarr_key: 'secret' }, key)
    const settings = { sonarr_url: 'http://sonarr.invalid' }
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify(legacy ? settings : { ...settings, _secrets: secrets }))
    if (legacy) writeFileSync(join(dataDir, 'secrets.enc.json'), JSON.stringify(secrets))
    if (keyFile) writeFileSync(join(dataDir, '.seadex-key'), keyFile)

    const server = await startServer({ DATA_DIR: dataDir, SECRETS_KEY_FILE: '', DO_NOT_TRACK: '1' })
    t.after(() => server.stop())
    const api = await signUp(server.baseUrl)
    const shown = async () => {
      const config = await (await api('/api/config')).json()
      return [config.sonarr_url, config.sonarr_key_configured, config.notify_enabled]
    }
    const { credentials_problem: reported } = await (await api('/api/config')).json()
    assert.match(reported, problem)
    assert.deepEqual(await shown(), ['http://sonarr.invalid', false, true])
    const log = await (await api('/api/logs')).text()
    assert.equal(log.split('Saved credentials cannot be read').length, 2, 'The log says once what is wrong')
    for (const path of ['/api/scan', '/api/arr-tags/remove']) {
      const refused = await api(path, {})
      assert.equal(refused.status, 409)
      assert.match((await refused.json()).error, problem)
    }

    const saved = await api('/api/config', { notify_enabled: false })
    assert.equal(saved.status, 200)
    assert.match((await saved.json()).credentials_problem, problem)

    writeFileSync(join(dataDir, '.seadex-key'), key)
    assert.deepEqual(await shown(), ['http://sonarr.invalid', true, false])
    assert.equal((await (await api('/api/config')).json()).credentials_problem, null)
  })

for (const { state, breakSettings, problem } of [
  {
    state: 'cannot be read',
    breakSettings: (file: string) => {
      rmSync(file)
      mkdirSync(file)
    },
    problem: /config\.json cannot be read: .*Settings can only be saved once it can be/,
  },
  {
    state: 'is damaged',
    breakSettings: (file: string) => writeFileSync(file, 'by-hand-secret'),
    problem: /config\.json is damaged.*Settings can only be saved once it is repaired or moved away/,
  },
])
  test(`the app starts when config.json ${state}, saves nothing over it, and has every setting back with the file`, async t => {
    const dataDir = mkdtempSync(join(tmpdir(), 'seadex-unread-settings-'))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    const key = randomBytes(32)
    const configFile = join(dataDir, 'config.json')
    const saved = JSON.stringify({ ...SETTINGS, _secrets: encryptSecretValues(CREDENTIALS, key) })
    writeFileSync(configFile, saved)
    writeFileSync(join(dataDir, '.seadex-key'), key)
    writeFileSync(join(dataDir, 'owned_torrents.json'), JSON.stringify([HASH]))
    breakSettings(configFile)

    const server = await startServer({ DATA_DIR: dataDir, SECRETS_KEY_FILE: '', DO_NOT_TRACK: '1' })
    t.after(() => server.stop())
    const api = await signUp(server.baseUrl)
    const webhook = () =>
      fetch(`${server.baseUrl}/api/webhooks/sonarr/uhd4k`, {
        method: 'POST',
        headers: { Authorization: `Basic ${btoa('administrator:correct horse battery staple')}` },
        body: JSON.stringify({ eventType: 'Test' }),
      })
    for (const [answer, status] of [
      [await api('/api/config'), 500],
      [await api('/api/config', { sonarr_key: 'entered' }), 500],
      [await webhook(), 500],
      [await api('/api/scan', {}), 409],
    ] as const) {
      assert.equal(answer.status, status)
      assert.match((await answer.json()).error, problem)
    }
    const log = await (await api('/api/logs')).text()
    assert.match(log, /Saved settings cannot be read/)
    assert.doesNotMatch(log, /by-hand-secret/)
    assert.equal(existsSync(join(dataDir, 'owned_downloads.json')), false, 'No download is filed without its client')

    rmSync(configFile, { recursive: true })
    writeFileSync(configFile, saved)
    const config = await (await api('/api/config')).json()
    assert.deepEqual(
      [config.sonarr_url, config.sonarr_key_configured, config.credentials_problem],
      [SETTINGS.sonarr_url, true, null],
    )
    assert.equal((await webhook()).status, 204)
    assert.equal((await api('/api/config', { notify_enabled: false })).status, 200)
  })

test('one failed read of config.json is tried again, and no save replaces the settings meanwhile', t => {
  const { restoreKey } = loseKey(t)
  restoreKey()
  const stored = readFileSync(CONFIG_FILE, 'utf8')
  failNextRead(t, CONFIG_FILE)

  assert.throws(() => saveSettings({ sonarr_key: 'entered' }), /config\.json cannot be read: EIO/)
  assert.throws(() => saveConfig(DEFAULT_CONFIG), /config\.json cannot be read: EIO/)
  migrateConfig()
  assert.equal(readFileSync(CONFIG_FILE, 'utf8'), stored)
  const revision = configRevision()
  t.mock.timers.enable({ apis: ['setInterval'] })
  const scheduler = startScheduler()
  t.after(() => {
    clearInterval(scheduler)
    rmSync(SCHEDULE_FILE, { force: true })
    resetRuntimeForTests()
  })
  t.mock.timers.tick(5_000)
  assert.notEqual(configRevision(), revision)
  assert.equal(readOnlyConfig().sonarr_url, SETTINGS.sonarr_url)
  assert.deepEqual(savedCredentials(), CREDENTIALS)
})

test('a missing config.json is a new install, whose settings can be saved', t => {
  keepConfigFiles(t)
  rmSync(CONFIG_FILE, { force: true })
  saveSettings({ sonarr_url: 'http://sonarr.test' })
  assert.equal(credentialsProblem(), null)
  assert.equal(JSON.parse(readFileSync(CONFIG_FILE, 'utf8')).sonarr_url, 'http://sonarr.test')
})

test('saving settings while the credentials cannot be read keeps every one of them', t => {
  const { restoreKey } = loseKey(t)
  const { stopFailing } = failNextRead(t, CONFIG_FILE)
  saveSettings({ sonarr_url: 'http://moved.test', prowlarr_url: '', clear_secrets: ['sonarr_key'] })
  stopFailing()
  migrateConfig()
  assert.equal(readOnlyConfig().sonarr_url, 'http://moved.test')
  assert.equal(existsSync(SECRETS_KEY_FILE), false, 'No other key takes the place of the lost one')
  restoreKey()
  assert.equal(credentialsProblem(), null)
  assert.deepEqual(savedCredentials(), CREDENTIALS)
})

test('a credential written into config.json by hand works beside unreadable ones without replacing them', t => {
  const { restoreKey } = loseKey(t, { stored: { radarr_key: 'by-hand' } })
  assert.equal(readOnlyConfig().radarr_key, 'by-hand')
  saveSettings({ notify_enabled: false })
  assert.equal(readOnlyConfig().radarr_key, 'by-hand')
  restoreKey()
  assert.deepEqual(savedCredentials(), CREDENTIALS)
  assert.equal(readOnlyConfig().radarr_key, 'by-hand')
})

test('separate credentials of an older version are not migrated while they cannot be read', t => {
  keepConfigFiles(t)
  const key = randomBytes(32)
  writeFileSync(CONFIG_FILE, JSON.stringify({ ...SETTINGS, radarr_key: 'by-hand' }))
  writeFileSync(ENCRYPTED_SECRETS_FILE, JSON.stringify(encryptSecretValues(CREDENTIALS, key)))
  rmSync(SECRETS_KEY_FILE, { force: true })
  const stored = readFileSync(CONFIG_FILE, 'utf8')
  migrateConfig()
  assert.equal(readFileSync(CONFIG_FILE, 'utf8'), stored, 'The migration waits')
  saveSettings({ notify_enabled: false })
  writeFileSync(SECRETS_KEY_FILE, key)
  assert.deepEqual(savedCredentials(), CREDENTIALS)
  migrateConfig()
  rmSync(ENCRYPTED_SECRETS_FILE)
  assert.deepEqual(savedCredentials(), CREDENTIALS)
})

for (const [entered, read] of [
  [{ sonarr_key: 'entered' }, () => loadConfig().sonarr_key],
  [{ arr_instances: [{ ...SETTINGS.arr_instances[0], key: 'entered' }] }, () => loadConfig().arr_instances[0].key],
] as const)
  test(`entering a new ${Object.keys(entered)[0]} replaces the credentials that could not be read`, t => {
    loseKey(t)
    saveSettings(entered)
    assert.equal(credentialsProblem(), null)
    writeFileSync(CONFIG_FILE, `${readFileSync(CONFIG_FILE, 'utf8')}\n`)
    assert.equal(read(), 'entered', 'It is read back from the file with the new key')
    assert.equal(loadConfig().qbittorrent_pass, '')
  })

const rereadConfig = () => writeFileSync(CONFIG_FILE, `${readFileSync(CONFIG_FILE, 'utf8')}\n`)
const missing = () => missingCredentials(readOnlyConfig()).map(({ label }) => label)

test('credentials lost with the key stay named until each is entered again, whatever else is saved', t => {
  loseKey(t)
  const lost = ['Sonarr API key', 'qBittorrent password', 'AmeNZB API key', 'Prowlarr API key']
  assert.deepEqual(missing(), [...lost, 'Discord webhook', 'Sonarr 4K API key'])
  saveSettings({ sonarr_key: 'entered', clear_secrets: ['webhook'] })
  rereadConfig()
  assert.deepEqual(missing(), [...lost.slice(1), 'Sonarr 4K API key'])
  saveSettings({ qbittorrent_pass: 'entered', amenzb_enabled: false, notify_enabled: false })
  rereadConfig()
  assert.deepEqual(missing(), ['Prowlarr API key', 'Sonarr 4K API key'])
  saveSettings({ prowlarr_key: 'entered', arr_instances: [], amenzb_enabled: true })
  assert.deepEqual(missing(), ['AmeNZB API key'], 'A service switched on again still misses its key')
  saveSettings({ clear_secrets: ['amenzb_key'], sonarr_key: 'other' })
  rereadConfig()
  assert.deepEqual(readOnlyConfig().lost_credentials, [])
  const { sonarr_key, qbittorrent_pass, prowlarr_key } = readOnlyConfig()
  assert.deepEqual([sonarr_key, qbittorrent_pass, prowlarr_key], ['other', 'entered', 'entered'])
})

test('only the credentials that were saved are missing when their key is lost', t => {
  const { restoreKey } = loseKey(t)
  restoreKey()
  saveSettings({ notify_enabled: true, clear_secrets: ['qbittorrent_pass', 'amenzb_key'] })
  assert.deepEqual(missing(), [])
  rmSync(SECRETS_KEY_FILE)
  assert.deepEqual(missing(), ['Sonarr API key', 'Prowlarr API key', 'Sonarr 4K API key'])
  saveSettings({ prowlarr_key: 'entered' })
  rmSync(SECRETS_KEY_FILE)
  assert.deepEqual(
    missing(),
    ['Sonarr API key', 'Prowlarr API key', 'Sonarr 4K API key'],
    'A second loss adds to the first',
  )
  assert.doesNotMatch(readFileSync(CONFIG_FILE, 'utf8'), /secret"|entered/)
})

test('a key file that holds no key is never overwritten, and the saved credentials stay', t => {
  const { restoreKey } = loseKey(t)
  writeFileSync(SECRETS_KEY_FILE, 'broken')
  assert.throws(() => saveSettings({ sonarr_key: 'entered' }), /no valid encryption key/)
  assert.equal(readFileSync(SECRETS_KEY_FILE, 'utf8'), 'broken')
  restoreKey()
  assert.deepEqual(savedCredentials(), CREDENTIALS)
})

test('cached Usenet answers outlast credentials that cannot be read', async t => {
  const { restoreKey } = loseKey(t)
  const readable = applyConfigUpdate(DEFAULT_CONFIG, { ...SETTINGS, ...CREDENTIALS, arr_instances: [] })
  const { runtime: usenet } = testUsenetRuntime(t, {
    fetch: async () => new Response('<rss><channel></channel></rss>'),
  })
  await resolveUsenetHash(readable, HASH)
  const answered = cachedHashState(readable, HASH)
  assert.notEqual(answered, 'not_checked')
  const fingerprint = prowlarrFingerprint({ baseUrl: PROWLARR, apiKey: CREDENTIALS.prowlarr_key! })
  usenet.searchStore.put({
    source_id: HASH,
    fingerprint,
    searched_at: Date.now(),
    last_attempt_at: Date.now(),
    retry_at: 0,
    indexers: [],
    candidates: [],
  })

  usenet.configChanged(undefined, readOnlyConfig())
  saveSettings({ animetosho_enabled: true, prowlarr_enabled: false })
  saveSettings({ animetosho_enabled: false, prowlarr_enabled: true })
  restoreKey()
  usenet.configChanged(undefined, readOnlyConfig())
  assert.equal(cachedHashState(readOnlyConfig(), HASH), answered)
  assert.ok(usenet.searchStore.get(fingerprint, HASH))

  rmSync(SECRETS_KEY_FILE)
  saveSettings({ sonarr_key: 'entered' })
  rereadConfig()
  usenet.configChanged(undefined, readOnlyConfig())
  saveSettings({ amenzb_key: CREDENTIALS.amenzb_key, prowlarr_key: CREDENTIALS.prowlarr_key })
  assert.equal(cachedHashState(readOnlyConfig(), HASH), answered)
  assert.ok(usenet.searchStore.get(fingerprint, HASH))
  saveSettings({ prowlarr_key: 'another' })
  assert.equal(usenet.searchStore.get(fingerprint, HASH), undefined)
})

test('qBittorrent is not asked to sign in without the password that cannot be read', async t => {
  loseKey(t)
  const asked = t.mock.method(globalThis, 'fetch', async () => new Response('Fails.'))
  await assert.rejects(qbGetTorrents(loadConfig()), /password cannot be read/)
  assert.equal(asked.mock.callCount(), 0)

  saveSettings({ sonarr_key: 'entered' })
  rereadConfig()
  await assert.rejects(qbGetTorrents(loadConfig()), /password cannot be read/)
  saveSettings({ notify_enabled: false, qbittorrent_pass: '' })
  await assert.rejects(qbGetTorrents(loadConfig()), /password cannot be read/)
  assert.equal(asked.mock.callCount(), 0)
})

for (const { state, stored, changes, password } of [
  { state: 'the password is entered', stored: {}, changes: { qbittorrent_pass: 'entered' }, password: 'entered' },
  { state: 'it is said to have none', stored: {}, changes: { clear_secrets: ['qbittorrent_pass'] }, password: '' },
  { state: 'it is used without a username', stored: { qbittorrent_user: '' }, changes: {}, password: '' },
])
  test(`qBittorrent is asked to sign in after its credentials were lost once ${state}`, async t => {
    loseKey(t, { stored })
    saveSettings({ sonarr_key: 'entered', ...changes })
    rereadConfig()
    const signIns: (string | null)[] = []
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/auth/login')) return Response.json([])
      signIns.push((init!.body as URLSearchParams).get('password'))
      return new Response('Ok.')
    })
    assert.deepEqual(await qbGetTorrents(loadConfig()), [])
    assert.deepEqual(signIns, [password])
  })

test('scans and imports wait until every Sonarr and Radarr key lost is entered again, and for no other', async t => {
  const { restoreKey } = loseKey(t)
  restoreKey()
  const config = loadConfig()
  await commitResults([seasonResult({ library_key: 'Sonarr:item1', season: 1 })], '2026-03-04T05:06:07.000Z', {
    assessment: assessmentSignature(config),
    library: librarySignature(config),
  })
  t.after(async () => {
    await seedResults([])
    resetRuntimeForTests()
  })
  rmSync(SECRETS_KEY_FILE)
  saveSettings({ sonarr_key: 'entered', clear_secrets: ['prowlarr_key'] })
  rereadConfig()
  assert.throws(requireReadableCredentials, /Enter the Sonarr 4K API key again/)
  assert.equal(currentStatus().settings_changed, false)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const scheduler = startScheduler()
  t.after(() => clearInterval(scheduler))
  const before = scanCoordinator().statusFields().scan_revision
  scanCoordinator().queueImport({ id: 'sonarr' }, 1, 1)
  t.mock.timers.tick(5_000)
  await nextTurn()
  assert.equal(scanCoordinator().statusFields().scan_revision, before)

  saveSettings({ arr_instances: [{ ...SETTINGS.arr_instances[0], key: 'entered' }] })
  assert.deepEqual(missing(), ['qBittorrent password', 'AmeNZB API key', 'Discord webhook'])
  requireReadableCredentials()
  assert.equal(currentStatus().settings_changed, false)
})

test('queued scans wait until the credentials can be read', async t => {
  loseKey(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const scheduler = startScheduler()
  t.after(() => clearInterval(scheduler))
  const before = scanCoordinator().statusFields().scan_revision
  scanCoordinator().queueImport({ id: 'sonarr' }, 1, 1)
  t.mock.timers.tick(5_000)
  await nextTurn()
  const { scan_revision, webhook_scan } = scanCoordinator().statusFields()
  assert.equal(scan_revision, before)
  assert.equal(webhook_scan.queued, true)
  resetRuntimeForTests()
})

test('import follow-through asks neither Sonarr, Radarr nor a client while the credentials cannot be read', async t => {
  loseKey(t, { stored: { radarr_url: 'http://radarr.test', radarr_key: 'by-hand' } })
  const ledger = join(DATA_DIR, 'owned_downloads.json')
  t.after(() => {
    rmSync(ledger, { force: true })
    resetRuntimeForTests()
  })
  const { id } = addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    state: 'accepted',
    source_hash: HASH,
    endpoint: 'qbit',
    category: 'radarr-anime',
    card: { title: 'Movie', season: null, part: '', release_group: 'Best', tracker: 'Nyaa', size: 100 },
    labels: ['Movie [Best]'],
    rows: [],
    library: [{ key: 'Radarr:item10', season: null, part: '', group: 'Best' }],
  })
  setDownloadPhase(id, 'seeding')
  const asked = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }))
  t.mock.timers.enable({ apis: ['setInterval'] })
  const scheduler = startScheduler()
  t.after(() => clearInterval(scheduler))
  t.mock.timers.tick(5_000)
  for (let turn = 0; turn < 20; turn++) await nextTurn()
  assert.equal(asked.mock.callCount(), 0)
})

const DUE = Date.now() / 1000 - 3600

/** An app that was stopped during a scheduled scan, with another one due since. */
function leaveScheduleDue(t: TestContext, missed_run: 'run_once' | 'skip' = 'run_once') {
  const { restoreKey } = loseKey(t, { stored: { scan_schedule: { ...DEFAULT_SCAN_SCHEDULE, missed_run } } })
  t.after(() => {
    rmSync(SCHEDULE_FILE, { force: true })
    resetRuntimeForTests()
  })
  const signature = JSON.stringify(readOnlyConfig().scan_schedule)
  const state = { signature, next: DUE, pending: false, running: true }
  writeFileSync(SCHEDULE_FILE, JSON.stringify(state))
  return {
    restoreKey,
    state,
    savedState: () => JSON.parse(readFileSync(SCHEDULE_FILE, 'utf8')),
    async started() {
      const triggers: string[] = []
      await scanCoordinator().runDue(readOnlyConfig, async (_config, trigger) => void triggers.push(trigger))
      return triggers
    },
  }
}

test('a scheduled scan due or interrupted at a start without the key runs once the key is back', async t => {
  const { restoreKey, state, savedState, started } = leaveScheduleDue(t)
  clearInterval(startScheduler())
  assert.deepEqual(savedState(), state)
  saveSettings({ notify_enabled: false })
  assert.deepEqual(savedState(), state)
  restoreKey()
  assert.deepEqual(await started(), ['scheduled'])
})

test('a start without the key skips a missed scheduled scan when the schedule says so', async t => {
  const { restoreKey, savedState, started } = leaveScheduleDue(t, 'skip')
  clearInterval(startScheduler())
  assert.ok(savedState().next > DUE + 3600)
  restoreKey()
  assert.deepEqual(await started(), [])
})

for (const { missed_run, runs } of [
  { missed_run: 'run_once', runs: ['scheduled'] },
  { missed_run: 'skip', runs: [] },
] as const)
  test(`a start without readable settings keeps a missed scan, which "${missed_run}" settles once they can be read`, async t => {
    const { restoreKey, state, savedState, started } = leaveScheduleDue(t, missed_run)
    restoreKey()
    const stored = readFileSync(CONFIG_FILE, 'utf8')
    writeFileSync(CONFIG_FILE, 'broken')
    t.mock.timers.enable({ apis: ['setInterval'] })
    const scheduler = startScheduler()
    t.after(() => clearInterval(scheduler))
    t.mock.timers.tick(5_000)
    assert.deepEqual(savedState(), state)
    assert.equal(scanCoordinator().statusFields().next_check, DUE)
    writeFileSync(CONFIG_FILE, stored)
    if (missed_run === 'skip') {
      t.mock.timers.tick(5_000)
      const { running, next_check } = scanCoordinator().statusFields()
      assert.equal(running, false)
      assert.notEqual(next_check, DUE)
    }
    assert.deepEqual(await started(), runs)
  })

test('settings saved after the key went missing keep a due scheduled scan, but may turn it off', async t => {
  const { restoreKey, started } = leaveScheduleDue(t)
  restoreKey()
  clearInterval(startScheduler())
  rmSync(SECRETS_KEY_FILE)
  saveSettings({ notify_enabled: false })
  assert.equal(scanCoordinator().statusFields().next_check, DUE)
  saveSettings({ scan_schedule: { ...DEFAULT_SCAN_SCHEDULE, enabled: false } })
  assert.equal(scanCoordinator().statusFields().next_check, null)
  restoreKey()
  assert.deepEqual(await started(), [])
})

for (const { file, legacy } of [
  { file: SECRETS_KEY_FILE, legacy: false },
  { file: ENCRYPTED_SECRETS_FILE, legacy: true },
])
  test(`one failed read of ${legacy ? 'the older credentials file' : 'the key file'} is tried again, and replaces nothing`, t => {
    const { restoreKey } = loseKey(t)
    if (legacy) {
      const { _secrets, ...settings } = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
      writeFileSync(ENCRYPTED_SECRETS_FILE, JSON.stringify(_secrets))
      writeFileSync(CONFIG_FILE, JSON.stringify(settings))
    }
    restoreKey()
    failNextRead(t, file)

    assert.match(credentialsProblem() ?? '', /cannot be read: EIO/)
    saveSettings({ notify_enabled: false })
    assert.throws(() => saveSettings({ sonarr_key: 'entered' }), /cannot be read: EIO/)
    const revision = configRevision()
    t.mock.timers.enable({ apis: ['setInterval'] })
    const scheduler = startScheduler()
    t.after(() => {
      clearInterval(scheduler)
      rmSync(SCHEDULE_FILE, { force: true })
      resetRuntimeForTests()
    })
    t.mock.timers.tick(5_000)
    assert.equal(credentialsProblem(), null)
    assert.notEqual(configRevision(), revision, 'A reload of the page is not answered from its cache')
    assert.deepEqual(savedCredentials(), CREDENTIALS)
  })

test('the library is not called outdated because its credentials cannot be read', async t => {
  const { restoreKey } = loseKey(t)
  restoreKey()
  const config = loadConfig()
  await commitResults([seasonResult({ library_key: 'Sonarr:item1', season: 1 })], '2026-03-04T05:06:07.000Z', {
    assessment: assessmentSignature(config),
    library: librarySignature(config),
  })
  t.after(() => seedResults([]))
  rmSync(SECRETS_KEY_FILE)
  assert.equal(currentStatus().settings_changed, false)
})

test('no usage report is sent about services whose credentials cannot be read', async t => {
  loseKey(t)
  const sent = t.mock.fn(async () => new Response(null, { status: 204 }))
  assert.equal(await reportUsage({ endpoint: 'https://usage.test', env: {}, fetch: sent }), 'not_due')
  saveSettings({ sonarr_key: 'entered' })
  assert.equal(await reportUsage({ endpoint: 'https://usage.test', env: {}, fetch: sent }), 'not_due')
  assert.equal(sent.mock.callCount(), 0)
})

test('no usage report is sent about settings that cannot be read', async t => {
  loseKey(t)
  writeFileSync(CONFIG_FILE, 'broken')
  const sent = t.mock.fn(async () => new Response(null, { status: 204 }))
  assert.equal(await reportUsage({ endpoint: 'https://usage.test', env: {}, fetch: sent }), 'not_due')
  assert.equal(sent.mock.callCount(), 0)
})
