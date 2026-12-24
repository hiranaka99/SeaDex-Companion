import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import {
  applyConfigUpdate,
  credentialsProblem,
  DEFAULT_CONFIG,
  loadConfig,
  migrateConfig,
  readOnlyConfig,
} from '../server/config.js'
import { encryptSecretValues, type SecretValues } from '../server/config-secrets.js'
import { saveSettings } from '../server/config-service.js'
import { commitResults } from '../server/current-results.js'
import { CONFIG_FILE, ENCRYPTED_SECRETS_FILE, SECRETS_KEY_FILE } from '../server/paths.js'
import { prowlarrFingerprint } from '../server/prowlarr.js'
import { qbGetTorrents } from '../server/qbittorrent.js'
import { scanCoordinator } from '../server/scan-coordinator.js'
import { currentStatus } from '../server/scan-routes.js'
import { assessmentSignature, librarySignature } from '../server/scan.js'
import { startScheduler } from '../server/scheduler.js'
import { reportUsage } from '../server/usage-report.js'
import { cachedHashState, resolveUsenetHash } from '../server/usenet.js'
import { keepConfigFiles } from './support/config-files.js'
import { seasonResult, seedResults } from './support/results.js'
import { resetRuntimeForTests } from './support/runtime.js'
import { startServer } from './support/server-process.js'
import { testUsenetRuntime } from './support/usenet-runtime.js'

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

test('saving settings while the credentials cannot be read keeps every one of them', t => {
  const { restoreKey } = loseKey(t)
  saveSettings({ sonarr_url: 'http://moved.test', prowlarr_url: '', clear_secrets: ['sonarr_key'] })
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
  migrateConfig()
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
})

test('qBittorrent is not asked to sign in without the password that cannot be read', async t => {
  loseKey(t)
  const asked = t.mock.method(globalThis, 'fetch', async () => new Response('Fails.'))
  await assert.rejects(qbGetTorrents(loadConfig()), /password cannot be read/)
  assert.equal(asked.mock.callCount(), 0)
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
  assert.equal(sent.mock.callCount(), 0)
})
