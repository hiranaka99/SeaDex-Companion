// Connection fingerprints: the credential-free identities that key the hash-indexer cache and the Usenet search
// store. A search-status request or an availability check asks for them once per source, so each is computed once
// per address and key and remembered in a small bounded memo.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { FINGERPRINT_MEMO_LIMIT } from '../server/fingerprint-memo.js'
import { prowlarrFingerprint } from '../server/prowlarr.js'
import { providerFingerprint } from '../server/usenet-cache.js'

/** Runs `body` while counting the SHA-256 hashes started whose input names `marker`. */
function countingHashes(marker: string, body: (count: () => number) => void): void {
  const original = crypto.createHash
  let started = 0
  crypto.createHash = (algorithm: string, options?: crypto.HashOptions) => {
    const hash = original(algorithm, options)
    const update = hash.update
    hash.update = (...args: unknown[]) => {
      if (algorithm === 'sha256' && String(args[0]).includes(marker)) started++
      return Reflect.apply(update, hash, args) as crypto.Hash
    }
    return hash
  }
  syncBuiltinESMExports()
  try {
    body(() => started)
  } finally {
    crypto.createHash = original
    syncBuiltinESMExports()
  }
}

test('fingerprints keep the values stored records were written under', () => {
  // Literals the fingerprints had before they were memoized: cache and search-store records on disk carry them.
  const provider = { baseUrl: 'https://fingerprint-provider.test', apiKey: 'provider-key' }
  const expected = '143934118dd2aa4916b574058bc1ba887bf9860d28ad935d3feb50ac13fb60d0'
  assert.equal(providerFingerprint('animetosho', provider), expected)
  assert.equal(providerFingerprint('animetosho', { ...provider, baseUrl: `${provider.baseUrl}//` }), expected)
  assert.equal(providerFingerprint('animetosho', provider), expected, 'a remembered value is the same value')
  const prowlarr = { baseUrl: 'https://fingerprint-prowlarr.test', apiKey: 'prowlarr-key' }
  assert.equal(prowlarrFingerprint(prowlarr), '0548575bcef8560a55ad3fc6')
  assert.equal(prowlarrFingerprint(prowlarr), '0548575bcef8560a55ad3fc6')
})

test('a fingerprint is computed once per address and key, and a changed address or key gives a new one', () => {
  countingHashes('once.test', computed => {
    const settings = { baseUrl: 'https://once.test', apiKey: 'first-key' }
    const first = prowlarrFingerprint(settings)
    for (let index = 0; index < 1000; index++) assert.equal(prowlarrFingerprint({ ...settings }), first)
    assert.equal(computed(), 1)

    const rekeyed = prowlarrFingerprint({ ...settings, apiKey: 'second-key' })
    const moved = prowlarrFingerprint({ ...settings, baseUrl: 'https://twice.once.test' })
    assert.equal(new Set([first, rekeyed, moved]).size, 3)
    assert.equal(computed(), 3)

    const provider = providerFingerprint('animetosho', settings)
    for (let index = 0; index < 1000; index++) assert.equal(providerFingerprint('animetosho', settings), provider)
    assert.notEqual(providerFingerprint('amenzb', settings), provider, 'the provider is part of the identity')
    assert.equal(computed(), 5)
  })
})

test('the memo holds only the latest connections, so an old one is computed again', () => {
  countingHashes('bounded.test', computed => {
    const connection = (index: number) => ({ baseUrl: `https://${index}.bounded.test`, apiKey: 'key' })
    const oldest = prowlarrFingerprint(connection(0))
    for (let index = 1; index < FINGERPRINT_MEMO_LIMIT; index++) prowlarrFingerprint(connection(index))
    assert.equal(computed(), FINGERPRINT_MEMO_LIMIT)
    // Asking again keeps a connection among the latest.
    prowlarrFingerprint(connection(0))
    assert.equal(computed(), FINGERPRINT_MEMO_LIMIT, 'every connection so far is still remembered')

    prowlarrFingerprint(connection(FINGERPRINT_MEMO_LIMIT))
    assert.equal(computed(), FINGERPRINT_MEMO_LIMIT + 1)
    prowlarrFingerprint(connection(0))
    assert.equal(computed(), FINGERPRINT_MEMO_LIMIT + 1, 'the connection asked for again was kept')
    prowlarrFingerprint(connection(1))
    assert.equal(computed(), FINGERPRINT_MEMO_LIMIT + 2, 'the least recent connection was forgotten')

    // However many connections pass through, only the latest are remembered.
    for (let index = 0; index < 10 * FINGERPRINT_MEMO_LIMIT; index++) prowlarrFingerprint(connection(1000 + index))
    const before = computed()
    assert.equal(prowlarrFingerprint(connection(0)), oldest)
    assert.equal(computed(), before + 1)
  })
})
