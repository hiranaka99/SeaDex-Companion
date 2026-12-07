import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_CONFIG, publicConfig } from '../server/config.js'
import { searchStatusReader } from '../frontend/src/prowlarr-search-status.js'
import type { Config } from '../frontend/src/types.js'

const PROWLARR: Config = {
  ...publicConfig({ ...DEFAULT_CONFIG, download_mode: 'choose', sabnzbd_url: 'http://sab.test', sabnzbd_key: 'key' }),
  prowlarr_enabled: true,
  prowlarr_url: 'http://prowlarr.test',
  prowlarr_key_configured: true,
}
const STATUS = { eligible_sources: 12, pending_sources: 4, usenet_indexers: 2 }

/** Answers every search-status request with `STATUS` and counts them. */
async function withSearchStatusRoute(run: (requests: () => number) => Promise<void>) {
  const originalFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async input => {
    assert.equal(String(input), '/api/prowlarr/search-status')
    requests += 1
    return Response.json({ ok: true, status: STATUS })
  }
  try {
    await run(() => requests)
  } finally {
    globalThis.fetch = originalFetch
  }
}

test('the search status is read once for a configuration and refresh, however often the settings ask', async () => {
  await withSearchStatusRoute(async requests => {
    const read = searchStatusReader()
    assert.deepEqual(await read(PROWLARR, 'scan-1'), STATUS)
    assert.deepEqual(await read(PROWLARR, 'scan-1'), STATUS)
    assert.deepEqual(await read(PROWLARR, 'scan-1'), STATUS)
    assert.equal(requests(), 1, 'Coming back to the Downloads settings reuses the status already read')
  })
})

test('a refresh, a results change or a saved configuration reads the search status again', async () => {
  await withSearchStatusRoute(async requests => {
    const read = searchStatusReader()
    await read(PROWLARR, 'scan-1')
    await read(PROWLARR, 'scan-2')
    assert.equal(requests(), 2, 'A new refresh key (a scan or a background search) reads again')
    const saved: Config = { ...PROWLARR, prowlarr_search_limit: 50 }
    await read(saved, 'scan-2')
    assert.equal(requests(), 3, 'The configuration the server answers a save with reads again')
    await read(saved, 'scan-2')
    assert.equal(requests(), 3)
  })
})

test('nothing is asked while Prowlarr is off, and a failed read reports no status', async () => {
  await withSearchStatusRoute(async requests => {
    const read = searchStatusReader()
    assert.equal(await read({ ...PROWLARR, prowlarr_enabled: false }, 'scan-1'), null)
    assert.equal(await read(null, 'scan-1'), null)
    assert.equal(requests(), 0)
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json({ error: 'Not found' }, { status: 404 })
  try {
    assert.equal(await searchStatusReader()(PROWLARR, 'scan-1'), null)
  } finally {
    globalThis.fetch = originalFetch
  }
})
