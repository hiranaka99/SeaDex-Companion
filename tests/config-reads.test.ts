import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs, { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { test, type TestContext } from 'node:test'
import { DEFAULT_CONFIG, loadConfig, readOnlyConfig, saveConfig } from '../server/config.js'
import { encryptSecretValues } from '../server/config-secrets.js'
import { CONFIG_FILE, ENCRYPTED_SECRETS_FILE, SECRETS_KEY_FILE } from '../server/paths.js'
import type { Config } from '../server/types.js'

/** Puts the configuration files back as the test found them, and starts with no legacy secrets file. */
function keepConfigFiles(t: TestContext): void {
  const files = [CONFIG_FILE, SECRETS_KEY_FILE, ENCRYPTED_SECRETS_FILE]
  const saved = files.map(file => (existsSync(file) ? readFileSync(file) : null))
  rmSync(ENCRYPTED_SECRETS_FILE, { force: true })
  t.after(() =>
    files.forEach((file, index) => {
      const data = saved[index]
      if (data) writeFileSync(file, data)
      else rmSync(file, { force: true })
    }),
  )
}

/**
 * Watches the file system from now until the test ends: how often each file was read, how many stat calls threw,
 * and how many values were deep-copied with `structuredClone`.
 */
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
  assert.equal(watched.failedStats(), 0, 'The absent legacy secrets file costs no exception')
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
