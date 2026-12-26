import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import zlib, { gzipSync } from 'node:zlib'
import { DATA_DIR } from '../server/paths.js'
import {
  UsenetSearchStore,
  type SearchRecord,
  type StoredCandidate,
  type StoredCheck,
  type UsenetSearchStoreOptions,
} from '../server/usenet-search-store.js'

const FINGERPRINT = 'a'.repeat(24)
const OTHER_FINGERPRINT = 'b'.repeat(24)
const SOURCE = 'c'.repeat(40)
const PRIVATE_SOURCE = `files:${'d'.repeat(40)}`
const THIRD_SOURCE = 'e'.repeat(40)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const SEARCHED_AT = 1_800_000_000_000
const NO_USAGE = { searches: 0, fetches: 0 }
function workspace(t: TestContext) {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  const directory = fs.mkdtempSync(join(DATA_DIR, 'usenet-search-store-'))
  const file = join(directory, 'usenet_search.json')
  const nzbDir = join(directory, 'nzb_store')
  const opened: UsenetSearchStore[] = []
  const logged: string[] = []
  for (const level of ['warn', 'error'] as const)
    t.mock.method(console, level, (line: unknown) => {
      logged.push(String(line))
    })
  t.after(() => {
    for (const store of opened) store.reset()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return {
    directory,
    file,
    nzbDir,
    logged,
    hasNzb: (sha256: string) => fs.existsSync(join(nzbDir, `${sha256}.nzb.gz`)),
    open(options?: UsenetSearchStoreOptions, path = file): UsenetSearchStore {
      const store = new UsenetSearchStore(path, nzbDir, options)
      opened.push(store)
      return store
    },
  }
}

const nzb = (label: string) => new TextEncoder().encode(`<nzb><file subject="${label}"><segments/></file></nzb>`)
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const source = (index: number) => index.toString(16).padStart(40, '0')

function candidate(indexerId: number, digit: string, overrides: Partial<StoredCandidate> = {}): StoredCandidate {
  return {
    entry_id: `${indexerId}-${digit.repeat(20)}`,
    indexer_id: indexerId,
    indexer: 'Indexer One',
    title: '[Group] Show - 01 (BD 1080p)',
    size: 1_500_000_000,
    files: 14,
    posted_at: 1_700_000_000_000,
    info_url: 'https://indexer.test/details/abc',
    download: { link: 'ZW5jcnlwdGVkLWxpbmstb2YtdGhlLWluZGV4ZXI=', file: 'Show.S01.BD.1080p-Group.nzb' },
    ...overrides,
  }
}

function checked(at: number, nzbSha256?: string, proof: StoredCheck['proof'] = 'exact'): StoredCheck {
  return {
    at,
    proof,
    files_matched: 12,
    names_matched: 12,
    files_expected: 12,
    sizes_known: true,
    ...(nzbSha256 ? { nzb_sha256: nzbSha256 } : {}),
  }
}

function record(
  sourceId = SOURCE,
  candidates: StoredCandidate[] = [candidate(1, 'a')],
  overrides: Partial<SearchRecord> = {},
): SearchRecord {
  return {
    source_id: sourceId,
    fingerprint: FINGERPRINT,
    searched_at: SEARCHED_AT,
    last_attempt_at: SEARCHED_AT,
    retry_at: 0,
    indexers: [{ id: 1, name: 'Indexer One', answered: true, at: SEARCHED_AT }],
    candidates,
    ...overrides,
  }
}

test('a fetch recorded with a durable put is on disk before put returns, a search-only update only after a flush', async t => {
  const { file, open } = workspace(t)
  const store = open()
  store.put(record())
  assert.equal(fs.existsSync(file), false, 'a search-only update waits for the batched write')
  assert.equal(open().get(FINGERPRINT, SOURCE), undefined)

  const bytes = nzb('checked post')
  const stored = await store.storeNzb(bytes)
  const found = store.get(FINGERPRINT, SOURCE)!
  found.candidates[0].check = checked(SEARCHED_AT + MINUTE, stored)
  store.put(found, { durable: true })
  const afterCrash = open()
  assert.deepEqual(afterCrash.get(FINGERPRINT, SOURCE)?.candidates[0].check, checked(SEARCHED_AT + MINUTE, stored))
  assert.deepEqual(afterCrash.readNzb(stored), bytes)

  store.put(record(PRIVATE_SOURCE))
  assert.equal(open().get(FINGERPRINT, PRIVATE_SOURCE), undefined)
  assert.equal(store.flush(), true)
  assert.deepEqual(open().get(FINGERPRINT, PRIVATE_SOURCE), record(PRIVATE_SOURCE))
})

test('a check, a rejection and a grab count are on disk before they return', t => {
  const { file, open } = workspace(t)
  const now = Date.now()
  const store = open()
  store.put(record())
  store.countFetch(FINGERPRINT, 1, now)
  assert.deepEqual(open().usage(FINGERPRINT, 1, now), { searches: 0, fetches: 1 })
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const found = store.get(FINGERPRINT, SOURCE)!
  found.candidates[0].check = checked(now)
  store.put(found, { durable: true })
  assert.deepEqual(open().get(FINGERPRINT, SOURCE), found)
  found.candidates[0].rejected = { at: now, reason: 'import_mismatch' }
  store.put(found, { durable: true })
  assert.deepEqual(open().get(FINGERPRINT, SOURCE), found)
})

test('a store and its journal saved by 3.7.0 load once and lose nothing', t => {
  const { directory, file, logged, open } = workspace(t)
  const journal = join(directory, 'usenet_search.journal.jsonl')
  const now = Date.now()
  const hour = Math.floor(now / HOUR)
  const old = (value: SearchRecord) => ({
    ...value,
    candidates: value.candidates.map(entry => ({
      ...entry,
      grabs: 3,
      ...(entry.check ? { check: { ...entry.check, ratio: [1.021, 1.034] } } : {}),
    })),
  })
  const saved = record(SOURCE, [candidate(1, 'a', { check: checked(now) })])
  const outdated = record(SOURCE, [candidate(1, 'a', { check: checked(now - MINUTE, undefined, 'probable') })])
  const journaled = record(PRIVATE_SOURCE, [candidate(2, 'b', { check: checked(now) })])
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      journal_seq: 2,
      records: [old(saved)],
      usage: [{ fingerprint: FINGERPRINT, indexer_id: 1, hour, searches: 4, fetches: 1 }],
    }),
  )
  const fetch = { fingerprint: FINGERPRINT, indexer_id: 1, at: now }
  fs.writeFileSync(
    journal,
    [
      JSON.stringify({ seq: 1, put: old(outdated) }),
      JSON.stringify({ seq: 2, fetch }),
      JSON.stringify({ seq: 3, put: old(journaled) }),
      JSON.stringify({ seq: 4, fetch }),
      '{"seq":5,"put":{"source_id":"',
    ].join('\n'),
  )
  fs.writeFileSync(`${file}.compact.tmp`, '{')

  const store = open()
  assert.deepEqual(store.get(FINGERPRINT, SOURCE), saved, 'lines the snapshot already holds are skipped')
  assert.deepEqual(store.get(FINGERPRINT, PRIVATE_SOURCE), journaled)
  assert.deepEqual(store.usage(FINGERPRINT, 1, now), { searches: 4, fetches: 2 })
  assert.deepEqual(logged, [])
  assert.deepEqual(fs.readdirSync(directory), ['usenet_search.json'])

  const restarted = open()
  assert.deepEqual(restarted.get(FINGERPRINT, PRIVATE_SOURCE), journaled)
  assert.deepEqual(restarted.usage(FINGERPRINT, 1, now), { searches: 4, fetches: 2 })
})

test('a journal of 3.7.0 stays until its entries are saved', t => {
  const { directory, file, open } = workspace(t)
  const journal = join(directory, 'usenet_search.journal.jsonl')
  const saved = record(SOURCE, [candidate(1, 'a', { check: checked(SEARCHED_AT) })])
  fs.writeFileSync(journal, `${JSON.stringify({ seq: 1, put: saved })}\n`)
  fs.mkdirSync(`${file}.tmp`)
  assert.deepEqual(open().get(FINGERPRINT, SOURCE), saved)
  assert.equal(fs.existsSync(journal), true)
  fs.rmdirSync(`${file}.tmp`)
  assert.deepEqual(open().get(FINGERPRINT, SOURCE), saved)
  assert.equal(fs.existsSync(journal), false)
})

test('records are copied on the way in and out, so a caller cannot change stored state by accident', t => {
  const store = workspace(t).open()
  const input = record()
  store.put(input)
  input.candidates[0].title = 'changed after put'
  input.indexers.length = 0
  const first = store.get(FINGERPRINT, SOURCE)!
  first.candidates.push(candidate(2, 'b'))
  first.candidates[0].download.link = 'changed after get'
  first.retry_at = 5
  assert.deepEqual(store.get(FINGERPRINT, SOURCE), record())
  assert.equal(store.get(OTHER_FINGERPRINT, SOURCE), undefined)
})

test('peek reads the stored record itself, without a copy, and follows the next put', t => {
  const store = workspace(t).open()
  assert.equal(store.peek(FINGERPRINT, SOURCE), undefined)
  store.put(record())
  const seen = store.peek(FINGERPRINT, SOURCE)
  assert.deepEqual(seen, record())
  assert.equal(store.peek(FINGERPRINT, SOURCE), seen, 'two reads give the same object: nothing was copied')
  assert.notEqual(store.get(FINGERPRINT, SOURCE), seen, 'a caller that may change the record still gets a copy')
  assert.equal(store.peek(OTHER_FINGERPRINT, SOURCE), undefined)

  const changed = store.get(FINGERPRINT, SOURCE)!
  changed.retry_at = SEARCHED_AT + HOUR
  store.put(changed)
  assert.equal(store.peek(FINGERPRINT, SOURCE)?.retry_at, SEARCHED_AT + HOUR)
  assert.equal(seen?.retry_at, 0, 'a record read earlier is not changed by a later put')
})

test('a proven candidate, its check, a rejection and the sweep summary survive a restart', async t => {
  const { open } = workspace(t)
  const store = open()
  const proven = await store.storeNzb(nzb('proven post'))
  const saved = record(
    PRIVATE_SOURCE,
    [
      candidate(1, 'a', { check: checked(SEARCHED_AT, proven, 'near_exact') }),
      candidate(2, 'b', {
        indexer: 'Indexer Two',
        size: null,
        check: checked(SEARCHED_AT, sha256(nzb('evicted post')), 'probable'),
        rejected: { at: SEARCHED_AT + HOUR, reason: 'import_mismatch' },
      }),
      candidate(2, 'c', {
        check: {
          at: SEARCHED_AT,
          proof: 'unverified',
          files_matched: 0,
          names_matched: 0,
          files_expected: 12,
          sizes_known: false,
          unavailable: { code: 'rate_limited', retry_at: SEARCHED_AT + DAY },
        },
      }),
    ],
    {
      negative_streak: 2,
      retry_at: SEARCHED_AT + DAY,
      indexers: [
        { id: 1, name: 'Indexer One', answered: true, at: SEARCHED_AT, absences: 3 },
        { id: 2, name: 'Indexer Two', answered: false, at: SEARCHED_AT, retry_at: SEARCHED_AT + DAY, absences: 2 },
      ],
    },
  )
  store.put(saved, { durable: true })
  const restarted = open()
  assert.deepEqual(restarted.get(FINGERPRINT, PRIVATE_SOURCE), saved)
  assert.deepEqual(restarted.readNzb(proven), nzb('proven post'))

  store.reset()
  assert.equal(store.get(FINGERPRINT, PRIVATE_SOURCE), undefined, 'a reset clears memory')
  assert.deepEqual(open().get(FINGERPRINT, PRIVATE_SOURCE), saved, 'and leaves the file alone')
})

test('an invalid record and an invalid candidate are dropped on load while the valid ones are kept', t => {
  const { file, logged, open } = workspace(t)
  const start = Math.floor(Date.now() / HOUR)
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      records: [
        record(SOURCE, [
          candidate(1, 'a'),
          candidate(1, 'b', { download: { link: '', file: 'empty-link.nzb' } }),
          { ...candidate(2, 'c'), entry_id: 'https://indexer.test/get?id=1' },
          { ...candidate(1, 'd'), check: { at: 1, proof: 'certain' } } as unknown as StoredCandidate,
          { ...candidate(1, 'e'), entry_id: candidate(3, 'e').entry_id },
          candidate(1, 'a', { title: 'the same entry listed twice' }),
          { ...candidate(1, 'f'), files: -1, info_url: 'javascript:alert(1)' },
        ]),
        { ...record(PRIVATE_SOURCE), source_id: 'not-a-source' },
        { ...record(PRIVATE_SOURCE), fingerprint: 'short' },
        { ...record(PRIVATE_SOURCE), retry_at: -1 },
        { ...record(PRIVATE_SOURCE), candidates: 'none' },
        'a record that is no object',
        record(THIRD_SOURCE),
      ],
      usage: [
        { fingerprint: FINGERPRINT, indexer_id: 1, hour: start, searches: 4, fetches: 2 },
        { fingerprint: FINGERPRINT, indexer_id: 1, hour: start - 48, searches: 9, fetches: 9 },
        { fingerprint: FINGERPRINT, indexer_id: 'one', hour: start, searches: 1, fetches: 1 },
      ],
      summary: { finished_at: new Date(SEARCHED_AT).toISOString(), searched: 2, queries: [] },
    }),
  )
  const store = open()
  const kept = store.get(FINGERPRINT, SOURCE)!
  const display = candidate(1, 'f')
  delete display.files
  delete display.info_url
  assert.deepEqual(kept.candidates, [candidate(1, 'a'), display], 'unusable display fields are left out')
  assert.deepEqual(store.get(FINGERPRINT, THIRD_SOURCE), record(THIRD_SOURCE))
  assert.deepEqual(store.usage(FINGERPRINT, 1), { searches: 4, fetches: 2 }, 'hours outside the window are dropped')
  assert.equal(logged.length, 1, 'one warning covers the load')
  assert.match(
    logged[0],
    /ignored 5 invalid records and 6 invalid entries/,
    'the sweep summary 3.7.0 stored is no error',
  )
  assert.equal(store.flush(), true)
  const rewritten = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(rewritten.records.length, 2)
  assert.equal(rewritten.usage.length, 1)
})

test('a file of another version, shape or broken JSON starts empty with a warning that quotes nothing', t => {
  const { file, logged, open } = workspace(t)
  fs.writeFileSync(file, JSON.stringify({ version: 2, records: [record()] }))
  assert.equal(open().get(FINGERPRINT, SOURCE), undefined)
  fs.writeFileSync(file, JSON.stringify([record()]))
  assert.equal(open().get(FINGERPRINT, SOURCE), undefined)
  fs.writeFileSync(file, '{"version":1,"records":[{"download":{"link":SENSITIVELINK}}]}')
  const store = open()
  assert.equal(store.get(FINGERPRINT, SOURCE), undefined)
  assert.equal(logged.length, 3)
  assert.equal(
    logged.some(line => /SENSITIVE|link/i.test(line)),
    false,
  )
  store.put(record(), { durable: true })
  assert.deepEqual(open().get(FINGERPRINT, SOURCE), record(), 'the next write replaces the unusable file')
})

test('the stored file holds only allow-listed fields, no key, and are private to the user', t => {
  const { file, logged, open } = workspace(t)
  const store = open()
  const leaking = {
    ...candidate(1, 'a', {
      title: 'Show <b>01</b>\u0007\n',
      info_url: 'https://indexer.test/details/1?apikey=secret-key',
    }),
    download_path: '/1/download?apikey=secret-key&link=abc&file=Show.nzb',
    guid: 'https://indexer.test/api?t=get&id=1&apikey=secret-key',
    nzb: [60, 110, 122, 98],
  } as StoredCandidate
  const wholeAddress = candidate(1, 'b', {
    download: { link: 'https://prowlarr.test/1/download?apikey=secret-key&link=abc', file: 'Show.nzb' },
  })
  const userInfo = candidate(1, 'c', { info_url: 'https://user:secret-key@indexer.test/details/1' })
  store.put(
    {
      ...record(SOURCE, [leaking, wholeAddress, userInfo]),
      settings: { baseUrl: 'https://prowlarr.test', apiKey: 'secret-key' },
    } as SearchRecord,
    { durable: true },
  )
  const text = fs.readFileSync(file, 'utf8')
  assert.equal(text.includes('secret'), false)
  assert.equal(/api_?key/i.test(text), false)
  for (const field of ['download_path', 'guid', 'settings', 'baseUrl', '"nzb"'])
    assert.equal(text.includes(field), false, `${field} is not persisted`)

  const cleaned = candidate(1, 'a', { title: 'Show b 01 /b' })
  delete cleaned.info_url
  const withoutLink = candidate(1, 'c')
  delete withoutLink.info_url
  assert.deepEqual(store.get(FINGERPRINT, SOURCE)?.candidates, [cleaned, withoutLink])
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ['records', 'usage', 'version'])
  assert.equal(logged.length, 1, 'the candidate holding a whole download address is left out with a warning')
  assert.equal(
    logged.some(line => /secret|prowlarr\.test|Show|ZW5j/.test(line)),
    false,
    'no log line carries a link, a title or a key',
  )
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test('put refuses a record without a usable identity', t => {
  const { file, open } = workspace(t)
  const store = open()
  assert.throws(() => store.put({ ...record(), source_id: 'nope' }), TypeError)
  assert.throws(() => store.put({ ...record(), fingerprint: 'A'.repeat(24) }), TypeError)
  assert.throws(() => store.put({ ...record(), searched_at: Number.NaN }), TypeError)
  assert.throws(() => store.countFetch('nope', 1), TypeError)
  assert.equal(store.flush(), true)
  assert.equal(fs.existsSync(file), false, 'nothing was changed')
})

test('storeNzb and readNzb round-trip by SHA-256, and a corrupted file reads as null', async t => {
  const { nzbDir, hasNzb, open } = workspace(t)
  const store = open()
  const bytes = nzb('round trip')
  const name = await store.storeNzb(bytes)
  const path = join(nzbDir, `${name}.nzb.gz`)
  assert.equal(name, sha256(bytes))
  assert.deepEqual(fs.readdirSync(nzbDir), [`${name}.nzb.gz`], 'no temporary file is left behind')
  assert.equal(hasNzb(name), true)
  assert.deepEqual(await store.readForSend(name), bytes)
  assert.equal(await store.readForSend(`../${name}`), null)
  assert.deepEqual(store.readNzb(name), bytes)
  assert.deepEqual(open().readNzb(name), bytes)
  if (process.platform !== 'win32') assert.equal(fs.statSync(path).mode & 0o777, 0o600)

  assert.equal(store.readNzb('f'.repeat(64)), null)
  assert.equal(store.readNzb(`../${name}`), null)

  fs.writeFileSync(path, gzipSync(nzb('another post under the same name')))
  assert.equal(await store.readForSend(name), null, 'content that does not hash to its name is not an NZB')
  assert.equal(hasNzb(name), false, 'and the file is removed')

  assert.equal(await store.storeNzb(bytes), name)
  fs.writeFileSync(path, fs.readFileSync(path).subarray(0, 12))
  assert.equal(store.readNzb(name), null, 'a torn file is not an NZB')

  assert.equal(await store.storeNzb(new Uint8Array(0)), sha256(new Uint8Array(0)))
  assert.equal(hasNzb(sha256(new Uint8Array(0))), false, 'an empty NZB is not stored')
})

test('storeNzb compresses at gzip level 1 and writes off the event loop, in a private directory', async t => {
  const { nzbDir, open } = workspace(t)
  const store = open()
  const bytes = new TextEncoder().encode(`<nzb>${'<file subject="Show - 01.mkv"><segments/></file>'.repeat(400)}</nzb>`)
  // Checking candidates must not freeze the server: no synchronous gzip and no synchronous write of the file.
  t.mock.method(zlib, 'gzipSync', () => {
    throw new Error('synchronous gzip')
  })
  const writeFileSync = fs.writeFileSync
  t.mock.method(fs, 'writeFileSync', (path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(path).startsWith(nzbDir)) throw new Error('synchronous NZB write')
    return Reflect.apply(writeFileSync, fs, [path, ...rest])
  })
  syncBuiltinESMExports()
  t.after(() => syncBuiltinESMExports())

  const pending = store.storeNzb(bytes)
  assert.ok(pending instanceof Promise)
  const name = await pending
  t.mock.restoreAll()
  syncBuiltinESMExports()
  assert.equal(name, sha256(bytes))
  const path = join(nzbDir, `${name}.nzb.gz`)
  assert.deepEqual(fs.readFileSync(path), zlib.gzipSync(bytes, { level: 1 }), 'fast gzip')
  assert.deepEqual(store.readNzb(name), bytes)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path).mode & 0o777, 0o600)
    assert.equal(fs.statSync(nzbDir).mode & 0o777, 0o700)
  }
})

test('the same NZB stored twice at once is written once, and a write that fails leaves nothing under its name', async t => {
  const { nzbDir, logged, hasNzb, open } = workspace(t)
  const store = open()
  const bytes = nzb('stored by two checks at once')
  const [first, second] = await Promise.all([store.storeNzb(bytes), store.storeNzb(bytes)])
  assert.equal(first, sha256(bytes))
  assert.equal(second, first)
  assert.deepEqual(fs.readdirSync(nzbDir), [`${first}.nzb.gz`])
  assert.deepEqual(open().readNzb(first), bytes)

  const refused = nzb('the disk refuses this one')
  t.mock.method(fsPromises, 'rename', async () => {
    throw new Error('rename refused')
  })
  syncBuiltinESMExports()
  t.after(() => syncBuiltinESMExports())
  assert.equal(await store.storeNzb(refused), sha256(refused), 'storing never throws')
  t.mock.restoreAll()
  syncBuiltinESMExports()
  assert.equal(hasNzb(sha256(refused)), false, 'the NZB counts as evicted')
  assert.deepEqual(fs.readdirSync(nzbDir), [`${first}.nzb.gz`], 'its temporary file is removed')
  assert.ok(logged.some(line => line.includes('could not save a file')))
})

test('NZBs beyond the limit go oldest check first, and every check stays', async t => {
  const { nzbDir, hasNzb, open } = workspace(t)
  const payload = () => new Uint8Array(randomBytes(2048))
  const probe = open()
  const size = fs.statSync(join(nzbDir, `${await probe.storeNzb(payload())}.nzb.gz`)).size
  probe.retainFingerprint(null)
  assert.deepEqual(fs.readdirSync(nzbDir), [])

  const store = open({ nzbBudgetBytes: size * 2 + 16 })
  const now = Date.now()
  let sources = 0
  const check = async (age: number) => {
    const name = await store.storeNzb(payload())
    const id = source(++sources)
    store.put(record(id, [candidate(1, 'a', { check: checked(now - age, name) })]), { durable: true })
    return { id, name, check: checked(now - age, name) }
  }
  const stored = (...entries: { name: string }[]) => entries.map(entry => hasNzb(entry.name))

  const twoDays = await check(2 * DAY)
  const threeDays = await check(3 * DAY)
  assert.deepEqual(stored(twoDays, threeDays), [true, true], 'within the limit nothing is evicted')
  const oneHour = await check(HOUR)
  assert.deepEqual(stored(threeDays, twoDays, oneHour), [false, true, true], 'the oldest goes first')
  const justNow = await check(0)
  assert.deepEqual(stored(twoDays, oneHour, justNow), [false, true, true])

  const restarted = open()
  for (const evicted of [threeDays, twoDays]) {
    assert.deepEqual(restarted.get(FINGERPRINT, evicted.id)?.candidates[0].check, evicted.check)
    assert.equal(restarted.readNzb(evicted.name), null)
  }
  assert.equal(restarted.readNzb(justNow.name)?.length, 2048)
})

test('retainSources drops the records of sources that left the results with their NZBs, and a shared NZB survives while one candidate names it', async t => {
  const { file, nzbDir, hasNzb, open } = workspace(t)
  fs.mkdirSync(nzbDir, { recursive: true })
  const unreferenced = join(nzbDir, `${'9'.repeat(64)}.nzb.gz`)
  const unfinished = join(nzbDir, `${'8'.repeat(64)}.nzb.gz.tmp`)
  const foreign = join(nzbDir, 'notes.txt')
  for (const path of [unreferenced, unfinished, foreign]) fs.writeFileSync(path, 'left behind')

  const store = open()
  const now = Date.now()
  const shared = await store.storeNzb(nzb('shared by two sources'))
  const own = await store.storeNzb(nzb('of one source'))
  store.put(record(SOURCE, [candidate(1, 'a', { check: checked(now, shared) })]), { durable: true })
  store.put(record(PRIVATE_SOURCE, [candidate(1, 'b', { check: checked(now, shared) })]), { durable: true })
  store.put(record(THIRD_SOURCE, [candidate(2, 'c', { check: checked(now, own) }), candidate(2, 'd')]), {
    durable: true,
  })
  assert.deepEqual(
    [unreferenced, unfinished, foreign].map(path => fs.existsSync(path)),
    [false, false, true],
    'files no candidate names are removed when the store prunes; files that are not NZBs are left alone',
  )

  const waiting = await store.storeNzb(nzb('stored, its record not written yet'))
  assert.equal(store.retainSources(new Set([SOURCE, source(1)])), 2)
  assert.deepEqual(store.get(FINGERPRINT, SOURCE)?.candidates[0].check, checked(now, shared))
  assert.equal(store.get(FINGERPRINT, PRIVATE_SOURCE), undefined)
  assert.equal(store.get(FINGERPRINT, THIRD_SOURCE), undefined)
  assert.equal(hasNzb(shared), true)
  assert.equal(hasNzb(own), false)
  assert.equal(hasNzb(waiting), true, 'a just-stored NZB waits for the record that names it')
  assert.equal(store.pruneNzbs(Date.now() + HOUR), 1)
  assert.equal(hasNzb(waiting), false)

  assert.equal(store.retainSources(new Set([SOURCE])), 0)
  assert.equal(store.flush(), true)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).records.length, 1)
  assert.equal(store.retainSources(new Set()), 1)
  assert.equal(hasNzb(shared), false)
  assert.equal(store.flush(), true)
  assert.equal(open().get(FINGERPRINT, SOURCE), undefined)
})

test('retainFingerprint drops the records, counters and NZBs of another connection, and null drops everything', async t => {
  const { nzbDir, hasNzb, open } = workspace(t)
  const store = open()
  const now = Date.now()
  const kept = await store.storeNzb(nzb('of this connection'))
  const dropped = await store.storeNzb(nzb('of the other connection'))
  store.put(record(SOURCE, [candidate(1, 'a', { check: checked(now, kept) })]), { durable: true })
  store.put(record(SOURCE, [candidate(1, 'b', { check: checked(now, dropped) })], { fingerprint: OTHER_FINGERPRINT }), {
    durable: true,
  })
  store.put(record(PRIVATE_SOURCE, undefined, { fingerprint: OTHER_FINGERPRINT }))
  store.countFetch(FINGERPRINT, 1, now)
  store.countFetch(OTHER_FINGERPRINT, 1, now)
  store.countSearch(OTHER_FINGERPRINT, 2, now)

  assert.equal(store.retainFingerprint(FINGERPRINT), 2)
  assert.equal(store.get(OTHER_FINGERPRINT, SOURCE), undefined)
  assert.ok(store.get(FINGERPRINT, SOURCE))
  assert.equal(hasNzb(kept), true)
  assert.equal(hasNzb(dropped), false)
  assert.deepEqual(store.usage(FINGERPRINT, 1, now), { searches: 0, fetches: 1 })
  assert.deepEqual(store.usage(OTHER_FINGERPRINT, 1, now), NO_USAGE)
  assert.deepEqual(store.usage(OTHER_FINGERPRINT, 2, now), NO_USAGE)
  assert.equal(store.flush(), true)
  const restarted = open()
  assert.equal(restarted.get(OTHER_FINGERPRINT, SOURCE), undefined)
  assert.deepEqual(restarted.usage(OTHER_FINGERPRINT, 2, now), NO_USAGE)

  assert.equal(store.retainFingerprint(FINGERPRINT), 0, 'an unchanged connection loses nothing')
  assert.equal(hasNzb(kept), true)

  assert.equal(store.retainFingerprint(null), 1)
  assert.equal(store.get(FINGERPRINT, SOURCE), undefined)
  assert.deepEqual(store.usage(FINGERPRINT, 1, now), NO_USAGE)
  assert.deepEqual(fs.readdirSync(nzbDir), [])
  assert.equal(store.flush(), true)
  assert.equal(open().get(FINGERPRINT, SOURCE), undefined)
})

test('usage counters add up within 24 hours, age out afterwards and survive a restart', t => {
  const { file, open } = workspace(t)
  const store = open()
  const start = Math.floor(Date.now() / HOUR) * HOUR
  const leaves = start + HOUR + DAY
  store.countSearch(FINGERPRINT, 7, start)
  store.countSearch(FINGERPRINT, 7, start + 10 * MINUTE)
  store.countSearch(FINGERPRINT, 8, start)
  store.countSearch(OTHER_FINGERPRINT, 7, start)
  assert.equal(fs.existsSync(file), false, 'a search count waits for the batched write')
  store.countFetch(FINGERPRINT, 7, start + 20 * MINUTE)
  assert.deepEqual(
    open().usage(FINGERPRINT, 7, start + HOUR),
    { searches: 2, fetches: 1 },
    'a fetch count is on disk at once, with the searches counted before it',
  )

  assert.deepEqual(store.usage(FINGERPRINT, 7, start + 30 * MINUTE), { searches: 2, fetches: 1 })
  assert.deepEqual(store.usage(FINGERPRINT, 8, start + 30 * MINUTE), { searches: 1, fetches: 0 })
  assert.deepEqual(store.usage(OTHER_FINGERPRINT, 7, start + 30 * MINUTE), { searches: 1, fetches: 0 })
  assert.deepEqual(store.usage(FINGERPRINT, 9, start + 30 * MINUTE), NO_USAGE)
  assert.deepEqual(store.usage(FINGERPRINT, 7, start + 23 * HOUR), { searches: 2, fetches: 1 })
  assert.deepEqual(store.usage(FINGERPRINT, 7, leaves - 1), { searches: 2, fetches: 1 })
  assert.deepEqual(store.usage(FINGERPRINT, 7, leaves), NO_USAGE, 'an hour leaves the window a day after it ends')

  store.countSearch(FINGERPRINT, 7, start + 2 * HOUR)
  assert.deepEqual(store.usage(FINGERPRINT, 7, leaves), { searches: 1, fetches: 0 }, 'hours age out one by one')
  assert.equal(store.flush(), true)
  assert.deepEqual(open().usage(FINGERPRINT, 7, start + 2 * HOUR), { searches: 3, fetches: 1 })
  assert.deepEqual(open().usage(FINGERPRINT, 8, start), { searches: 1, fetches: 0 })

  store.countSearch(FINGERPRINT, 7, start + 3 * DAY)
  assert.deepEqual(store.usage(FINGERPRINT, 7, start + 2 * HOUR), NO_USAGE)
  assert.deepEqual(store.usage(FINGERPRINT, 7, start + 3 * DAY), { searches: 1, fetches: 0 })
})

test('nextFetchAt reports when the oldest hour leaves the window, and a limit of 0 never blocks', t => {
  const store = workspace(t).open()
  const start = Math.floor(Date.now() / HOUR) * HOUR
  const now = start + 3 * HOUR
  assert.equal(store.nextFetchAt(FINGERPRINT, 7, 1, now), now, 'an unused indexer is available')
  store.countFetch(FINGERPRINT, 7, start)
  store.countFetch(FINGERPRINT, 7, start + 2 * HOUR)
  store.countFetch(FINGERPRINT, 7, start + 2 * HOUR + MINUTE)
  store.countSearch(FINGERPRINT, 7, start + HOUR)

  assert.equal(store.nextFetchAt(FINGERPRINT, 7, 4, now), now, 'below the limit')
  const oldestLeaves = start + HOUR + DAY
  assert.equal(store.nextFetchAt(FINGERPRINT, 7, 3, now), oldestLeaves)
  assert.equal(store.usage(FINGERPRINT, 7, oldestLeaves - 1).fetches, 3)
  assert.equal(store.usage(FINGERPRINT, 7, oldestLeaves).fetches, 2)
  assert.equal(store.nextFetchAt(FINGERPRINT, 7, 2, now), start + 3 * HOUR + DAY)
  assert.equal(store.nextFetchAt(FINGERPRINT, 7, 1, now), start + 3 * HOUR + DAY)
  assert.equal(store.nextFetchAt(FINGERPRINT, 7, 0, now), now, 'a limit of 0 is no limit')
  assert.equal(store.nextFetchAt(FINGERPRINT, 8, 1, now), now, 'each indexer has its own counters')
  assert.equal(store.nextFetchAt(OTHER_FINGERPRINT, 7, 1, now), now)
})

test('a failed write reports false, keeps the change and is written by a later flush', t => {
  const { directory, logged, open } = workspace(t)
  const blocker = join(directory, 'blocked')
  fs.writeFileSync(blocker, '')
  const path = join(blocker, 'usenet_search.json')
  const store = open(undefined, path)
  store.put(record(), { durable: true })
  assert.equal(store.flush(), false)
  assert.deepEqual(store.get(FINGERPRINT, SOURCE), record())
  assert.equal(logged.length > 0, true, 'the failure is logged')
  assert.equal(
    logged.some(line => /ZW5jcnlwdGVk|\[Group\]/.test(line)),
    false,
    'without a link or a title',
  )
  fs.rmSync(blocker)
  assert.equal(store.flush(), true)
  assert.deepEqual(open(undefined, path).get(FINGERPRINT, SOURCE), record())
})
