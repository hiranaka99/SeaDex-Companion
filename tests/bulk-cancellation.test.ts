import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { afterEach, test } from 'node:test'
import { qbEndpointId, sabEndpoint } from '../server/client-identity.js'
import { downloadClients } from '../server/download-clients.js'
import { downloadRoutes } from '../server/download-routes.js'
import { cancelRecords, collectDownloadProgress, controlRecord } from '../server/download-progress.js'
import { addDownloadRecord, findDownloadRecord, resetOwnedRuntime } from '../server/download-store.js'
import { HttpError } from '../server/http-error.js'
import { resetQbRuntime } from '../server/qbittorrent.js'
import { routeTable } from '../server/router.js'
import type { Config } from '../server/types.js'
import { baseConfig, purgeTestDataDir, QB, SAB } from './support/download-fixtures.js'
import { countLedgerWrites, LEDGER_WRITE, onWritesOf, withFailingLedgerWrites } from './support/ledger.js'

interface FakeClients {
  torrents: Map<string, { hash: string; state: string; progress: number; size: number }>
  queue: Map<string, Record<string, unknown>>
  history: Map<string, Record<string, unknown>>
  requests: { method: string; url: URL; body: URLSearchParams }[]
  sabRunning: number
  sabPeak: number
  sabKeeps: Set<string>
  qbFails?: boolean
}

const original = globalThis.fetch

function installClients(): FakeClients {
  resetQbRuntime()
  resetOwnedRuntime()
  purgeTestDataDir()
  const fake: FakeClients = {
    torrents: new Map(),
    queue: new Map(),
    history: new Map(),
    requests: [],
    sabRunning: 0,
    sabPeak: 0,
    sabKeeps: new Set(),
  }
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/auth/login')) return new Response('Ok.')
    const body = new URLSearchParams(
      typeof init?.body === 'string' || init?.body instanceof URLSearchParams ? String(init.body) : '',
    )
    fake.requests.push({ method: init?.method || 'GET', url, body })
    if (url.href.startsWith(QB)) {
      if (url.pathname === '/api/v2/torrents/info') {
        const wanted = url.searchParams.get('hashes')?.split('|')
        return Response.json([...fake.torrents.values()].filter(torrent => !wanted || wanted.includes(torrent.hash)))
      }
      if (url.pathname === '/api/v2/torrents/delete') {
        if (fake.qbFails) return new Response('Forbidden', { status: 403 })
        for (const hash of body.get('hashes')!.split('|')) fake.torrents.delete(hash)
        return new Response('Ok.')
      }
    }
    if (url.href.startsWith(SAB)) {
      const mode = url.searchParams.get('mode') as 'queue' | 'history'
      const jobs = mode === 'queue' ? fake.queue : fake.history
      if (url.searchParams.get('name') === 'delete') {
        fake.sabRunning++
        fake.sabPeak = Math.max(fake.sabPeak, fake.sabRunning)
        await new Promise(resolve => setTimeout(resolve, 5))
        fake.sabRunning--
        for (const id of url.searchParams.get('value')!.split(',')) if (!fake.sabKeeps.has(id)) jobs.delete(id)
        return Response.json({ status: true })
      }
      const wanted = url.searchParams.get('nzo_ids')?.split(',')
      const slots = [...jobs.values()].filter(job => !wanted || wanted.includes(String(job.nzo_id)))
      if (url.searchParams.get('archive') === '1') return Response.json({ history: { slots: [] } })
      return Response.json({ [mode]: { slots } })
    }
    throw new Error(`Unexpected request: ${url.href}`)
  }
  return fake
}

afterEach(() => {
  globalThis.fetch = original
  resetQbRuntime()
  resetOwnedRuntime()
  purgeTestDataDir()
})

const hashOf = (index: number) => index.toString(16).padStart(40, '0')

function addTorrent(config: Config, fake: FakeClients, index: number) {
  const hash = hashOf(index)
  fake.torrents.set(hash, { hash, state: 'downloading', progress: 0.5, size: 1000 })
  return addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint: qbEndpointId(config),
    state: 'accepted',
    source_hash: hash,
    category: 'anime',
  })
}

function addNzb(config: Config, fake: FakeClients, index: number, where: 'queue' | 'history' = 'queue') {
  const nzoId = `SABnzbd_nzo_${index}`
  if (where === 'queue')
    fake.queue.set(nzoId, { nzo_id: nzoId, status: 'Downloading', percentage: '50', mb: '1', mbleft: '0.5' })
  else fake.history.set(nzoId, { nzo_id: nzoId, status: 'Failed', bytes: 1000, fail_message: 'broken' })
  return addDownloadRecord({
    protocol: 'usenet',
    client: 'sabnzbd',
    endpoint: sabEndpoint(config).endpointId,
    native_id: nzoId,
    state: 'accepted',
    source_hash: hashOf(1000 + index),
    category: 'anime',
  })
}

const deletes = (fake: FakeClients) =>
  fake.requests.filter(
    request => request.url.pathname === '/api/v2/torrents/delete' || request.url.searchParams.get('name') === 'delete',
  )

test('cancelling 20 qBittorrent downloads sends one delete request for all of them', async () => {
  const fake = installClients()
  const config = baseConfig({ sabnzbd_url: '', sabnzbd_key: '' })
  const records = Array.from({ length: 20 }, (_, index) => addTorrent(config, fake, index + 1))

  const result = await cancelRecords(
    config,
    records.map(record => record.id),
    true,
    downloadClients(config),
  )

  assert.equal(result.ok, true)
  assert.deepEqual(
    result.removed.map(entry => entry.record_id),
    records.map(record => record.id),
  )
  const sent = deletes(fake)
  assert.equal(sent.length, 1, 'One delete request per file-deletion flag')
  assert.deepEqual(sent[0].body.get('hashes')!.split('|').sort(), records.map(record => record.source_hash).sort())
  assert.equal(sent[0].body.get('deleteFiles'), 'true')
  assert.equal(fake.torrents.size, 0)
})

test('a cancel request that names no downloads is refused rather than cancelling every one', async () => {
  const fake = installClients()
  addTorrent(baseConfig(), fake, 1)
  const url = new URL('http://companion.test/api/downloads/cancel')
  const { route } = routeTable(downloadRoutes).match('POST', url.pathname)!
  for (const body of [{}, { remove_files: true }, { record_ids: 'all' }, { record_ids: [1] }]) {
    const request = Readable.from([Buffer.from(JSON.stringify(body))])
    await assert.rejects(
      async () => route.handle({ request: request as never, response: undefined as never, url, params: [] }),
      (error: unknown) => error instanceof HttpError && error.status === 400,
      JSON.stringify(body),
    )
  }
  assert.equal(fake.torrents.size, 1)
})

test('SABnzbd removes each job on its own, a few at a time, and confirms them all with one read', async () => {
  const fake = installClients()
  const config = baseConfig({ qbittorrent_url: '' })
  const queued = Array.from({ length: 12 }, (_, index) => addNzb(config, fake, index + 1))
  const failed = Array.from({ length: 3 }, (_, index) => addNzb(config, fake, index + 20, 'history'))
  const records = [...queued, ...failed]

  const result = await cancelRecords(
    config,
    records.map(record => record.id),
    false,
    downloadClients(config),
  )

  assert.equal(result.ok, true)
  assert.deepEqual(result.removed.map(entry => entry.record_id).sort(), records.map(record => record.id).sort())
  const sent = deletes(fake)
  assert.deepEqual(
    sent.map(request => request.url.searchParams.get('value')).sort(),
    records.map(record => record.native_id).sort(),
    'Each job is removed by its own ID',
  )
  for (const request of sent) assert.equal(request.url.searchParams.get('del_files'), '0')
  assert.ok(fake.sabPeak > 1, 'Removals overlap')
  assert.ok(fake.sabPeak <= 4, `At most four removals run at once, saw ${fake.sabPeak}`)
  const afterFirstDelete = fake.requests.slice(fake.requests.indexOf(sent[0]))
  const reads = afterFirstDelete.filter(request => request.url.searchParams.get('name') !== 'delete')
  const queueReads = reads.filter(request => request.url.searchParams.get('mode') === 'queue')
  const historyReads = reads.filter(
    request => request.url.searchParams.get('mode') === 'history' && request.url.searchParams.get('archive') !== '1',
  )
  assert.equal(queueReads.length, 1, 'One queue read confirms every queue removal')
  assert.deepEqual(
    queueReads[0].url.searchParams.get('nzo_ids')!.split(',').sort(),
    queued.map(record => record.native_id).sort(),
  )
  assert.equal(historyReads.length, 1, 'One history read confirms every removal')
  assert.deepEqual(
    historyReads[0].url.searchParams.get('nzo_ids')!.split(',').sort(),
    records.map(record => record.native_id).sort(),
  )
  assert.equal(fake.queue.size + fake.history.size, 0)
})

test('a bulk cancellation across both clients writes the ledger once and reports each failed removal', async () => {
  const fake = installClients()
  const config = baseConfig()
  const torrents = Array.from({ length: 3 }, (_, index) => addTorrent(config, fake, index + 1))
  const [kept, ...nzbs] = Array.from({ length: 3 }, (_, index) => addNzb(config, fake, index + 1))
  fake.sabKeeps.add(kept.native_id)
  await collectDownloadProgress(config, downloadClients(config))

  const { result, writes } = await countLedgerWrites(() =>
    cancelRecords(
      config,
      [...torrents, kept, ...nzbs].map(record => record.id),
      false,
      downloadClients(config),
    ),
  )

  assert.equal(writes, 1, 'Five removals, one write')
  assert.equal(result.ok, false)
  assert.deepEqual(
    result.removed.map(entry => entry.record_id).sort(),
    [...torrents, ...nzbs].map(record => record.id).sort(),
  )
  assert.equal(result.failures.length, 1)
  assert.equal(result.failures[0].record_id, kept.id)
  assert.equal(result.failures[0].client, 'sabnzbd')
  assert.match(result.failures[0].error, /still in the SABnzbd queue/)
  assert.equal(findDownloadRecord(kept.id)?.removed_at, undefined, 'An unconfirmed removal stays tracked')
  for (const record of [...torrents, ...nzbs]) assert.ok(findDownloadRecord(record.id)?.removed_at)
})

test('a failed qBittorrent delete leaves every torrent of it tracked while the other client still removes', async () => {
  const fake = installClients()
  const config = baseConfig()
  const torrents = Array.from({ length: 2 }, (_, index) => addTorrent(config, fake, index + 1))
  const nzb = addNzb(config, fake, 1)
  fake.qbFails = true

  const result = await cancelRecords(
    config,
    [...torrents, nzb].map(record => record.id),
    true,
    downloadClients(config),
  )

  assert.deepEqual(result.removed, [{ record_id: nzb.id, client: 'sabnzbd' }])
  assert.deepEqual(
    result.failures.map(failure => failure.record_id),
    torrents.map(record => record.id),
  )
  for (const record of torrents) assert.equal(findDownloadRecord(record.id)?.removed_at, undefined)
  assert.equal(fake.torrents.size, 2)
})

test('cancelling a confirmed missing download alongside live ones only stops tracking it', async () => {
  const fake = installClients()
  const config = baseConfig({ sabnzbd_url: '', sabnzbd_key: '' })
  const [gone, live] = [1, 2].map(index => addTorrent(config, fake, index))
  await collectDownloadProgress(config, downloadClients(config))
  fake.torrents.delete(gone.source_hash)
  assert.equal((await collectDownloadProgress(config, downloadClients(config))).downloads[gone.id].phase, 'missing')

  const result = await cancelRecords(config, [gone.id, live.id], true, downloadClients(config))

  assert.equal(result.ok, true)
  assert.deepEqual(result.removed.map(entry => entry.record_id).sort(), [gone.id, live.id].sort())
  const sent = deletes(fake)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].body.get('hashes'), live.source_hash, 'The missing download is never sent to the client')
  assert.ok(findDownloadRecord(gone.id)?.removed_at)
})

test('a cancellation whose ledger write fails reports every removal as failed and keeps each record tracked', async () => {
  const fake = installClients()
  const config = baseConfig()
  const torrents = Array.from({ length: 2 }, (_, index) => addTorrent(config, fake, index + 1))
  const kept = addNzb(config, fake, 1)
  fake.sabKeeps.add(kept.native_id)
  await collectDownloadProgress(config, downloadClients(config))

  const result = await withFailingLedgerWrites(() =>
    cancelRecords(
      config,
      [...torrents, kept].map(record => record.id),
      false,
      downloadClients(config),
    ),
  )

  assert.equal(result.ok, false)
  assert.deepEqual(result.removed, [])
  const errors = new Map(result.failures.map(failure => [failure.record_id, failure.error]))
  assert.equal(errors.size, 3)
  assert.match(errors.get(kept.id)!, /still in the SABnzbd queue/, 'A removal the client refused says so')
  for (const record of torrents) {
    assert.match(
      errors.get(record.id)!,
      /^Removed from the client, but the removal could not be saved: ledger disk full/,
    )
    assert.equal(findDownloadRecord(record.id)?.removed_at, undefined)
  }
  assert.equal(fake.torrents.size, 0, 'The client removals went ahead')
})

test('a full disk that keeps a changed state from being saved does not stop the removal that frees it', async () => {
  const fake = installClients()
  const config = baseConfig({ sabnzbd_url: '', sabnzbd_key: '' })
  const [failing, wanted] = [addTorrent(config, fake, 1), addTorrent(config, fake, 2)]
  await collectDownloadProgress(config, downloadClients(config))
  fake.torrents.get(failing.native_id)!.state = 'error'

  const diskFull = () => {
    if (fake.torrents.size === 2) throw new Error('ledger disk full')
  }
  const result = await onWritesOf(LEDGER_WRITE, diskFull, async () => {
    const { downloads } = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(downloads[failing.id].phase, 'error', 'Progress is still shown')
    return cancelRecords(config, [wanted.id], true, downloadClients(config))
  })

  assert.deepEqual(result.failures, [])
  assert.deepEqual([...fake.torrents.keys()], [failing.native_id])
  await collectDownloadProgress(config, downloadClients(config))
  assert.equal(findDownloadRecord(failing.id)?.last_phase, 'error', 'The next read saves the change')
})

test('a single Remove whose ledger write fails rejects and keeps the record tracked', async () => {
  const fake = installClients()
  const config = baseConfig({ sabnzbd_url: '', sabnzbd_key: '' })
  const torrent = addTorrent(config, fake, 1)
  await collectDownloadProgress(config, downloadClients(config))

  await assert.rejects(
    withFailingLedgerWrites(() => controlRecord(config, torrent.id, 'remove', false, downloadClients(config))),
    /ledger disk full/,
  )
  assert.equal(findDownloadRecord(torrent.id)?.removed_at, undefined)
  assert.equal(fake.torrents.size, 0)
})
