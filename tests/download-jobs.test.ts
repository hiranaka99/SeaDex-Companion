import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createDownloadJobStore } from '../server/download-jobs.js'
import type { DownloadJob } from '../shared/download-contracts.js'

const targets = [{ key: 'result', release: 0 }]
const unit = (index: number) => {
  const hash = index.toString(16).padStart(40, '0')
  return {
    unit_id: `torrent:${hash}`,
    protocol: 'torrent' as const,
    source_hash: hash,
    label: `Unit ${index}`,
    selections: targets,
  }
}

function memoryFile() {
  let saved: unknown = []
  const writes: DownloadJob[][] = []
  return {
    writes,
    saved: () => saved,
    storage: {
      read: () => saved,
      write: (jobs: DownloadJob[]) => {
        saved = structuredClone(jobs)
        writes.push(structuredClone(jobs))
      },
    },
  }
}

test('a 30-unit job writes the jobs file when it begins and when it finishes, not on every unit', async () => {
  const file = memoryFile()
  const store = createDownloadJobStore(file.storage)
  const units = Array.from({ length: 30 }, (_, index) => unit(index + 1))
  const job = store.begin(targets, units)
  for (const [index, entry] of units.entries()) {
    await nextTurn()
    if (index % 5 === 4)
      store.failure(job.id, { ...entry, code: 'client', error: 'refused', selections: entry.selections })
    else store.added(job.id, entry.unit_id, { native_id: entry.source_hash })
  }
  const finished = store.finish(job.id)
  assert.equal(file.writes.length, 2, 'Only the job beginning and its finish are written while units settle quickly')
  assert.equal(file.writes[0].at(-1)?.finished, false)
  assert.deepEqual(file.writes[1].at(-1), finished)
  assert.equal(finished.added.length, 24)
  assert.equal(finished.failures.length, 6)
  assert.deepEqual(finished.pending, [])
})

test('units that settle while a job runs reach the jobs file together once the flush delay passes', async () => {
  const file = memoryFile()
  const store = createDownloadJobStore(file.storage, { flushDelayMs: 5 })
  const units = [unit(1), unit(2), unit(3)]
  const job = store.begin(targets, units)
  store.added(job.id, units[0].unit_id, { native_id: units[0].source_hash })
  store.added(job.id, units[1].unit_id, { native_id: units[1].source_hash })
  assert.equal(file.writes.length, 1, 'Settled units wait in memory')
  assert.deepEqual(
    store.get(job.id)?.added.map(entry => entry.unit_id),
    [units[0].unit_id, units[1].unit_id],
    'Readers see settled units at once',
  )
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(file.writes.length, 2, 'Both units are written in one flush')
  assert.deepEqual(
    file.writes[1][0].added.map(entry => entry.unit_id),
    [units[0].unit_id, units[1].unit_id],
  )
  store.finish(job.id)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(file.writes.length, 3, 'The finish leaves nothing waiting to be written')
})

test('a job beginning and a storage failure are written before the job changes', () => {
  let failWrite = false
  const file = memoryFile()
  const store = createDownloadJobStore({
    read: file.storage.read,
    write: jobs => {
      if (failWrite) throw new Error('disk full')
      file.storage.write(jobs)
    },
  })
  const units = [unit(1), unit(2)]
  failWrite = true
  assert.throws(() => store.begin(targets, units), /disk full/)
  assert.equal(store.active(), false, 'A job whose beginning was not written never starts')
  failWrite = false
  const job = store.begin(targets, units)
  failWrite = true
  assert.throws(
    () => store.failure(job.id, { ...units[0], code: 'storage', error: 'ledger write failed' }),
    /disk full/,
  )
  assert.deepEqual(
    store.get(job.id)?.pending.map(entry => entry.unit_id),
    [units[0].unit_id, units[1].unit_id],
    'An unwritten storage failure leaves the job as it was',
  )
  failWrite = false
  store.failure(job.id, { ...units[0], code: 'storage', error: 'ledger write failed' })
  assert.deepEqual(
    (file.saved() as DownloadJob[])[0].failures.map(entry => entry.code),
    ['storage'],
    'A storage failure stops the job, so it is written at once',
  )
  store.finish(job.id)
  assert.equal((file.saved() as DownloadJob[])[0].finished, true)
})

test('a job whose finish cannot be written still ends, and is written once the disk has room', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let failWrite = false
  const file = memoryFile()
  const store = createDownloadJobStore(
    {
      read: file.storage.read,
      write: jobs => {
        if (failWrite) throw new Error('disk full')
        file.storage.write(jobs)
      },
    },
    { retryDelayMs: 100 },
  )
  const job = store.begin(targets, [unit(1)])
  failWrite = true
  assert.equal(store.finish(job.id).finished, true)
  assert.equal(store.active(), false, 'The next download can be sent')
  t.mock.timers.tick(100)
  assert.equal((file.saved() as DownloadJob[])[0].finished, false)
  failWrite = false
  t.mock.timers.tick(100)
  assert.equal((file.saved() as DownloadJob[])[0].finished, true)
})

test('a restart mid-job marks its unwritten units interrupted and keeps the units already written', () => {
  const file = memoryFile()
  const store = createDownloadJobStore(file.storage, { flushDelayMs: 60_000 })
  const units = [unit(1), unit(2), unit(3)]
  const job = store.begin(targets, units)
  store.added(job.id, units[0].unit_id, { native_id: units[0].source_hash, record_id: 'record-1' })
  store.flush()
  store.added(job.id, units[1].unit_id, { native_id: units[1].source_hash, record_id: 'record-2' })
  const restarted = createDownloadJobStore(file.storage)
  restarted.restore()
  const recovered = restarted.get(job.id)!
  assert.equal(recovered.finished, true)
  assert.equal(restarted.active(), false, 'Nothing is sent again after a restart')
  assert.deepEqual(
    recovered.added.map(entry => [entry.unit_id, entry.record_id]),
    [[units[0].unit_id, 'record-1']],
  )
  assert.deepEqual(
    recovered.failures.map(entry => [entry.unit_id, entry.code]),
    [
      [units[1].unit_id, 'interrupted'],
      [units[2].unit_id, 'interrupted'],
    ],
  )
  assert.deepEqual(recovered.pending, [])
})

test('readers and callers hold copies that cannot change a stored job', () => {
  const store = createDownloadJobStore(memoryFile().storage)
  const units = [unit(1), unit(2)]
  const job = store.begin(targets, units)
  units[0].label = 'changed by the caller'
  job.pending.length = 0
  store.added(job.id, units[1].unit_id, { native_id: units[1].source_hash })
  const read = store.get(job.id)!
  read.added.length = 0
  read.pending[0].selections.push({ key: 'other', release: 1 })
  const finished = store.finish(job.id)
  finished.failures.length = 0
  const stored = store.get(job.id)!
  assert.deepEqual(
    stored.added.map(entry => entry.unit_id),
    [units[1].unit_id],
  )
  assert.deepEqual(
    stored.failures.map(entry => [entry.label, entry.code, entry.selections]),
    [['Unit 1', 'unsettled', targets]],
  )
})

test('every job transition and unit completion is signalled once the store reads the change', () => {
  const file = memoryFile()
  const seen: string[] = []
  const revisions = new Set<number>()
  const store = createDownloadJobStore(file.storage, {
    changed: () => {
      revisions.add(store.revision())
      const job = store.get()
      seen.push(`${job?.pending.length}/${job?.added.length}/${job?.failures.length}/${job?.finished}`)
    },
  })
  store.restore()
  assert.deepEqual(seen, [], 'restoring the jobs at startup signals nothing')
  const units = [unit(1), unit(2), unit(3)]
  const job = store.begin(targets, units)
  store.added(job.id, units[0].unit_id)
  store.failure(job.id, { ...units[1], code: 'client', error: 'refused' })
  store.finish(job.id)
  assert.deepEqual(seen, ['3/0/0/false', '2/1/0/false', '1/1/1/false', '0/1/2/true'])
  assert.equal(revisions.size, seen.length)
  assert.ok(revisions.has(store.revision()), 'reading the same job preserves its revision')
})
