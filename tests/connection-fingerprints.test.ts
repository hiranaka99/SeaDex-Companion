import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prowlarrFingerprint } from '../server/prowlarr.js'
import { providerFingerprint } from '../server/usenet-cache.js'

test('fingerprints keep the values stored records were written under', () => {
  const provider = { baseUrl: 'https://fingerprint-provider.test', apiKey: 'provider-key' }
  const expected = '143934118dd2aa4916b574058bc1ba887bf9860d28ad935d3feb50ac13fb60d0'
  assert.equal(providerFingerprint('animetosho', provider), expected)
  assert.equal(providerFingerprint('animetosho', { ...provider, baseUrl: `${provider.baseUrl}//` }), expected)
  const prowlarr = { baseUrl: 'https://fingerprint-prowlarr.test', apiKey: 'prowlarr-key' }
  assert.equal(prowlarrFingerprint(prowlarr), '0548575bcef8560a55ad3fc6')
})
