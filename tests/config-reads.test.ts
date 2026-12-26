import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs, { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { test, type TestContext } from 'node:test'
import {
  DEFAULT_CONFIG,
  loadConfig,
  publicConfig,
  readOnlyConfig,
  saveConfig,
  migrateConfig,
} from '../server/config.js'
import { encryptSecretValues } from '../server/config-secrets.js'
import { CONFIG_FILE, SECRETS_KEY_FILE } from '../server/paths.js'
import type { Config } from '../server/types.js'
import { keepConfigFiles } from './support/config-files.js'
import { onFullDisk } from './support/full-disk.js'
import { failingWrites } from './support/failing-writes.js'

function watchReads(t: TestContext) {
  const counts = { reads: new Map<string, number>(), failedStats: 0, copies: 0 }
  const read = fs.readFileSync
  const stat = fs.statSync
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    counts.reads.set(String(path), (counts.reads.get(String(path)) ?? 0) + 1)
    return Reflect.apply(read, fs, [path, ...args])
  }) as typeof fs.readFileSync
  fs.statSync = ((...args: unknown[]) => {
    try {
      return Reflect.apply(stat, fs, args)
    } catch (error) {
      counts.failedStats++
      throw error
    }
  }) as typeof fs.statSync
  syncBuiltinESMExports()
  const clone = globalThis.structuredClone
  t.mock.method(globalThis, 'structuredClone', (value: unknown, options?: StructuredSerializeOptions) => {
    counts.copies++
    return clone(value, options)
  })
  t.after(() => {
    fs.readFileSync = read
    fs.statSync = stat
    syncBuiltinESMExports()
  })
  return {
    readsOf: (file: string) => counts.reads.get(file) ?? 0,
    failedStats: () => counts.failedStats,
    copies: () => counts.copies,
    reset() {
      counts.reads.clear()
      counts.failedStats = 0
      counts.copies = 0
    },
  }
}

test('an unchanged configuration is read without copying it, reading a file or a failed stat', t => {
  keepConfigFiles(t)
  saveConfig({ ...DEFAULT_CONFIG, sonarr_url: 'http://sonarr', sonarr_key: 'secret' })
  readOnlyConfig()
  const watched = watchReads(t)
  const config = readOnlyConfig()
  assert.equal(config.sonarr_key, 'secret')
  assert.equal(watched.copies(), 0, 'A read-only reader gets the shared configuration, not a copy')
  assert.equal(watched.readsOf(CONFIG_FILE) + watched.readsOf(SECRETS_KEY_FILE), 0)
  assert.equal(watched.failedStats(), 0)
})

test('the read right after a save takes the saved configuration without reading it back', t => {
  keepConfigFiles(t)
  saveConfig({ ...DEFAULT_CONFIG, sonarr_url: 'http://first', sonarr_key: 'first-secret' })
  const watched = watchReads(t)
  saveConfig({ ...loadConfig(), sonarr_url: 'http://second/', sonarr_key: 'second-secret' })
  watched.reset()
  assert.equal(readOnlyConfig().sonarr_url, 'http://second', 'The saved configuration reads as a read from disk would')
  assert.equal(readOnlyConfig().sonarr_key, 'second-secret')
  assert.equal(loadConfig().sonarr_key, 'second-secret')
  assert.equal(watched.readsOf(CONFIG_FILE), 0, 'The configuration is not read back from disk')
  assert.equal(watched.readsOf(SECRETS_KEY_FILE), 0, 'The credentials are not decrypted again')
})

test('a configuration or key replaced outside the app is read again, and the key only when it changed', t => {
  keepConfigFiles(t)
  saveConfig({ ...DEFAULT_CONFIG, sonarr_key: 'first-secret' })
  assert.equal(readOnlyConfig().sonarr_key, 'first-secret')

  const key = randomBytes(32)
  writeFileSync(SECRETS_KEY_FILE, key.toString('hex'))
  writeFileSync(CONFIG_FILE, JSON.stringify({ _secrets: encryptSecretValues({ sonarr_key: 'second-secret' }, key) }))
  assert.equal(readOnlyConfig().sonarr_key, 'second-secret', 'A replaced key and configuration are read again')

  const watched = watchReads(t)
  writeFileSync(
    CONFIG_FILE,
    JSON.stringify({ sonarr_url: 'http://edited', _secrets: encryptSecretValues({ sonarr_key: 'third-secret' }, key) }),
  )
  assert.equal(loadConfig().sonarr_url, 'http://edited', 'A configuration edited by hand is read again')
  assert.equal(readOnlyConfig().sonarr_key, 'third-secret')
  assert.equal(watched.readsOf(SECRETS_KEY_FILE), 0, 'An unchanged key file is not read again')
})

test('the shared configuration cannot be modified, and every loaded copy is its reader’s own', t => {
  keepConfigFiles(t)
  saveConfig({ ...DEFAULT_CONFIG, sonarr_url: 'http://sonarr' })
  const shared = readOnlyConfig()
  assert.throws(() => {
    ;(shared as Config).sonarr_url = 'http://changed'
  }, TypeError)
  assert.throws(() => shared.sonarr_scope.include_tags.push('changed'), TypeError)

  const copy = loadConfig()
  copy.sonarr_url = 'http://mine'
  copy.sonarr_scope.include_tags.push('mine')
  assert.equal(loadConfig().sonarr_url, 'http://sonarr', 'One copy does not change another')
  assert.deepEqual(loadConfig().sonarr_scope.include_tags, [])
  assert.equal(readOnlyConfig().sonarr_url, 'http://sonarr', 'A copy does not change the shared configuration')
  assert.deepEqual(readOnlyConfig().sonarr_scope.include_tags, [])
})

function loadedSchedule(stored: Record<string, unknown>): Config['scan_schedule'] {
  writeFileSync(CONFIG_FILE, JSON.stringify(stored))
  return loadConfig().scan_schedule
}

const DAILY = {
  enabled: true,
  mode: 'interval',
  interval_minutes: 1440,
  times: ['03:00'],
  weekdays: [0],
  timezone: 'UTC',
}

test('a new install loads with one automatic scan a day', t => {
  keepConfigFiles(t)
  rmSync(CONFIG_FILE, { force: true })
  assert.partialDeepStrictEqual(loadConfig().scan_schedule, DAILY)
  assert.partialDeepStrictEqual(JSON.parse(JSON.stringify(publicConfig(loadConfig()))).scan_schedule, DAILY)
  assert.partialDeepStrictEqual(loadedSchedule({ sonarr_url: 'http://sonarr' }), DAILY)
})

test('an unusable interval loads as 24 hours when the schedule does not run by it', t => {
  keepConfigFiles(t)
  for (const interval_minutes of [undefined, null, 0, -30, 3, 7.5, 600_000, 'often'])
    for (const schedule of [
      { enabled: false, mode: 'interval' },
      { enabled: true, mode: 'daily', times: ['04:00'] },
    ])
      assert.partialDeepStrictEqual(
        loadedSchedule({ scan_schedule: { ...schedule, interval_minutes } }),
        { ...schedule, interval_minutes: 1440 },
        JSON.stringify({ ...schedule, interval_minutes }),
      )
  assert.equal(loadedSchedule({ scan_schedule: { enabled: false, interval_minutes: 45 } }).interval_minutes, 45)
  assert.throws(() => loadedSchedule({ scan_schedule: { enabled: true, interval_minutes: 0 } }), /between 5 and 525600/)
})

test('credentials a full disk refused can be saved once space is freed', async t => {
  keepConfigFiles(t)
  rmSync(CONFIG_FILE, { force: true })
  rmSync(SECRETS_KEY_FILE, { force: true })
  const config = { ...DEFAULT_CONFIG, sonarr_url: 'http://sonarr', sonarr_key: 'secret' }
  await assert.rejects(
    onFullDisk(() => saveConfig(config)),
    /ENOSPC/,
  )
  assert.equal(existsSync(SECRETS_KEY_FILE), false)
  saveConfig(config)
  assert.equal(loadConfig().sonarr_key, 'secret')

  const key = readFileSync(SECRETS_KEY_FILE)
  await assert.rejects(
    onFullDisk(() => saveConfig({ ...config, sonarr_key: 'another' })),
    /ENOSPC/,
  )
  assert.deepEqual(readFileSync(SECRETS_KEY_FILE), key, 'The key of saved credentials stays')
})

test('settings are migrated only when asked, and an interrupted save keeps settings and credentials together', async t => {
  keepConfigFiles(t)
  writeFileSync(CONFIG_FILE, JSON.stringify({ sonarr_url: 'http://old', sonarr_key: 'old-secret' }))
  const original = readFileSync(CONFIG_FILE, 'utf8')
  assert.equal(loadConfig().sonarr_key, 'old-secret')
  assert.equal(readFileSync(CONFIG_FILE, 'utf8'), original, 'Reads must not migrate')
  migrateConfig()
  assert.ok(!readFileSync(CONFIG_FILE, 'utf8').includes('old-secret'))
  await failingWrites(CONFIG_FILE, async () =>
    assert.throws(
      () => saveConfig({ ...loadConfig(), sonarr_url: 'http://new', sonarr_key: 'new-secret' }),
      /The disk is full/,
    ),
  )
  assert.equal(loadConfig().sonarr_url, 'http://old')
  assert.equal(loadConfig().sonarr_key, 'old-secret')
  saveConfig({ ...loadConfig(), sonarr_key: '' })
  assert.equal(loadConfig().sonarr_key, '')
  writeFileSync(CONFIG_FILE, 'broken-json')
  migrateConfig()
  assert.equal(readFileSync(CONFIG_FILE, 'utf8'), 'broken-json', 'Migration must not overwrite damaged configuration')
})
