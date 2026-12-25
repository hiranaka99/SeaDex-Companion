import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { NewDownloadRecord } from '../server/download-store.js'

const dataDir = process.env.DATA_DIR || mkdtempSync(join(tmpdir(), 'seadex-ledger-'))
process.env.DATA_DIR = dataDir
mkdirSync(dataDir, { recursive: true })
const {
  addDownloadRecord,
  allDownloadRecords,
  beginLedgerBatch,
  importTracks,
  downloadRecords,
  downloadRows,
  findDownloadRecord,
  markDownloadRemoved,
  migrateOwnedDownloads,
  resetOwnedRuntime,
  setDownloadNative,
  setDownloadPhase,
  updateDownloadImport,
  widenDownloadRecord,
} = await import('../server/download-store.js')
const { countLedgerWrites, findAcquisitionRecord, findSabnzbdRecord, findTorrentRecord } =
  await import('./support/ledger.js')
const { DEFAULT_CONFIG } = await import('../server/config.js')
const { downloadClients } = await import('../server/download-clients.js')
const { activeDownloads, cancelRecords, collectDownloadProgress, controlRecord, listCancelable } =
  await import('../server/download-progress.js')
const { qbEndpointId, sabEndpoint } = await import('../server/client-identity.js')
const { resetQbRuntime } = await import('../server/qbittorrent.js')

const ownedFile = join(dataDir, 'owned_torrents.json')
const detailsFile = join(dataDir, 'download_records.json')
const ledgerFile = join(dataDir, 'owned_downloads.json')
const endpoint = 'http://localhost:8080'
const h1 = 'a'.repeat(40),
  h2 = 'b'.repeat(40),
  h3 = 'c'.repeat(40),
  h4 = 'd'.repeat(40),
  h5 = 'e'.repeat(40),
  h6 = 'f'.repeat(40)

const cleanLedger = () => {
  for (const file of [ownedFile, detailsFile, ledgerFile, `${ledgerFile}.tmp`])
    rmSync(file, { recursive: true, force: true })
  resetOwnedRuntime()
}
after(cleanLedger)

test('migration derives cards and associations from the legacy array-form ledger and is idempotent', () => {
  cleanLedger()
  writeFileSync(ownedFile, JSON.stringify([h1, h2]), 'utf8')
  writeFileSync(
    detailsFile,
    JSON.stringify({
      [h1]: {
        title: 'Title One',
        season: 1,
        part: 'Cour 1',
        releaseGroup: 'Group A',
        tracker: 'Nyaa',
        size: 123,
        key: 'Sonarr:1:1:Title One',
        release: 2,
        associations: [
          { key: 'Sonarr:1:2:Title One', season: 2 },
          { key: 'legacy-row', season: null },
        ],
      },
    }),
    'utf8',
  )
  migrateOwnedDownloads(endpoint)
  const records = downloadRecords()
  assert.deepEqual(records.map(record => record.id).sort(), [`t:${h1}`, `t:${h2}`].sort())
  const first = findTorrentRecord(h1)!
  assert.equal(first.protocol, 'torrent')
  assert.equal(first.client, 'qbittorrent')
  assert.equal(first.endpoint, endpoint)
  assert.equal(first.native_id, h1)
  assert.equal(first.state, 'accepted')
  assert.equal(first.removed_at, undefined)
  assert.equal(first.card?.title, 'Title One')
  assert.equal(first.card?.season, 1)
  assert.equal(first.card?.part, 'Cour 1')
  assert.equal(first.card?.release_group, 'Group A')
  assert.equal(first.card?.tracker, 'Nyaa')
  assert.equal(first.card?.size, 123)
  assert.deepEqual(
    downloadRows(`t:${h1}`),
    [
      { key: 'Sonarr:1:1:Title One', release: 2 },
      { key: 'Sonarr:1:2:Title One', release: 0 },
      { key: 'legacy-row', release: 0 },
    ],
    'The card row and every association survive migration',
  )
  const second = findTorrentRecord(h2)!
  assert.equal(second.card, undefined, 'A bare hash without details has no card')
  assert.deepEqual(
    downloadRows(`t:${h2}`),
    [{ key: `torrent:${h2}`, release: 0 }],
    'Detail-less hashes get a fallback association',
  )
  assert.ok(!!first.added_at && !!first.updated_at)

  migrateOwnedDownloads(endpoint)
  assert.equal(downloadRecords().length, 2)
  resetOwnedRuntime()
  migrateOwnedDownloads(endpoint)
  assert.equal(downloadRecords().length, 2, 'Re-running migration after a reload never duplicates records')
  assert.deepEqual(JSON.parse(readFileSync(ledgerFile, 'utf8')).records.length, 2)
  assert.ok(downloadRecords().some(record => record.id === `t:${h1}` && record.endpoint === endpoint))
})

test('migration reads the versioned dict-form ledger with inline cards', () => {
  cleanLedger()
  writeFileSync(
    ownedFile,
    JSON.stringify({
      version: 1,
      torrents: {
        [h3]: {
          title: 'Dict Title',
          season: null,
          part: '',
          releaseGroup: 'Group B',
          tracker: 'Private',
          size: 50,
          key: 'dict-row',
          release: 1,
          associations: [{ key: 'dict-row-2', season: 2 }],
        },
      },
    }),
    'utf8',
  )
  migrateOwnedDownloads(endpoint)
  const records = downloadRecords()
  assert.equal(records.length, 1)
  assert.equal(records[0].id, `t:${h3}`)
  assert.equal(records[0].card?.title, 'Dict Title')
  assert.equal(records[0].card?.release_group, 'Group B')
  assert.deepEqual(downloadRows(`t:${h3}`), [
    { key: 'dict-row', release: 1 },
    { key: 'dict-row-2', release: 0 },
  ])
  assert.equal(findTorrentRecord(h3)!.endpoint, endpoint)
})

test('torrent records are keyed by hash, idempotent, and re-adding clears the removal tombstone', () => {
  cleanLedger()
  const input: NewDownloadRecord = {
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint,
    native_id: h1,
    state: 'accepted',
    source_hash: h1,
    category: 'anime',
    labels: ['upgrade'],
    rows: [{ key: 'row-a', release: 0 }],
  }
  const added = addDownloadRecord(input)
  assert.equal(added.id, `t:${h1}`)
  assert.equal(added.native_id, h1)
  assert.deepEqual(added.labels, ['upgrade'])
  assert.deepEqual(downloadRows(`t:${h1}`), [{ key: 'row-a', release: 0 }])
  const again = addDownloadRecord({ ...input, category: 'anime-hd' })
  assert.equal(
    allDownloadRecords().filter(record => record.id === `t:${h1}`).length,
    1,
    'Re-adding the same hash must not duplicate the record',
  )
  assert.equal(again.category, 'anime-hd')
  assert.equal(findTorrentRecord(h1)!.category, 'anime-hd')

  const removed = markDownloadRemoved(`t:${h1}`)!
  assert.ok(removed.removed_at)
  assert.equal(findTorrentRecord(h1), null)
  assert.equal(
    downloadRecords().some(record => record.id === `t:${h1}`),
    false,
  )
  const readded = addDownloadRecord(input)
  assert.equal(readded.removed_at, undefined, 'Re-adding a removed torrent resets the tombstone')
  assert.equal(findTorrentRecord(h1)?.id, `t:${h1}`)
  assert.equal(findTorrentRecord(h1)!.category, 'anime', 'The fresh add replaces the record fields')
})

test('a write drops records removed more than 30 days ago, with their associations', () => {
  cleanLedger()
  const add = (sourceHash: string) =>
    addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint,
      state: 'accepted',
      source_hash: sourceHash,
      category: 'anime',
      rows: [{ key: `row-${sourceHash[0]}`, release: 0 }],
    })
  const [old, recent, live] = [h1, h2, h3].map(add)
  markDownloadRemoved(old.id)
  markDownloadRemoved(recent.id)
  const day = 24 * 60 * 60_000
  const daysAgo = (days: number) => new Date(Date.now() - days * day).toISOString()
  const stored = JSON.parse(readFileSync(ledgerFile, 'utf8'))
  for (const record of stored.records) {
    if (record.id === old.id) record.removed_at = daysAgo(31)
    if (record.id === recent.id) record.removed_at = daysAgo(29)
    if (record.id === live.id) record.added_at = daysAgo(400)
  }
  writeFileSync(ledgerFile, JSON.stringify(stored), 'utf8')
  resetOwnedRuntime()
  assert.ok(findDownloadRecord(old.id)?.removed_at, 'Reading the ledger drops nothing')

  setDownloadPhase(live.id, 'downloading')
  assert.deepEqual(
    allDownloadRecords().map(record => record.id),
    [recent.id, live.id],
  )
  assert.deepEqual(downloadRows(old.id), [])
  assert.deepEqual(downloadRows(recent.id), [{ key: 'row-b', release: 0 }])
  const written = JSON.parse(readFileSync(ledgerFile, 'utf8'))
  assert.deepEqual(Object.keys(written.rows), [recent.id, live.id])
  assert.equal(add(h1).removed_at, undefined, 'The torrent can be sent again')
})

test('a new record keeps copies of what it was given, so the caller’s objects stay its own', () => {
  cleanLedger()
  const input: NewDownloadRecord = {
    protocol: 'usenet',
    client: 'sabnzbd',
    endpoint,
    native_id: 'nzo-copy',
    state: 'accepted',
    source_hash: h2,
    category: 'anime',
    provider: 'animetosho',
    proof: 'exact',
    scope: ['a.mkv'],
    card: { title: 'Show', season: 1, part: '', release_group: 'Group', tracker: 'Nyaa', size: 1 },
    labels: ['upgrade'],
    rows: [{ key: 'row-a', release: 0 }],
    library: [{ key: 'row-a', season: 1, part: '', group: 'Group' }],
  }
  const added = addDownloadRecord(input)
  for (const value of [input, input.scope, input.card, input.labels, input.rows, input.rows![0], input.library])
    assert.equal(Object.isFrozen(value), false, 'The ledger freezes only its own copies')
  input.card!.title = 'Changed'
  input.scope!.push('b.mkv')
  input.rows![0].release = 9
  assert.equal(findDownloadRecord(added.id)!.card?.title, 'Show')
  assert.deepEqual(findDownloadRecord(added.id)!.scope, ['a.mkv'])
  assert.deepEqual(downloadRows(added.id), [{ key: 'row-a', release: 0 }])
})

test('acquisition lookups are protocol-filtered and skip removed records', () => {
  cleanLedger()
  addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint,
    native_id: h4,
    state: 'accepted',
    source_hash: h4,
    category: 'anime',
    labels: [],
  })
  const usenet = addDownloadRecord({
    protocol: 'usenet',
    client: 'sabnzbd',
    endpoint,
    native_id: 'nzo-1',
    state: 'accepted',
    source_hash: h4,
    category: 'anime',
    provider: 'animetosho',
    entry_id: '900',
    nzb_name: 'show.nzb',
    labels: [],
  })
  assert.match(
    usenet.id,
    new RegExp(`^u:${h4.slice(0, 12)}:`),
    'Usenet records carry a hash prefix and a unique suffix',
  )
  assert.notEqual(findAcquisitionRecord(h4)!.id, usenet.id, 'Without a protocol the earliest acquisition answers')
  assert.equal(findAcquisitionRecord(h4, 'torrent')!.protocol, 'torrent')
  assert.equal(findAcquisitionRecord(h4, 'usenet')!.id, usenet.id)
  assert.equal(findSabnzbdRecord('nzo-1')!.id, usenet.id)
  assert.equal(usenet.provider, 'animetosho')
  assert.equal(usenet.entry_id, '900')
  assert.equal(usenet.nzb_name, 'show.nzb')
  markDownloadRemoved(`t:${h4}`)
  assert.equal(findTorrentRecord(h4), null)
  assert.equal(
    findAcquisitionRecord(h4)!.id,
    usenet.id,
    'After the torrent is removed the usenet acquisition still guards the hash',
  )
  assert.equal(findAcquisitionRecord(h4, 'torrent'), null)
  assert.equal(findAcquisitionRecord('9'.repeat(40)), null)
})

test('setDownloadNative confirms acceptance and clones one record per extra native job', () => {
  cleanLedger()
  const rows = [
    { key: 'season-one', release: 0 },
    { key: 'season-two', release: 2 },
  ]
  const pending = addDownloadRecord({
    protocol: 'usenet',
    client: 'sabnzbd',
    endpoint,
    native_id: '',
    state: 'acceptance_unknown',
    source_hash: h5,
    category: 'anime',
    provider: 'amenzb',
    labels: ['retry'],
    rows,
  })
  assert.equal(pending.state, 'acceptance_unknown')
  assert.equal(pending.native_id, '')
  assert.equal(findSabnzbdRecord('nzo-missing'), null)
  const updated = setDownloadNative(pending.id, ['nzo-a', 'nzo-b'])!
  assert.equal(updated.state, 'accepted', 'Native ids flip acceptance')
  assert.equal(updated.native_id, 'nzo-a', 'The first native id owns the base record')
  const clones = downloadRecords().filter(record => record.source_hash === h5)
  assert.equal(clones.length, 2)
  const clone = clones.find(record => record.id !== pending.id)!
  assert.equal(clone.native_id, 'nzo-b')
  assert.equal(clone.state, 'accepted')
  assert.equal(clone.category, 'anime')
  assert.deepEqual(clone.labels, ['retry'])
  assert.deepEqual(downloadRows(pending.id), rows)
  assert.deepEqual(downloadRows(clone.id), rows, 'Every native job retains the submission associations')
  assert.match(clone.id, new RegExp(`^u:${h5.slice(0, 12)}:`))
  setDownloadNative(pending.id, ['nzo-a', 'nzo-b'])
  assert.equal(
    downloadRecords().filter(record => record.source_hash === h5).length,
    2,
    'Already-recorded native ids never duplicate',
  )
  assert.equal(setDownloadNative(pending.id, []), null)
  setDownloadPhase(pending.id, 'downloading')
  assert.equal(findSabnzbdRecord('nzo-a')!.last_phase, 'downloading')
  setDownloadPhase(pending.id, 'downloading')
  assert.equal(findSabnzbdRecord('nzo-a')!.last_phase, 'downloading', 'Repeated identical phase writes are skipped')
})

test('removal keeps an audit record outside the active ledger and row projections stay scoped', () => {
  cleanLedger()
  const record = addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint,
    native_id: h6,
    state: 'accepted',
    source_hash: h6,
    category: 'anime',
    scope: ['Cour 1/01.mkv'],
    labels: [],
    rows: [
      { key: 'row-a', release: 1 },
      { key: 'row-b', release: 0 },
      { key: 'row-a', release: 1 },
    ],
  })
  assert.deepEqual(record.scope, ['Cour 1/01.mkv'])
  assert.deepEqual(
    downloadRows(record.id),
    [
      { key: 'row-a', release: 1 },
      { key: 'row-b', release: 0 },
    ],
    'Rows are deduplicated on write',
  )
  markDownloadRemoved(record.id)
  assert.equal(
    downloadRecords().some(candidate => candidate.id === record.id),
    false,
  )
  const kept = allDownloadRecords().find(candidate => candidate.id === record.id)
  assert.ok(kept?.removed_at, 'Removed acquisitions remain in the audit ledger')
  assert.equal(kept.card, undefined)
})

test('failed ledger writes leave records, associations, and native bindings unchanged until retry', () => {
  cleanLedger()
  const rows = [{ key: 'original-row', release: 1 }]
  const record = addDownloadRecord({
    protocol: 'usenet',
    client: 'sabnzbd',
    endpoint,
    state: 'acceptance_unknown',
    source_hash: h1,
    category: 'anime',
    rows,
  })
  const torrentInput: NewDownloadRecord = {
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint,
    state: 'accepted',
    source_hash: h2,
    category: 'anime',
    rows,
  }
  const accepted = addDownloadRecord(torrentInput)
  const beforeRecords = allDownloadRecords()
  const beforeFile = readFileSync(ledgerFile, 'utf8')
  mkdirSync(`${ledgerFile}.tmp`)
  try {
    assert.throws(() => addDownloadRecord({ ...torrentInput, source_hash: h3 }))
    assert.throws(() =>
      addDownloadRecord({ ...torrentInput, category: 'changed', rows: [{ key: 'changed-row', release: 0 }] }),
    )
    assert.throws(() => setDownloadPhase(record.id, 'downloading'))
    assert.throws(() => markDownloadRemoved(accepted.id))
    assert.throws(() => setDownloadNative(record.id, ['nzo-a', 'nzo-b']))
    assert.deepEqual(allDownloadRecords(), beforeRecords)
    assert.deepEqual(downloadRows(record.id), rows)
    assert.deepEqual(downloadRows(accepted.id), rows)
    assert.equal(findAcquisitionRecord(h1)?.state, 'acceptance_unknown')
    assert.equal(findAcquisitionRecord(h2)?.state, 'accepted')
    assert.equal(findAcquisitionRecord(h3), null)
    assert.equal(findSabnzbdRecord('nzo-a'), null)
    assert.equal(findSabnzbdRecord('nzo-b'), null)
    assert.equal(readFileSync(ledgerFile, 'utf8'), beforeFile)
  } finally {
    rmSync(`${ledgerFile}.tmp`, { recursive: true, force: true })
  }
  setDownloadNative(record.id, ['nzo-a', 'nzo-b'])
  assert.equal(downloadRecords().filter(candidate => candidate.source_hash === h1).length, 2)
  resetOwnedRuntime()
  assert.equal(findSabnzbdRecord('nzo-a')?.state, 'accepted')
  assert.equal(findSabnzbdRecord('nzo-b')?.state, 'accepted')
  assert.deepEqual(downloadRows(findSabnzbdRecord('nzo-b')!.id), rows)
  setDownloadPhase(record.id, 'downloading')
  markDownloadRemoved(accepted.id)
  addDownloadRecord({ ...torrentInput, source_hash: h3 })
  assert.equal(findDownloadRecord(record.id)?.last_phase, 'downloading')
  assert.equal(findAcquisitionRecord(h2), null)
  assert.equal(findAcquisitionRecord(h3)?.state, 'accepted')
})

test('a ledger batch commits changes to several records in one atomic write', async () => {
  cleanLedger()
  const input: NewDownloadRecord = {
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint,
    state: 'accepted',
    source_hash: h1,
    category: 'anime',
    library: [{ key: 'sonarr:main:1', season: 1, part: '', group: 'Group' }],
  }
  const first = addDownloadRecord(input)
  const second = addDownloadRecord({ ...input, source_hash: h2 })
  const third = addDownloadRecord({ ...input, source_hash: h3 })
  const { result: changed, writes } = await countLedgerWrites(() => {
    const batch = beginLedgerBatch()
    batch.setPhase(first, 'seeding')
    batch.markRemoved(second)
    batch.updateImport(importTracks(third)[0], { state: 'blocked', message: 'Stuck' })
    batch.markRemoved({ ...second, id: 't:unknown' })
    return batch.commit()
  })
  assert.equal(writes, 1)
  assert.deepEqual(changed.map(record => record.id).sort(), [first.id, second.id, third.id].sort())
  assert.equal(findDownloadRecord(first.id)?.last_phase, 'seeding')
  assert.equal(findDownloadRecord(first.id)?.import?.state, 'pending', 'A finished download now awaits its import')
  assert.ok(findDownloadRecord(second.id)?.removed_at)
  assert.equal(findDownloadRecord(third.id)?.import?.message, 'Stuck')
  resetOwnedRuntime()
  assert.equal(findDownloadRecord(first.id)?.last_phase, 'seeding', 'The batch reached the disk')
  assert.ok(findDownloadRecord(second.id)?.removed_at)

  const empty = await countLedgerWrites(() => {
    const batch = beginLedgerBatch()
    batch.setPhase(first, 'seeding')
    return batch.commit()
  })
  assert.equal(empty.writes, 0, 'A batch that changes nothing writes nothing')
  assert.deepEqual(empty.result, [])
})

test('changes staged for a torrent are not applied to the one that was sent again in its place', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  cleanLedger()
  const input: NewDownloadRecord = {
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint,
    state: 'accepted',
    source_hash: h1,
    category: 'anime',
    library: [{ key: 'sonarr:main:1', season: 1, part: '', group: 'Group' }],
  }
  const seen = addDownloadRecord(input)
  const batch = beginLedgerBatch()
  batch.setPhase(seen, 'complete')
  batch.updateImport(importTracks(seen)[0], { state: 'blocked', message: 'Stuck' })
  batch.markRemoved(seen)
  t.mock.timers.tick(1_000)
  const again = addDownloadRecord(input)
  assert.equal(again.id, seen.id)
  assert.deepEqual(batch.commit(), [])
  assert.deepEqual(findDownloadRecord(seen.id), again)
})

test('lookups by record ID follow migrations, adds, widenings, native bindings and removals', () => {
  cleanLedger()
  writeFileSync(ownedFile, JSON.stringify([h1]), 'utf8')
  migrateOwnedDownloads(endpoint)
  assert.equal(findDownloadRecord(`t:${h1}`)?.source_hash, h1)
  const torrent: NewDownloadRecord = {
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint,
    state: 'accepted',
    source_hash: h2,
    category: 'anime',
    scope: ['Show/01.mkv'],
  }
  const added = addDownloadRecord(torrent)
  assert.deepEqual(findDownloadRecord(added.id)?.scope, ['Show/01.mkv'])
  widenDownloadRecord(added.id, { scope: ['Show/02.mkv'], rows: [], library: [], labels: ['wider'] })
  assert.deepEqual(findDownloadRecord(added.id)?.scope, ['Show/01.mkv', 'Show/02.mkv'])
  assert.deepEqual(findDownloadRecord(added.id)?.labels, ['wider'])
  const usenet = addDownloadRecord({
    protocol: 'usenet',
    client: 'sabnzbd',
    endpoint,
    state: 'acceptance_unknown',
    source_hash: h3,
    category: 'anime',
  })
  setDownloadNative(usenet.id, ['nzo-1', 'nzo-2'])
  assert.equal(findDownloadRecord(usenet.id)?.native_id, 'nzo-1')
  const sibling = findSabnzbdRecord('nzo-2')!
  assert.equal(findDownloadRecord(sibling.id)?.native_id, 'nzo-2')
  markDownloadRemoved(`t:${h1}`)
  assert.ok(findDownloadRecord(`t:${h1}`)?.removed_at)
  assert.equal(findDownloadRecord('t:unknown'), null)
  resetOwnedRuntime()
  assert.deepEqual(
    [`t:${h1}`, added.id, usenet.id, sibling.id].map(id => findDownloadRecord(id)?.id),
    [`t:${h1}`, added.id, usenet.id, sibling.id],
    'The index is rebuilt from the file on load',
  )
})

test('readers get the ledger as it is, and cannot change it by accident', () => {
  cleanLedger()
  const added = addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint,
    state: 'accepted',
    source_hash: h1,
    category: 'anime',
    labels: ['label'],
    rows: [{ key: 'row', release: 0 }],
    library: [{ key: 'sonarr:main:1', season: 1, part: '', group: 'Group' }],
  })
  const attempts: (() => unknown)[] = [
    () => (added.category = 'changed'),
    () => findDownloadRecord(added.id)!.labels.push('extra'),
    () => (findDownloadRecord(added.id)!.library![0].group = 'Other'),
    () => (downloadRecords()[0].category = 'changed'),
    () => (downloadRecords() as unknown[]).pop(),
    () => (allDownloadRecords() as unknown[]).push(added),
    () => (downloadRows(added.id) as { key: string; release: number }[]).push({ key: 'extra', release: 1 }),
    () => (downloadRows('t:unknown') as { key: string; release: number }[]).push({ key: 'extra', release: 1 }),
  ]
  for (const attempt of attempts) assert.throws(attempt, TypeError)
  assert.equal(findDownloadRecord(added.id)?.category, 'anime')
  assert.deepEqual(findDownloadRecord(added.id)?.labels, ['label'])
  assert.deepEqual(downloadRows(added.id), [{ key: 'row', release: 0 }])
  assert.deepEqual(downloadRows('t:unknown'), [])
  assert.equal(allDownloadRecords().length, 1)
  assert.doesNotThrow(() => markDownloadRemoved(added.id), 'The ledger itself still changes its records')
})

test('the ledger file is written as compact JSON', () => {
  cleanLedger()
  addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint,
    state: 'accepted',
    source_hash: h1,
    category: 'anime',
  })
  const text = readFileSync(ledgerFile, 'utf8')
  assert.equal(text, JSON.stringify(JSON.parse(text)))
})

test('a ledger batch whose write fails publishes none of its changes', () => {
  cleanLedger()
  const input: NewDownloadRecord = {
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint,
    state: 'accepted',
    source_hash: h1,
    category: 'anime',
  }
  const first = addDownloadRecord(input)
  const second = addDownloadRecord({ ...input, source_hash: h2 })
  const before = allDownloadRecords()
  const beforeFile = readFileSync(ledgerFile, 'utf8')
  const batch = beginLedgerBatch()
  batch.setPhase(first, 'downloading')
  batch.markRemoved(second)
  mkdirSync(`${ledgerFile}.tmp`)
  try {
    assert.throws(() => batch.commit())
    assert.deepEqual(allDownloadRecords(), before)
    assert.equal(readFileSync(ledgerFile, 'utf8'), beforeFile)
  } finally {
    rmSync(`${ledgerFile}.tmp`, { recursive: true, force: true })
  }
  assert.equal(findDownloadRecord(first.id)?.last_phase, undefined)
  assert.equal(findDownloadRecord(second.id)?.removed_at, undefined)
})

test('migration retries after a failed durable write without half-applied ownership', () => {
  cleanLedger()
  writeFileSync(ownedFile, JSON.stringify([h1]), 'utf8')
  mkdirSync(`${ledgerFile}.tmp`)
  try {
    assert.throws(() => migrateOwnedDownloads(endpoint))
  } finally {
    rmSync(`${ledgerFile}.tmp`, { recursive: true, force: true })
  }
  migrateOwnedDownloads(endpoint)
  assert.equal(findTorrentRecord(h1)?.endpoint, endpoint)
  assert.equal(JSON.parse(readFileSync(ledgerFile, 'utf8')).records.length, 1)
})

test('a migration that could not be written keeps its torrents and is saved with the next download', () => {
  cleanLedger()
  writeFileSync(ownedFile, JSON.stringify([h1]), 'utf8')
  mkdirSync(`${ledgerFile}.tmp`)
  try {
    assert.throws(() => migrateOwnedDownloads(endpoint))
    assert.equal(findTorrentRecord(h1)?.endpoint, endpoint, 'Readers see the earlier torrent meanwhile')
  } finally {
    rmSync(`${ledgerFile}.tmp`, { recursive: true, force: true })
  }
  addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint,
    state: 'accepted',
    source_hash: h2,
    category: 'anime',
  })
  resetOwnedRuntime()
  migrateOwnedDownloads(endpoint)
  assert.deepEqual(
    downloadRecords()
      .map(record => record.source_hash)
      .sort(),
    [h1, h2],
  )
})

const progressConfig = () => ({
  ...DEFAULT_CONFIG,
  qbittorrent_url: 'http://qb-ledger.test',
  qbittorrent_user: 'user',
  qbittorrent_pass: 'password',
  sabnzbd_url: 'http://sab-ledger.test',
  sabnzbd_key: 'sab-key',
})

interface ProgressRouter {
  torrents?: Record<string, unknown>[]
  queue?: Record<string, unknown>[]
  history?: Record<string, unknown>[]
  qbReadError?: boolean
  malformedTorrents?: boolean
  sabQueueError?: boolean
  sabHistoryError?: boolean
  malformedQueue?: boolean
  malformedHistory?: boolean
  controls: { url: string; body: string }[]
  sabReads?: string[]
  /** How many torrent reads after a stop or start still show the old state, as qBittorrent does until it refreshes. */
  staleQbReads?: number
}

function installProgressRouter(state: ProgressRouter): () => void {
  const original = globalThis.fetch
  let refresh: { state: string; staleReads: number } | undefined
  resetQbRuntime()
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === 'qb-ledger.test') {
      if (url.pathname === '/api/v2/auth/login') return new Response('Ok.')
      if (url.pathname === '/api/v2/torrents/info') {
        if (state.qbReadError) throw new TypeError('qBittorrent offline')
        if (state.malformedTorrents) return Response.json([{ hash: 'invalid-native-id' }])
        if (refresh && refresh.staleReads-- <= 0) {
          for (const torrent of state.torrents || []) torrent.state = refresh.state
          refresh = undefined
        }
        return Response.json(state.torrents || [])
      }
      state.controls.push({ url: url.href, body: String(init?.body || '') })
      const control = url.pathname.split('/').at(-1)
      if (control === 'stop' || control === 'start')
        refresh = { state: control === 'stop' ? 'stoppedDL' : 'downloading', staleReads: state.staleQbReads ?? 0 }
      return new Response('Ok.')
    }
    if (url.hostname === 'sab-ledger.test') {
      const mode = url.searchParams.get('mode')
      const name = url.searchParams.get('name')
      if (name) {
        state.controls.push({ url: url.href, body: String(init?.body || '') })
        const slot = state.queue?.find(job => job.nzo_id === url.searchParams.get('value'))
        if (slot && name === 'pause') slot.status = 'Paused'
        if (slot && name === 'resume') slot.status = 'Downloading'
        if (slot && mode === 'queue' && name === 'delete') state.queue = state.queue!.filter(job => job !== slot)
        return Response.json({ status: true })
      }
      if (mode) state.sabReads?.push(mode)
      if (mode === 'queue') {
        if (state.sabQueueError) throw new TypeError('SABnzbd queue offline')
        return Response.json({ queue: state.malformedQueue ? {} : { slots: state.queue || [] } })
      }
      if (mode === 'history') {
        if (state.sabHistoryError) throw new TypeError('SABnzbd history offline')
        return Response.json({ history: state.malformedHistory ? {} : { slots: state.history || [] } })
      }
    }
    throw new Error(`Unexpected test request: ${url.href}`)
  }
  return () => {
    globalThis.fetch = original
    resetQbRuntime()
    cleanLedger()
  }
}

test('progress publishes every saved association and scope for an acquisition after recommendation changes', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = {
    torrents: [{ hash: h1, state: 'downloading', progress: 0.5, size: 1000 }],
    controls: [],
  }
  const restore = installProgressRouter(state)
  try {
    const rows = Array.from({ length: 70 }, (_, release) => ({ key: `saved-row-${release}`, release }))
    const scope = ['Cour 1/01.mkv', 'Cour 1/02.mkv']
    const original = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      source_hash: h1,
      category: 'anime',
      rows,
      scope,
      card: {
        title: 'Original acquisition',
        season: 1,
        part: 'Cour 1',
        release_group: 'Original group',
        tracker: 'Nyaa',
        size: 1000,
      },
    })
    scope.push('not-owned.mkv')
    rows[0].key = 'mutated-caller-row'
    const replacement = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      source_hash: h2,
      category: 'anime',
      rows: [{ key: 'saved-row-0', release: 0 }],
      scope: ['Cour 2/01.mkv'],
    })
    resetOwnedRuntime()
    const progress = await collectDownloadProgress(config, downloadClients(config))
    const view = progress.downloads[original.id]
    assert.equal(view.record_id, original.id)
    assert.equal(view.source_hash, h1)
    assert.equal(view.native_id, h1)
    assert.equal(view.title, 'Original acquisition')
    assert.equal(view.associations.length, 70, 'Internal associations are not a bounded display list')
    assert.deepEqual(view.associations[0], { key: 'saved-row-0', release: 0 })
    assert.deepEqual(view.scope, ['Cour 1/01.mkv', 'Cour 1/02.mkv'])
    assert.equal('key' in view, false)
    assert.equal('release' in view, false)
    assert.equal(progress.downloads[replacement.id].source_hash, h2)
    await controlRecord(config, original.id, 'pause', false, downloadClients(config))
    assert.equal(
      new URLSearchParams(state.controls.at(-1)!.body).get('hashes'),
      h1,
      'Controls stay bound to the original acquisition',
    )
  } finally {
    restore()
  }
})

test('fresh confirmed absence exposes ledger-only single and bulk removal without deleting files', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = {
    torrents: [{ hash: h1, state: 'downloading', progress: 0.5, size: 1000 }],
    controls: [],
  }
  const restore = installProgressRouter(state)
  const preservedFile = join(dataDir, 'preserved-download.mkv')
  writeFileSync(preservedFile, 'keep me', 'utf8')
  try {
    const torrent = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      source_hash: h1,
      category: 'anime',
    })
    const usenet = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: sabEndpoint(config).endpointId,
      native_id: 'missing-nzo',
      state: 'accepted',
      source_hash: h2,
      category: 'anime',
    })
    assert.equal(
      (await collectDownloadProgress(config, downloadClients(config))).downloads[torrent.id].phase,
      'downloading',
    )
    state.torrents = []
    const missing = await collectDownloadProgress(config, downloadClients(config))
    for (const id of [torrent.id, usenet.id]) {
      assert.equal(missing.downloads[id].phase, 'missing')
      assert.deepEqual(missing.downloads[id].capabilities, {
        pause: false,
        resume: false,
        remove: true,
        remove_files: false,
      })
    }
    assert.deepEqual(
      (await listCancelable(config, downloadClients(config))).items.map(item => item.record_id).sort(),
      [torrent.id, usenet.id].sort(),
    )
    await controlRecord(config, torrent.id, 'remove', true, downloadClients(config))
    const result = await cancelRecords(config, [usenet.id], true, downloadClients(config))
    assert.deepEqual(result.removed, [{ record_id: usenet.id, client: 'sabnzbd' }])
    assert.deepEqual(state.controls, [], 'Confirmed absence never sends a client deletion request')
    assert.equal(readFileSync(preservedFile, 'utf8'), 'keep me')
    assert.equal(findAcquisitionRecord(h1), null)
    assert.equal(findAcquisitionRecord(h2), null)
    assert.ok(findDownloadRecord(torrent.id)?.removed_at)
    const reacquired = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      source_hash: h1,
      category: 'anime',
    })
    assert.equal(reacquired.removed_at, undefined)
    assert.equal(findAcquisitionRecord(h1)?.id, reacquired.id)
  } finally {
    rmSync(preservedFile, { force: true })
    restore()
  }
})

test('a torrent no read ever confirmed is dropped from tracking after a grace period, not shown as missing', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = {
    torrents: [{ hash: h1, state: 'downloading', progress: 0.5, size: 1000 }],
    controls: [],
  }
  const restore = installProgressRouter(state)
  const realNow = Date.now
  try {
    const seen = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      source_hash: h1,
      category: 'anime',
    })
    const legacy = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      source_hash: h2,
      category: 'anime',
    })
    const fresh = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(
      fresh.downloads[legacy.id].phase,
      'missing',
      'A just-accepted torrent gets time to appear in the client',
    )
    Date.now = () => realNow() + 11 * 60_000
    state.torrents = [{ hash: h1, state: 'downloading', progress: 0.6, size: 1000 }]
    const later = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(later.downloads[legacy.id], undefined, 'A never-seen torrent past the grace period is not reported')
    assert.ok(findDownloadRecord(legacy.id)?.removed_at, 'Only the tracking entry is retired')
    assert.equal(later.downloads[seen.id].phase, 'downloading')
    state.torrents = []
    assert.equal(
      (await collectDownloadProgress(config, downloadClients(config))).downloads[seen.id].phase,
      'missing',
      'A torrent that was seen and then removed still warns',
    )
    assert.deepEqual(state.controls, [], 'The client is never touched')
  } finally {
    Date.now = realNow
    restore()
  }
})

test('a torrent sent again long after it was removed gets the grace period of a new send', async () => {
  cleanLedger()
  const config = progressConfig()
  const restore = installProgressRouter({ torrents: [], controls: [] })
  try {
    const input: NewDownloadRecord = {
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'acceptance_unknown',
      source_hash: h1,
      category: 'anime',
    }
    const first = addDownloadRecord(input)
    setDownloadNative(first.id, [h1])
    markDownloadRemoved(first.id)
    const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString()
    const stored = JSON.parse(readFileSync(ledgerFile, 'utf8'))
    for (const record of stored.records)
      Object.assign(record, { added_at: hourAgo, updated_at: hourAgo, removed_at: hourAgo })
    writeFileSync(ledgerFile, JSON.stringify(stored), 'utf8')
    resetOwnedRuntime()

    const again = addDownloadRecord(input)
    setDownloadNative(again.id, [h1])
    assert.notEqual(findDownloadRecord(again.id)?.added_at, hourAgo, 'The record is dated by the new send')
    assert.equal(activeDownloads().count, 1, 'A torrent just accepted counts as on its way')
    const progress = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(progress.downloads[again.id]?.phase, 'missing', 'It gets time to appear in the client')
    assert.equal(findDownloadRecord(again.id)?.removed_at, undefined, 'It stays tracked')
  } finally {
    restore()
  }
})

test('a finished download that Sonarr or Radarr removed from the client is not shown as missing', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = {
    torrents: [
      { hash: h1, state: 'stalledUP', progress: 1, size: 1000 },
      { hash: h2, state: 'stalledUP', progress: 1, size: 1000 },
      { hash: h3, state: 'pausedUP', progress: 1, size: 1000 },
    ],
    controls: [],
  }
  const restore = installProgressRouter(state)
  try {
    const library = [{ key: 'Sonarr:item10', season: 1, part: '', group: 'Best' }]
    const awaitingImport = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      source_hash: h1,
      category: 'anime',
      library,
    })
    const imported = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      source_hash: h2,
      category: 'anime',
      library,
    })
    const untracked = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      source_hash: h3,
      category: 'anime',
    })
    await collectDownloadProgress(config, downloadClients(config))
    assert.equal(findDownloadRecord(awaitingImport.id)?.import?.state, 'pending')
    updateDownloadImport(imported.id, { state: 'imported' })

    state.torrents = []
    const after = await collectDownloadProgress(config, downloadClients(config))
    const view = after.downloads[awaitingImport.id]
    assert.equal(view.phase, 'complete', 'A finished download that left the client is not a warning')
    assert.equal(view.error, undefined)
    assert.equal(view.import?.state, 'pending', 'The import is still confirmed from the library files')
    assert.equal(view.capabilities.remove, true)
    for (const record of [imported, untracked]) {
      assert.equal(after.downloads[record.id], undefined, 'Nothing left to follow, so tracking ends quietly')
      assert.ok(findDownloadRecord(record.id)?.removed_at)
    }

    await controlRecord(config, awaitingImport.id, 'remove', true, downloadClients(config))
    assert.ok(findDownloadRecord(awaitingImport.id)?.removed_at)
    assert.deepEqual(state.controls, [], 'The client is never touched')
  } finally {
    restore()
  }
})

test('a progress poll records every phase change and hand-off of its pass in one ledger write', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = {
    torrents: [
      { hash: h1, state: 'downloading', progress: 0.5, size: 1000 },
      { hash: h2, state: 'stalledUP', progress: 1, size: 1000 },
      { hash: h3, state: 'pausedUP', progress: 1, size: 1000 },
    ],
    queue: [{ nzo_id: 'poll-nzo', status: 'Downloading', percentage: '40' }],
    controls: [],
  }
  const restore = installProgressRouter(state)
  try {
    const torrent = {
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      category: 'anime',
    } as const
    const downloading = addDownloadRecord({ ...torrent, source_hash: h1 })
    const finished = addDownloadRecord({
      ...torrent,
      source_hash: h2,
      library: [{ key: 'Sonarr:item10', season: 1, part: '', group: 'Best' }],
    })
    const untracked = addDownloadRecord({ ...torrent, source_hash: h3 })
    const usenet = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: sabEndpoint(config).endpointId,
      native_id: 'poll-nzo',
      state: 'accepted',
      source_hash: h4,
      category: 'anime',
    })
    const first = await countLedgerWrites(() => collectDownloadProgress(config, downloadClients(config)))
    assert.equal(first.writes, 1, 'Four phase changes, one write')
    assert.equal(findDownloadRecord(downloading.id)?.last_phase, 'downloading')
    assert.equal(findDownloadRecord(usenet.id)?.last_phase, 'downloading')
    assert.equal(
      first.result.downloads[finished.id].import?.state,
      'pending',
      'A download seen finishing in this pass already awaits its import',
    )

    const unchanged = await countLedgerWrites(() => collectDownloadProgress(config, downloadClients(config)))
    assert.equal(unchanged.writes, 0, 'A pass that changes nothing writes nothing')

    state.torrents = [
      { hash: h1, state: 'pausedDL', progress: 0.5, size: 1000 },
      { hash: h2, state: 'stalledUP', progress: 1, size: 1000 },
    ]
    const handedOff = await countLedgerWrites(() => collectDownloadProgress(config, downloadClients(config)))
    assert.equal(handedOff.writes, 1, 'A phase change and a hand-off, one write')
    assert.equal(findDownloadRecord(downloading.id)?.last_phase, 'paused')
    assert.ok(findDownloadRecord(untracked.id)?.removed_at)
  } finally {
    restore()
  }
})

test('failed, incomplete, unbound, and unknown-acceptance reads never permit ledger cleanup', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = { qbReadError: true, sabHistoryError: true, controls: [] }
  const restore = installProgressRouter(state)
  try {
    const torrent = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      source_hash: h1,
      category: 'anime',
    })
    const usenet = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: sabEndpoint(config).endpointId,
      native_id: 'maybe-nzo',
      state: 'accepted',
      source_hash: h2,
      category: 'anime',
    })
    const unknownTorrent = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'acceptance_unknown',
      source_hash: h3,
      category: 'anime',
    })
    const unknownUsenet = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: sabEndpoint(config).endpointId,
      native_id: 'unconfirmed-nzo',
      state: 'acceptance_unknown',
      source_hash: h4,
      category: 'anime',
    })
    const unbound = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: '',
      state: 'accepted',
      source_hash: h5,
      category: 'anime',
    })
    setDownloadPhase(torrent.id, 'missing')
    const unavailable = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(
      unavailable.downloads[torrent.id].phase,
      'missing',
      'A last-known phase is not fresh evidence of absence',
    )
    for (const record of [torrent, usenet, unbound]) {
      assert.equal(unavailable.downloads[record.id].capabilities.remove, false)
      await assert.rejects(controlRecord(config, record.id, 'remove', true, downloadClients(config)))
    }
    for (const record of [unknownTorrent, unknownUsenet]) {
      assert.deepEqual(
        unavailable.downloads[record.id].capabilities,
        { pause: false, resume: false, remove: true, remove_files: false },
        'An unconfirmed send can only be untracked',
      )
      await assert.rejects(controlRecord(config, record.id, 'pause', false, downloadClients(config)))
    }
    state.qbReadError = false
    state.sabHistoryError = false
    state.malformedTorrents = true
    assert.equal(
      (await collectDownloadProgress(config, downloadClients(config))).downloads[torrent.id].capabilities.remove,
      false,
    )
    await assert.rejects(controlRecord(config, torrent.id, 'remove', false, downloadClients(config)))
    state.malformedTorrents = false
    for (const section of ['malformedQueue', 'malformedHistory'] as const) {
      state[section] = true
      const malformed = await collectDownloadProgress(config, downloadClients(config))
      assert.equal(malformed.downloads[usenet.id].capabilities.remove, false)
      await assert.rejects(controlRecord(config, usenet.id, 'remove', false, downloadClients(config)))
      state[section] = false
    }
    const complete = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(complete.downloads[unknownTorrent.id].phase, 'acceptance_unknown')
    assert.equal(complete.downloads[unknownUsenet.id].phase, 'acceptance_unknown')
    assert.equal(complete.downloads[unknownTorrent.id].capabilities.remove_files, false)
    assert.equal(complete.downloads[unknownUsenet.id].capabilities.remove_files, false)
    const cancelled = await cancelRecords(
      config,
      [unknownTorrent.id, unknownUsenet.id, unbound.id],
      true,
      downloadClients(config),
    )
    assert.equal(cancelled.removed.length, 0, 'Bulk cancellation never silently untracks unconfirmed sends')
    assert.equal(cancelled.failures.length, 3)
    assert.deepEqual(state.controls, [])
    assert.equal(findAcquisitionRecord(h3)?.state, 'acceptance_unknown')
    assert.equal(findAcquisitionRecord(h4)?.state, 'acceptance_unknown')
    assert.equal(downloadRecords().length, 5)
    await controlRecord(config, unknownUsenet.id, 'remove', true, downloadClients(config))
    assert.deepEqual(
      state.controls,
      [],
      'Untracking an unconfirmed send never touches the client, even when file deletion was requested',
    )
    assert.equal(downloadRecords().length, 4)
    assert.equal(
      downloadRecords().some(record => record.id === unknownUsenet.id),
      false,
    )
  } finally {
    restore()
  }
})

test('SABnzbd unknown-size percentages and mixed-case statuses match their capabilities', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = {
    queue: [{ nzo_id: 'half-nzo', status: 'pAuSeD', percentage: '50' }],
    history: [{ nzo_id: 'failed-nzo', status: 'fAiLeD', fail_message: 'Repair failed', loaded: false }],
    controls: [],
  }
  const restore = installProgressRouter(state)
  try {
    const queued = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: sabEndpoint(config).endpointId,
      native_id: 'half-nzo',
      state: 'accepted',
      source_hash: h1,
      category: 'anime',
    })
    const failed = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: sabEndpoint(config).endpointId,
      native_id: 'failed-nzo',
      state: 'accepted',
      source_hash: h2,
      category: 'anime',
    })
    const progress = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(progress.downloads[queued.id].total_size, 0)
    assert.equal(progress.downloads[queued.id].progress, 0.5)
    assert.equal(progress.downloads[queued.id].phase, 'paused')
    assert.deepEqual(progress.downloads[queued.id].capabilities, {
      pause: false,
      resume: true,
      remove: true,
      remove_files: true,
    })
    assert.equal(progress.downloads[failed.id].phase, 'error')
    assert.equal(progress.downloads[failed.id].error, 'Repair failed')
    assert.equal(progress.downloads[failed.id].capabilities.remove_files, true)
    state.queue![0].status = 'dOwNlOaDiNg'
    const downloading = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(downloading.downloads[queued.id].capabilities.pause, true)
    assert.equal(downloading.downloads[queued.id].capabilities.resume, false)
  } finally {
    restore()
  }
})

test('unfinished forced, queued, and metadata torrent states expose pause', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = { controls: [] }
  const restore = installProgressRouter(state)
  try {
    const record = addDownloadRecord({
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpointId(config),
      state: 'accepted',
      source_hash: h1,
      category: 'anime',
    })
    for (const [nativeState, phase] of [
      ['forcedDL', 'downloading'],
      ['queuedDL', 'queued'],
      ['metaDL', 'queued'],
      ['forcedMetaDL', 'queued'],
    ] as const) {
      state.torrents = [{ hash: h1, state: nativeState, progress: 0.2 }]
      const view = (await collectDownloadProgress(config, downloadClients(config))).downloads[record.id]
      assert.equal(view.phase, phase)
      assert.deepEqual(view.capabilities, { pause: true, resume: false, remove: true, remove_files: true })
    }
    state.torrents = [{ hash: h1, state: 'forcedDL', progress: 1 }]
    assert.equal(
      (await collectDownloadProgress(config, downloadClients(config))).downloads[record.id].capabilities.pause,
      false,
    )
  } finally {
    restore()
  }
})

function followedTorrent(config: ReturnType<typeof progressConfig>) {
  return addDownloadRecord({
    protocol: 'torrent',
    client: 'qbittorrent',
    endpoint: qbEndpointId(config),
    state: 'accepted',
    source_hash: h1,
    category: 'anime',
  })
}

test('qBittorrent pause and resume answer with the state they lead to, not the one it still reports', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = {
    torrents: [{ hash: h1, state: 'downloading', progress: 0.5, size: 1000 }],
    controls: [],
    staleQbReads: 2,
  }
  const restore = installProgressRouter(state)
  try {
    const record = followedTorrent(config)
    const clients = downloadClients(config)
    assert.equal((await controlRecord(config, record.id, 'pause', false, clients)).download?.phase, 'paused')
    assert.equal(activeDownloads().count, 0)
    assert.equal((await controlRecord(config, record.id, 'resume', false, clients)).download?.phase, 'downloading')
    assert.equal(activeDownloads().count, 1, 'A resumed download is followed again')

    const [paused, resumed] = await Promise.all([
      controlRecord(config, record.id, 'pause', false, clients),
      controlRecord(config, record.id, 'resume', false, clients),
    ])
    assert.deepEqual([paused.download?.phase, resumed.download?.phase], ['paused', 'downloading'])
  } finally {
    restore()
  }
})

test('a pause that never shows is given up on by time, however slowly qBittorrent answers', async t => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = {
    torrents: [{ hash: h1, state: 'downloading', progress: 0.5, size: 1000 }],
    controls: [],
    staleQbReads: Infinity,
  }
  const restore = installProgressRouter(state)
  const routed = globalThis.fetch
  const now = performance.now.bind(performance)
  let answering = 0
  let reads = 0
  t.mock.method(performance, 'now', () => now() + answering)
  globalThis.fetch = async (input, init) => {
    if (state.controls.length && String(input).includes('/torrents/info')) {
      answering += 3_000
      reads++
    }
    return routed(input, init)
  }
  try {
    const record = followedTorrent(config)
    const { download } = await controlRecord(config, record.id, 'pause', false, downloadClients(config))
    assert.equal(download?.phase, 'downloading')
    assert.equal(reads, 2, 'The second answer comes after the time is up')
  } finally {
    restore()
  }
})

test('a pause qBittorrent accepted stands when the torrent cannot be read back', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = {
    torrents: [{ hash: h1, state: 'downloading', progress: 0.5, size: 1000 }],
    controls: [],
  }
  const restore = installProgressRouter(state)
  const routed = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const response = await routed(input, init)
    if (String(input).endsWith('/torrents/stop')) state.qbReadError = true
    return response
  }
  try {
    const record = followedTorrent(config)
    setDownloadPhase(record.id, 'downloading')
    const { download } = await controlRecord(config, record.id, 'pause', false, downloadClients(config))
    assert.match(download?.error || '', /could not be reached/)
    assert.equal(download?.phase, 'downloading', 'The last known state is shown')
  } finally {
    restore()
  }
})

test('SABnzbd pause and resume read only the queue and answer with the updated download', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = {
    queue: [{ nzo_id: 'live-nzo', status: 'Downloading', mb: '1000', mbleft: '500', percentage: '50' }],
    history: [],
    controls: [],
    sabReads: [],
  }
  const restore = installProgressRouter(state)
  try {
    const record = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: sabEndpoint(config).endpointId,
      native_id: 'live-nzo',
      state: 'accepted',
      source_hash: h1,
      category: 'anime',
    })
    const paused = await controlRecord(config, record.id, 'pause', false, downloadClients(config))
    assert.deepEqual(state.sabReads, ['queue', 'queue'], 'One read finds the job, one confirms the pause')
    assert.equal(paused.download?.record_id, record.id)
    assert.equal(paused.download?.phase, 'paused')
    assert.deepEqual(paused.download?.capabilities, { pause: false, resume: true, remove: true, remove_files: true })
    state.sabReads = []
    const resumed = await controlRecord(config, record.id, 'resume', false, downloadClients(config))
    assert.deepEqual(state.sabReads, ['queue', 'queue'])
    assert.equal(resumed.download?.phase, 'downloading')
    assert.equal(findDownloadRecord(record.id)?.last_phase, 'downloading', 'The confirmed phase is saved')
    const removed = await controlRecord(config, record.id, 'remove', false, downloadClients(config))
    assert.equal(removed.download, null, 'A removed download is no longer followed')
  } finally {
    restore()
  }
})

/** The history answers just before the job arrives there, and the queue just after the job left it. */
async function whileJobMoves(run: (config: ReturnType<typeof progressConfig>, state: ProgressRouter) => Promise<void>) {
  cleanLedger()
  const job = { nzo_id: 'moving-nzo', status: 'Downloading' }
  const state: ProgressRouter = { queue: [job], history: [], controls: [] }
  const restore = installProgressRouter(state)
  const routed = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const { searchParams } = new URL(String(input))
    if (searchParams.get('mode') === 'queue' && !searchParams.has('name')) {
      await new Promise(resolve => setImmediate(resolve))
      state.queue = []
      state.history = [{ ...job, status: 'Verifying', bytes: 1000 }]
    }
    return routed(input, init)
  }
  try {
    await run(progressConfig(), state)
  } finally {
    restore()
  }
}

const followedJob = (config: ReturnType<typeof progressConfig>) =>
  addDownloadRecord({
    protocol: 'usenet',
    client: 'sabnzbd',
    endpoint: sabEndpoint(config).endpointId,
    native_id: 'moving-nzo',
    state: 'accepted',
    source_hash: h1,
    category: 'anime',
  })

test('a job that moves from the SABnzbd queue to its history during a read is still followed', async () => {
  await whileJobMoves(async config => {
    const record = followedJob(config)
    const { downloads } = await collectDownloadProgress(config, downloadClients(config))
    assert.equal(downloads[record.id].phase, 'verifying')
  })
  await whileJobMoves(async config => {
    const presence = await downloadClients(config).usenet.presence([followedJob(config)], [])
    assert.deepEqual([[...presence.ids], presence.complete], [['moving-nzo'], true])
  })
})

test('a job that moves during a cancellation is not called removed while SABnzbd still has it', async () => {
  await whileJobMoves(async (config, state) => {
    const record = followedJob(config)
    const result = await cancelRecords(config, [record.id], false, downloadClients(config))
    assert.equal(state.controls.length, 1, 'SABnzbd is asked to delete it')
    assert.deepEqual([result.removed.length, result.failures.length], [0, 1])
    assert.ok(findDownloadRecord(record.id) && !findDownloadRecord(record.id)?.removed_at, 'It stays tracked')
  })
})

test('a job SABnzbd no longer has costs one more history read, and none once it was complete', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = { controls: [], sabReads: [] }
  const restore = installProgressRouter(state)
  try {
    const record = followedJob(config)
    const view = (await collectDownloadProgress(config, downloadClients(config))).downloads[record.id]
    assert.equal(view.phase, 'missing')
    assert.deepEqual(state.sabReads, ['queue', 'history', 'history', 'history', 'history'])
    setDownloadPhase(record.id, 'complete')
    state.sabReads = []
    await collectDownloadProgress(config, downloadClients(config))
    assert.deepEqual(state.sabReads, ['queue', 'history', 'history'])
  } finally {
    restore()
  }
})

test('a job that already left the SABnzbd queue cannot be paused and is still followed', async () => {
  cleanLedger()
  const config = progressConfig()
  const state: ProgressRouter = {
    queue: [],
    history: [{ nzo_id: 'done-nzo', status: 'Completed', loaded: false }],
    controls: [],
  }
  const restore = installProgressRouter(state)
  try {
    const record = addDownloadRecord({
      protocol: 'usenet',
      client: 'sabnzbd',
      endpoint: sabEndpoint(config).endpointId,
      native_id: 'done-nzo',
      state: 'accepted',
      source_hash: h1,
      category: 'anime',
    })
    setDownloadPhase(record.id, 'complete')
    await assert.rejects(controlRecord(config, record.id, 'pause', false, downloadClients(config)), /queue/)
    assert.equal(state.controls.length, 0)
    assert.ok(findDownloadRecord(record.id), 'A queue-only read never proves the job gone')
  } finally {
    restore()
  }
})
