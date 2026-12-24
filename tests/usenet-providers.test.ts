import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ANIMETOSHO_LOOKUP_MAX_BYTES,
  fetchAnimeToshoNzb,
  lookupAnimeTosho,
  testAnimeTosho,
} from '../server/animetosho.js'
import { fetchAmeNZBNzb, lookupAmeNZB, testAmeNZB } from '../server/amenzb.js'
import { readNzbDocument } from '../server/newznab-xml.js'
import { LOOKUP_MAX_BYTES } from '../server/indexer-http.js'
import { NZB_MAX_BYTES, readNzb } from '../server/usenet-provider-types.js'
import type { ProviderSettings, UsenetMatch } from '../server/usenet-provider-types.js'

const HASH = 'd4f5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d'
const ANIMETOSHO: ProviderSettings = { baseUrl: 'https://feed.animetosho.net' }
const API_KEY = 'unit-test-key-4f9c'
const AMENZB: ProviderSettings = { baseUrl: 'https://amenzb.example', apiKey: API_KEY }
const ANIMETOSHO_MATCH: UsenetMatch = {
  provider: 'animetosho',
  entry_id: '42',
  source_hash: HASH,
  files_complete: false,
}
const AMENZB_MATCH: UsenetMatch = {
  provider: 'amenzb',
  entry_id: 'abc123def',
  source_hash: HASH,
  files_complete: false,
}

const NZB_DOCTYPE = '<!DOCTYPE nzb PUBLIC "-//newzBin//DTD NZB 1.1//EN" "http://www.newzbin.com/DTD/nzb/nzb-1.1.dtd">'
const NZB_XML =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  NZB_DOCTYPE +
  '\n<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">\n' +
  '  <file subject="Show S01E01 [1080p]" poster="a@example.com" date="1767225600">\n' +
  '    <groups><group>alt.binaries</group></groups>\n' +
  '    <segments><segment bytes="500" number="1">aaa111@example.com</segment>\n' +
  '      <segment bytes="500" number="2">bbb222@example.com</segment></segments>\n' +
  '  </file>\n</nzb>\n'
const NZB_BYTES = new TextEncoder().encode(NZB_XML)

interface Call {
  url: string
  headers: Record<string, string>
  body: unknown
}

function recorder(respond: (call: Call, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: Call = {
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body,
    }
    calls.push(call)
    return await respond(call, init)
  }
  return { calls, fetchImpl }
}

function streamBytes(total: number, chunkSize = 256 * 1024): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(chunkSize)
  let remaining = total
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (remaining <= 0) {
        controller.close()
        return
      }
      const size = Math.min(chunkSize, remaining)
      remaining -= size
      controller.enqueue(chunk.slice(0, size))
    },
  })
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const gzip = new CompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array<ArrayBuffer>, Uint8Array>
  const inflating = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
  return new Uint8Array(await new Response(inflating.pipeThrough(gzip)).arrayBuffer())
}

function bytesResponse(bytes: Uint8Array, init?: ResponseInit): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    init,
  )
}

function newznab(items: string, extra = ''): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:newznab="http://newznab.in/xmlns/newznab/"><channel>\n<title>AmeNZB</title>\n${extra}${items}</channel>\n</rss>\n`
}

function itemXml(title: string, guid: string, hash?: string): string {
  const attributes = [`<newznab:attr name="guid" value="${guid}"/>`, `<newznab:attr name="size" value="987654"/>`]
  if (hash) attributes.push(`<newznab:attr name="info_hash" value="${hash}"/>`)
  const href = `https://amenzb.example/getnzb/${guid}.nzb/${API_KEY}`
  return (
    `<item><title>${title}</title><link>${href}</link>` +
    `<enclosure url="${href}" length="987654" type="application/x-nzb"/>${attributes.join('')}</item>`
  )
}

const xmlResponse = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'application/xml' } })

test('AnimeTosho matches a hash with case-insensitive agreement and a full file manifest', async () => {
  const entry = {
    id: 1234,
    info_hash: HASH.toUpperCase(),
    nzb_url: 'https://feed.animetosho.net/nzb/1234',
    title: 'Show S01E01',
    torrent_name: 'Show [S01] 01 [1080p]',
    is_batch: false,
    num_files: 2,
    total_size: 123456789,
    status: 'complete',
    deleted: false,
    files: [
      { filename: 'Show 01.mkv', name: 'Show 01.mkv', size: 100, processed: true },
      { name: 'Show 01.nfo', size: 20, processed: false },
    ],
  }
  const { calls, fetchImpl } = recorder(() => Response.json(entry))
  const lookup = await lookupAnimeTosho(ANIMETOSHO, HASH.toUpperCase(), fetchImpl)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `https://feed.animetosho.net/json?show=torrent&hash=${HASH}`)
  assert.equal(calls[0].headers.accept, 'application/json')
  assert.ok(lookup.kind === 'match')
  assert.deepEqual(lookup.match, {
    provider: 'animetosho',
    entry_id: '1234',
    source_hash: HASH,
    title: 'Show S01E01',
    nzb_name: 'Show [S01] 01 [1080p]',
    total_bytes: 123456789,
    file_count: 2,
    files: [
      { name: 'Show 01.mkv', size: 100 },
      { name: 'Show 01.nfo', size: 20 },
    ],
    files_complete: true,
  })
})

test('AnimeTosho cannot redirect a lookup onto a different source hash', async () => {
  const intruder = 'a'.repeat(40)
  const { fetchImpl } = recorder(() =>
    Response.json({
      id: 7,
      info_hash: intruder.toUpperCase(),
      nzb_url: 'https://feed.animetosho.net/nzb/7',
      status: 'complete',
    }),
  )
  const lookup = await lookupAnimeTosho(ANIMETOSHO, HASH, fetchImpl)
  assert.deepEqual(lookup, {
    kind: 'failed',
    code: 'invalid_response',
    message: 'AnimeTosho reported a different source hash',
  })
  assert.ok(!JSON.stringify(lookup).includes(intruder), 'the mismatched hash must not be echoed')
})

test('AnimeTosho malformed, array and HTML bodies fail as invalid responses', async () => {
  const truncated = await lookupAnimeTosho(
    ANIMETOSHO,
    HASH,
    recorder(() => new Response('{"id":', { headers: { 'content-type': 'application/json' } })).fetchImpl,
  )
  assert.ok(truncated.kind === 'failed' && truncated.code === 'invalid_response')
  const array = await lookupAnimeTosho(ANIMETOSHO, HASH, recorder(() => Response.json([{ id: 1 }])).fetchImpl)
  assert.ok(array.kind === 'failed' && array.code === 'invalid_response')
  const html = await lookupAnimeTosho(
    ANIMETOSHO,
    HASH,
    recorder(
      () =>
        new Response('<!DOCTYPE html><html><body>Server Error</body></html>', {
          headers: { 'content-type': 'text/html' },
        }),
    ).fetchImpl,
  )
  assert.ok(html.kind === 'failed' && html.code === 'invalid_response')
  if (html.kind === 'failed') assert.ok(!html.message.includes('<'), 'provider markup stays out of messages')
})

test('AnimeTosho 404, rate limit, 5xx and transport failures stay distinct', async () => {
  const missing = new Response('missing', { status: 404 })
  assert.deepEqual(await lookupAnimeTosho(ANIMETOSHO, HASH, recorder(() => missing).fetchImpl), { kind: 'no_match' })
  assert.equal(missing.bodyUsed, true)

  const rateLimited = await lookupAnimeTosho(
    ANIMETOSHO,
    HASH,
    recorder(() => new Response('slow down', { status: 429 })).fetchImpl,
  )
  assert.ok(rateLimited.kind === 'failed' && rateLimited.code === 'rate_limited')

  const server = await lookupAnimeTosho(
    ANIMETOSHO,
    HASH,
    recorder(() => new Response('unavailable', { status: 503 })).fetchImpl,
  )
  assert.ok(server.kind === 'failed' && server.code === 'server')

  const clientError = await lookupAnimeTosho(
    ANIMETOSHO,
    HASH,
    recorder(() => new Response('bad request', { status: 400 })).fetchImpl,
  )
  assert.ok(clientError.kind === 'failed' && clientError.code === 'invalid_response')

  const network = await lookupAnimeTosho(
    ANIMETOSHO,
    HASH,
    recorder(async () => {
      throw new TypeError('fetch failed')
    }).fetchImpl,
  )
  assert.ok(network.kind === 'failed' && network.code === 'network')
})

test('An AnimeTosho entry without an NZB URL is still processing', async () => {
  const entry = {
    id: 55,
    info_hash: HASH,
    nzb_url: null,
    title: 'Show S01E02',
    status: 'processing',
    deleted: false,
    num_files: 1,
    total_size: 10,
  }
  const lookup = await lookupAnimeTosho(ANIMETOSHO, HASH, recorder(() => Response.json(entry)).fetchImpl)
  assert.deepEqual(lookup, {
    kind: 'processing',
    provider: 'animetosho',
    entry_id: '55',
    source_hash: HASH,
    title: 'Show S01E02',
  })
})

test('An AnimeTosho NZB is usable before unrelated processing completes', async () => {
  const entry = {
    id: 9,
    info_hash: HASH,
    nzb_url: 'https://feed.animetosho.net/nzb/9',
    status: 'processing',
    deleted: false,
    torrent_name: 'Show 01',
    total_size: 5000,
    num_files: 3,
    files: [{ name: 'Show 01.mkv', size: 1 }],
  }
  const lookup = await lookupAnimeTosho(ANIMETOSHO, HASH, recorder(() => Response.json(entry)).fetchImpl)
  assert.ok(lookup.kind === 'match')
  assert.equal(lookup.match.entry_id, '9')
  assert.equal(lookup.match.nzb_name, 'Show 01')
  assert.equal(lookup.match.total_bytes, 5000)
  assert.equal(lookup.match.files_complete, false)
  assert.equal(lookup.match.files, undefined, 'an incomplete manifest is never reported as complete')
})

test('AnimeTosho never labels a filtered or truncated file manifest complete', async () => {
  const valid = { name: 'Show 01.mkv', size: 100 }
  const malformed = [
    null,
    {},
    { name: ' ', size: 1 },
    { name: 'bad.mkv', size: -1 },
    { name: 'bad.mkv', size: null },
    { name: 'bad.mkv', size: 1.5 },
  ]
  for (const invalid of malformed) {
    const lookup = await lookupAnimeTosho(
      ANIMETOSHO,
      HASH,
      recorder(() =>
        Response.json({
          id: 9,
          info_hash: HASH,
          nzb_url: '/nzb/9',
          num_files: 2,
          files: [valid, invalid],
        }),
      ).fetchImpl,
    )
    assert.ok(lookup.kind === 'match')
    assert.equal(lookup.match.files_complete, false)
    assert.equal(lookup.match.files, undefined)
    assert.equal(lookup.match.file_count, 2)
  }
  const truncated = await lookupAnimeTosho(
    ANIMETOSHO,
    HASH,
    recorder(() =>
      Response.json({
        id: 9,
        info_hash: HASH,
        nzb_url: '/nzb/9',
        num_files: 3,
        files: [valid],
      }),
    ).fetchImpl,
  )
  assert.ok(truncated.kind === 'match')
  assert.equal(truncated.match.files_complete, false)
  assert.equal(truncated.match.files, undefined)
  assert.equal(truncated.match.file_count, 3)
})

test('AnimeTosho deleted and skipped entries are not downloadable', async () => {
  const deleted = await lookupAnimeTosho(
    ANIMETOSHO,
    HASH,
    recorder(() =>
      Response.json({ id: 12, info_hash: HASH, deleted: true, nzb_url: 'https://feed.animetosho.net/nzb/12' }),
    ).fetchImpl,
  )
  assert.deepEqual(deleted, { kind: 'deleted', provider: 'animetosho', entry_id: '12' })

  const skipped = await lookupAnimeTosho(
    ANIMETOSHO,
    HASH,
    recorder(() =>
      Response.json({
        id: 13,
        info_hash: HASH,
        status: 'skipped',
        nzb_url: 'https://feed.animetosho.net/nzb/13',
        deleted: false,
      }),
    ).fetchImpl,
  )
  assert.deepEqual(skipped, { kind: 'no_match' })
})

test('AnimeTosho rejects a non-numeric entry id that no NZB URL could be derived for', async () => {
  const lookup = await lookupAnimeTosho(
    ANIMETOSHO,
    HASH,
    recorder(() =>
      Response.json({
        id: 'abc/../def',
        info_hash: HASH,
        nzb_url: 'https://feed.animetosho.net/nzb/abc',
        status: 'complete',
      }),
    ).fetchImpl,
  )
  assert.ok(lookup.kind === 'failed' && lookup.code === 'invalid_response')
})

test('The AnimeTosho capability probe requires an XML document, not an HTML page', async () => {
  const caps =
    '<?xml version="1.0" encoding="UTF-8"?><caps version="1.0"><server site="feed.animetosho.net" version="1.0"><limits maxmem="512 MB"/></server></caps>'
  const ok = recorder(() => xmlResponse(caps))
  await testAnimeTosho(ANIMETOSHO, ok.fetchImpl)
  assert.equal(ok.calls[0].url, 'https://feed.animetosho.net/api?t=caps')

  const doctype = recorder(
    () =>
      new Response('<!DOCTYPE html><html><body>Feed temporarily down</body></html>', {
        headers: { 'content-type': 'text/html' },
      }),
  )
  await assert.rejects(testAnimeTosho(ANIMETOSHO, doctype.fetchImpl), /DTD or entity/)

  const bare = recorder(
    () => new Response('<html><body>Feed temporarily down</body></html>', { headers: { 'content-type': 'text/html' } }),
  )
  await assert.rejects(testAnimeTosho(ANIMETOSHO, bare.fetchImpl), /unexpected document root/)

  await assert.rejects(
    testAnimeTosho(ANIMETOSHO, recorder(() => new Response('nope', { status: 503 })).fetchImpl),
    /HTTP 503/,
  )
})

test('AnimeTosho NZB retrieval derives its URL on the configured origin', async () => {
  const { calls, fetchImpl } = recorder(() =>
    bytesResponse(NZB_BYTES, { headers: { 'content-type': 'application/x-nzb' } }),
  )
  const bytes = await fetchAnimeToshoNzb(ANIMETOSHO, ANIMETOSHO_MATCH, fetchImpl)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://feed.animetosho.net/nzb/42')
  assert.deepEqual(bytes, NZB_BYTES)
})

test('AnimeTosho NZB retrieval refuses entry ids that are not plain ids', async () => {
  for (const entry_id of ['42/../evil', 'https://storage.example/nzb/1', '', '4n;rm']) {
    const { calls, fetchImpl } = recorder(() => bytesResponse(NZB_BYTES))
    await assert.rejects(fetchAnimeToshoNzb(ANIMETOSHO, { ...ANIMETOSHO_MATCH, entry_id }, fetchImpl), /not usable/)
    assert.equal(calls.length, 0, 'no request may leave for an unusable reference')
  }
})

test('AnimeTosho NZB retrieval goes through the NZB step, which rejects a Newznab error document', async () => {
  await assert.rejects(
    fetchAnimeToshoNzb(
      ANIMETOSHO,
      ANIMETOSHO_MATCH,
      recorder(() => new Response('<error code="300" description="not found"/>')).fetchImpl,
    ),
    /AnimeTosho refused the resource \(code 300\)/,
  )
  await assert.rejects(
    fetchAnimeToshoNzb(ANIMETOSHO, ANIMETOSHO_MATCH, recorder(() => new Response('', { status: 404 })).fetchImpl),
    /HTTP 404/,
  )
})

test('AmeNZB matches a single hash-search result', async () => {
  const body = newznab(itemXml('Show S01E01 1080p', 'abc123def', HASH.toUpperCase()))
  const { calls, fetchImpl } = recorder(() => xmlResponse(body))
  const lookup = await lookupAmeNZB(AMENZB, HASH.toUpperCase(), fetchImpl)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `https://amenzb.example/api?t=search&apikey=${API_KEY}&info_hash=${HASH}`)
  assert.match(calls[0].headers.accept, /application\/xml/)
  assert.ok(lookup.kind === 'match')
  assert.deepEqual(lookup.match, {
    provider: 'amenzb',
    entry_id: 'abc123def',
    source_hash: HASH,
    title: 'Show S01E01 1080p',
    nzb_name: 'Show S01E01 1080p.nzb',
    total_bytes: 987654,
    files_complete: false,
  })
  assert.equal(lookup.match.files, undefined)
})

function enclosureItem(path: string): string {
  return `<item><title>Show S01E01 1080p</title><enclosure url="https://amenzb.example/${path}" length="987654" type="application/x-nzb"/><newznab:attr name="info_hash" value="${HASH}"/></item>`
}

test('AmeNZB retrieves the entry named by a getnzb or t=get enclosure without a guid or link', async () => {
  for (const path of [`getnzb/abc123def.nzb/${API_KEY}`, `api?t=get&amp;id=abc123def&amp;apikey=${API_KEY}`]) {
    const search = recorder(() => xmlResponse(newznab(enclosureItem(path))))
    const lookup = await lookupAmeNZB(AMENZB, HASH, search.fetchImpl)
    assert.ok(lookup.kind === 'match')
    assert.equal(lookup.match.entry_id, 'abc123def')
    assert.equal(lookup.match.total_bytes, 987654)
    const download = recorder(() => bytesResponse(NZB_BYTES))
    assert.deepEqual(await fetchAmeNZBNzb(AMENZB, lookup.match, download.fetchImpl), NZB_BYTES)
    assert.equal(download.calls[0].url, `https://amenzb.example/api?t=get&apikey=${API_KEY}&id=abc123def`)
  }
})

test('AmeNZB rejects ambiguous or unsupported enclosures and never returns its key as an entry id', async () => {
  for (const item of [
    enclosureItem(`getnzb/abc123def/${API_KEY}`),
    enclosureItem('other/abc123def.nzb'),
    enclosureItem('api?t=get'),
    enclosureItem('api?t=search&amp;id=abc123def'),
    enclosureItem('api?t=get&amp;id=abc123def&amp;id=other'),
    enclosureItem('api?t=get&amp;id=abc%2Fdef'),
    enclosureItem(`api?t=get&amp;id=${API_KEY}`),
    enclosureItem(`getnzb/${API_KEY}.nzb`),
    itemXml('Show', `prefix-${API_KEY}`),
  ]) {
    const lookup = await lookupAmeNZB(AMENZB, HASH, recorder(() => xmlResponse(newznab(item))).fetchImpl)
    assert.ok(!JSON.stringify(lookup).includes(API_KEY))
    assert.ok(lookup.kind === 'failed' && lookup.code === 'invalid_response')
  }
})

test('An empty AmeNZB result set is a genuine no match', async () => {
  const lookup = await lookupAmeNZB(AMENZB, HASH, recorder(() => xmlResponse(newznab(''))).fetchImpl)
  assert.deepEqual(lookup, { kind: 'no_match' })
})

test("AmeNZB reports the search step's failures as failed lookups, never as no match", async () => {
  const leaking = newznab(
    '',
    `<error code="100" description="Invalid API key or IP mismatch for https://amenzb.example/api?t=search&amp;apikey=${API_KEY}&amp;info_hash=${HASH}"/>`,
  )
  const unauthorized = await lookupAmeNZB(AMENZB, HASH, recorder(() => xmlResponse(leaking)).fetchImpl)
  assert.ok(unauthorized.kind === 'failed' && unauthorized.code === 'unauthorized')
  assert.match(unauthorized.message, /Invalid API key or IP mismatch/)
  assert.ok(!unauthorized.message.includes(API_KEY), 'the provider must not get the key into a message')

  const limited = await lookupAmeNZB(
    AMENZB,
    HASH,
    recorder(() => new Response('', { status: 429, headers: { 'retry-after': '90' } })).fetchImpl,
  )
  assert.deepEqual(limited, {
    kind: 'failed',
    code: 'rate_limited',
    message: 'AmeNZB rate limited the request',
    retry_after_ms: 90_000,
  })

  const html = await lookupAmeNZB(
    AMENZB,
    HASH,
    recorder(() => new Response('<html><body>Blocked</body></html>')).fetchImpl,
  )
  assert.ok(html.kind === 'failed' && html.code === 'invalid_response')
})

test('AmeNZB resolves multiple results only through a unique hash agreement', async () => {
  const ambiguous = newznab(itemXml('Show S01E01 1080p', 'abc123def') + itemXml('Show S01E01 720p', 'xyz789'))
  const unclear = await lookupAmeNZB(AMENZB, HASH, recorder(() => xmlResponse(ambiguous)).fetchImpl)
  assert.ok(unclear.kind === 'failed' && unclear.code === 'invalid_response')
  if (unclear.kind === 'failed') assert.match(unclear.message, /ambiguous provider response/)

  const resolved = newznab(
    itemXml('Show S01E01 720p', 'xyz789') + itemXml('Show S01E01 1080p', 'abc123def', HASH.toUpperCase()),
  )
  const winner = await lookupAmeNZB(AMENZB, HASH, recorder(() => xmlResponse(resolved)).fetchImpl)
  assert.ok(winner.kind === 'match' && winner.match.entry_id === 'abc123def')

  const conflicting = await lookupAmeNZB(
    AMENZB,
    HASH,
    recorder(() => xmlResponse(newznab(itemXml('Show S01E01', 'abc123def', 'b'.repeat(40))))).fetchImpl,
  )
  assert.ok(conflicting.kind === 'failed' && conflicting.code === 'invalid_response')
  if (conflicting.kind === 'failed') assert.match(conflicting.message, /did not match the requested hash/)
})

test('AmeNZB derives an entry id from the getnzb URL when no guid attribute exists', async () => {
  const withExtension = itemXml('Show S01E01', 'abc123def').replace('<newznab:attr name="guid" value="abc123def"/>', '')
  const fromUrl = await lookupAmeNZB(AMENZB, HASH, recorder(() => xmlResponse(newznab(withExtension))).fetchImpl)
  assert.ok(fromUrl.kind === 'match' && fromUrl.match.entry_id === 'abc123def')

  const unusable = newznab(
    '<item><title>Show S01E01</title><link>https://amenzb.example/</link><enclosure url="https://amenzb.example/" length="1" type="application/x-nzb"/></item>',
  )
  const rejected = await lookupAmeNZB(AMENZB, HASH, recorder(() => xmlResponse(unusable)).fetchImpl)
  assert.ok(rejected.kind === 'failed' && rejected.code === 'invalid_response')
})

test('AmeNZB requires a configured key and reports it as invalid configuration', async () => {
  const { calls, fetchImpl } = recorder(() => xmlResponse(newznab('')))
  const lookup = await lookupAmeNZB({ baseUrl: 'https://amenzb.example' }, HASH, fetchImpl)
  assert.deepEqual(lookup, { kind: 'failed', code: 'invalid_config', message: 'AmeNZB API key is not configured' })
  assert.equal(calls.length, 0)
})

test('The AmeNZB probe validates the key and IP through a hash search, not capabilities', async () => {
  const { calls, fetchImpl } = recorder(() => xmlResponse(newznab('')))
  await testAmeNZB(AMENZB, fetchImpl)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `https://amenzb.example/api?t=search&apikey=${API_KEY}&info_hash=${'0'.repeat(40)}`)

  const rejected = recorder(() => xmlResponse(newznab('', `<error code="100" description="bad key ${API_KEY}"/>`)))
  await assert.rejects(testAmeNZB(AMENZB, rejected.fetchImpl), (error: Error) => {
    assert.match(error.message, /Invalid API key or IP mismatch/)
    assert.ok(!error.message.includes(API_KEY))
    return true
  })
})

test('AmeNZB NZB retrieval uses t=get on the configured origin and rejects error documents', async () => {
  const { calls, fetchImpl } = recorder(() =>
    bytesResponse(NZB_BYTES, { headers: { 'content-type': 'application/x-nzb' } }),
  )
  assert.deepEqual(await fetchAmeNZBNzb(AMENZB, AMENZB_MATCH, fetchImpl), NZB_BYTES)
  assert.equal(calls[0].url, `https://amenzb.example/api?t=get&apikey=${API_KEY}&id=abc123def`)

  const errorPage = recorder(
    () => new Response(newznab('', `<error code="100" description="Invalid API key ${API_KEY}"/>`)),
  )
  await assert.rejects(fetchAmeNZBNzb(AMENZB, AMENZB_MATCH, errorPage.fetchImpl), (error: Error) => {
    assert.match(error.message, /Invalid API key or IP mismatch/)
    assert.ok(!error.message.includes(API_KEY))
    return true
  })

  await assert.rejects(
    fetchAmeNZBNzb(
      AMENZB,
      AMENZB_MATCH,
      recorder(() => new Response('<!DOCTYPE html><html><body>nope</body></html>')).fetchImpl,
    ),
    /DTD or entity|not valid XML|empty/,
  )
  await assert.rejects(
    fetchAmeNZBNzb(
      AMENZB,
      { ...AMENZB_MATCH, entry_id: 'abc/../' },
      recorder(() => bytesResponse(NZB_BYTES)).fetchImpl,
    ),
    /not usable/,
  )
  await assert.rejects(
    fetchAmeNZBNzb(
      { baseUrl: 'https://amenzb.example' },
      AMENZB_MATCH,
      recorder(() => bytesResponse(NZB_BYTES)).fetchImpl,
    ),
    /API key is not configured/,
  )
})

test('Lookup byte caps are enforced while streaming', async () => {
  const lookup = await lookupAnimeTosho(
    ANIMETOSHO,
    HASH,
    recorder(() => new Response(streamBytes(ANIMETOSHO_LOOKUP_MAX_BYTES + 1))).fetchImpl,
  )
  assert.ok(lookup.kind === 'failed' && lookup.code === 'invalid_response')
  if (lookup.kind === 'failed') assert.match(lookup.message, /byte limit/)

  const info = 'x'.repeat(45_000)
  const files = Array.from({ length: 13 }, (_, index) => ({ name: `Show ${index + 1}.mkv`, size: 100, info }))
  const large = JSON.stringify({
    id: 123,
    info_hash: HASH,
    nzb_url: '/nzb/123',
    title: 'Large batch',
    num_files: files.length,
    files,
    total_size: 1300,
  })
  assert.ok(large.length > LOOKUP_MAX_BYTES)
  const batch = await lookupAnimeTosho(ANIMETOSHO, HASH, recorder(() => new Response(large)).fetchImpl)
  assert.ok(batch.kind === 'match' && batch.match.files_complete && batch.match.files?.length === 13)
})

test('A caller abort cancels lookups and NZB fetches without inventing a result', async () => {
  const controller = new AbortController()
  controller.abort(new DOMException('cancelled by shutdown', 'AbortError'))
  const settings: ProviderSettings = { baseUrl: 'https://feed.animetosho.net', signal: controller.signal }
  const cancelling = recorder(async (_call, init) => {
    const signal = init?.signal
    if (signal?.aborted) throw signal.reason
    throw new TypeError('fetch failed')
  })

  const lookup = await lookupAnimeTosho(settings, HASH, cancelling.fetchImpl)
  assert.deepEqual(lookup, { kind: 'failed', code: 'network', message: 'lookup cancelled' })
  await assert.rejects(fetchAnimeToshoNzb(settings, ANIMETOSHO_MATCH, cancelling.fetchImpl), /NZB fetch cancelled/)
})

test('A read timeout is reported as a timeout, never as an absent source', async () => {
  const timingOut = recorder(async () => {
    const error = new Error('The operation was aborted due to timeout')
    error.name = 'TimeoutError'
    throw error
  })
  const lookup = await lookupAnimeTosho(ANIMETOSHO, HASH, timingOut.fetchImpl)
  assert.deepEqual(lookup, { kind: 'failed', code: 'timeout', message: 'lookup timed out' })
  await assert.rejects(fetchAnimeToshoNzb(ANIMETOSHO, ANIMETOSHO_MATCH, timingOut.fetchImpl), /NZB fetch timed out/)
  assert.ok((await lookupAmeNZB(AMENZB, HASH, timingOut.fetchImpl)).kind === 'failed')
})

test('Credential-bearing requests never leave the configured provider origin', async () => {
  const endpoints = [
    ['https://amenzb.example', '/api'],
    ['https://amenzb.example/', '/api'],
    ['https://amenzb.example/index.php', '/index.php/api'],
    ['https://amenzb.example/tracker', '/tracker/api'],
  ] as const
  for (const [baseUrl, pathname] of endpoints) {
    const { calls, fetchImpl } = recorder(() => xmlResponse(newznab('')))
    await lookupAmeNZB({ baseUrl, apiKey: API_KEY }, HASH, fetchImpl)
    assert.equal(calls.length, 1)
    const requested = new URL(calls[0].url)
    assert.equal(requested.origin, 'https://amenzb.example')
    assert.equal(requested.pathname, pathname)
  }

  for (const baseUrl of ['', 'file:///etc/passwd', 'not a url']) {
    const { calls, fetchImpl } = recorder(() => xmlResponse(newznab('')))
    const lookup = await lookupAmeNZB({ baseUrl, apiKey: API_KEY }, HASH, fetchImpl)
    assert.ok(lookup.kind === 'failed' && lookup.code === 'invalid_config')
    assert.equal(calls.length, 0)
  }
})

const NZB_SOURCE = { indexer: 'AnimeTosho' }

async function nzbFailure(response: Response) {
  const read = await readNzb(response, NZB_SOURCE)
  assert.ok(read.kind === 'failed', `expected a failure, got ${read.kind}`)
  return read.failure
}

test('The NZB step returns a valid NZB as it was sent with its files, and inflates a file-compressed one exactly once', async () => {
  const read = { kind: 'nzb', bytes: NZB_BYTES, files: [{ name: '', size: null, bytes: 1000 }] }
  assert.deepEqual(await readNzb(bytesResponse(NZB_BYTES), NZB_SOURCE), read)
  const compressed = await gzipBytes(NZB_BYTES)
  assert.deepEqual([compressed[0], compressed[1]], [0x1f, 0x8b])
  assert.deepEqual(await readNzb(bytesResponse(compressed), NZB_SOURCE), read)
  const twice = await nzbFailure(bytesResponse(await gzipBytes(compressed)))
  assert.equal(twice.code, 'invalid_response')
})

test('The NZB step enforces the byte cap as declared, while streaming and once decompressed', async () => {
  const tooLarge = {
    code: 'invalid_response',
    message: 'AnimeTosho sent an NZB over the size limit',
    scope: 'indexer',
  }
  let pulled = false
  const declared = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled = true
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { 'content-length': String(NZB_MAX_BYTES + 1) } },
  )
  assert.deepEqual(await nzbFailure(declared), tooLarge)
  assert.equal(pulled, false, 'a declared length over the cap is refused before the body is read')
  assert.deepEqual(await nzbFailure(new Response(streamBytes(NZB_MAX_BYTES + 1))), tooLarge)
  const bomb = await gzipBytes(new Uint8Array(NZB_MAX_BYTES + 1))
  assert.ok(bomb.length < NZB_MAX_BYTES)
  assert.deepEqual(await nzbFailure(bytesResponse(bomb)), tooLarge)
})

test('The NZB step reads a Newznab error document by its code, also a compressed one', async () => {
  const document = newznab('', `<error code="100" description="Invalid API key ${API_KEY}"/>`)
  const refused = await nzbFailure(new Response(document))
  assert.equal(refused.code, 'unauthorized')
  assert.ok(!refused.message.includes(API_KEY), 'the description is never quoted')
  const limited = await nzbFailure(new Response('<error code="500" description="Request limit reached"/>'))
  assert.equal(limited.code, 'rate_limited')
  const compressed = await gzipBytes(new TextEncoder().encode(document))
  assert.equal((await nzbFailure(bytesResponse(compressed))).code, 'unauthorized')
})

test('The NZB step classifies error documents as it did before it read NZBs once', async () => {
  const inNzb = await nzbFailure(new Response('<nzb><error code="500" description="Request limit reached"/></nzb>'))
  assert.equal(inNzb.code, 'rate_limited')
  for (const body of [
    '<error code="100" description="Invalid key"></errors>',
    '<error code="100" description="Invalid key">',
    '<?xml version="1.0"?><!DOCTYPE error><error code="100"/>',
  ])
    assert.equal((await nzbFailure(new Response(body))).code, 'invalid_response', body)
})

test('The NZB step reports anything else as not an NZB, with safe text', async () => {
  const cases: [body: BodyInit, message: RegExp][] = [
    ['<!DOCTYPE html><html><body>gone</body></html>', /DTD or entity/],
    ['<html><body>nzb</body></html>', /wrong root element/],
    [NZB_XML.replace(/<segment[\s>][\s\S]*?<\/segment>/g, ''), /no segments/],
    ['<nzb><file><segments><segment bytes="1" number="1">abc', /not valid XML/],
    ['', /empty/],
    [new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]), /could not be decompressed/],
  ]
  for (const [body, message] of cases) {
    const failure = await nzbFailure(new Response(body))
    assert.equal(failure.code, 'invalid_response')
    assert.match(failure.message, /^AnimeTosho did not send a valid NZB/)
    assert.match(failure.message, message)
    assert.ok(!/[<>]/.test(failure.message))
  }
})

test('A transport failure while the NZB is read is thrown for the caller to classify', async () => {
  const failing = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError('connection reset'))
      },
    }),
  )
  await assert.rejects(readNzb(failing, NZB_SOURCE), /connection reset/)
  const reset = recorder(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new TypeError('connection reset'))
          },
        }),
      ),
  )
  await assert.rejects(fetchAmeNZBNzb(AMENZB, AMENZB_MATCH, reset.fetchImpl), /provider NZB fetch failed/)
})

test('readNzbDocument reads nested standard NZBs and a public DTD without fetching it', () => {
  const encode = (xml: string) => new TextEncoder().encode(xml)
  const read = { kind: 'nzb', files: [{ name: '', size: null, bytes: 1000 }] }
  assert.deepEqual(readNzbDocument(NZB_BYTES), read)
  assert.deepEqual(readNzbDocument(encode(NZB_XML.replace(NZB_DOCTYPE, ''))), read)
  assert.deepEqual(readNzbDocument(encode(NZB_XML.replace(NZB_DOCTYPE, NZB_DOCTYPE.replaceAll('"', "'")))), read)
})

function fileOfSubject(subject: string) {
  const escaped = subject.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
  const xml = `<nzb><file subject="${escaped}"><segments><segment bytes="5" number="1">post@test</segment></segments></file></nzb>`
  const document = readNzbDocument(new TextEncoder().encode(xml))
  assert.equal(document.kind, 'nzb')
  return document.kind === 'nzb' ? document.files[0] : null
}

test('an NZB file takes its name and stated size from its subject, quoted or bare', () => {
  for (const [subject, name, size] of [
    ['"Show - 01.mkv" yEnc (1/3) 1234', 'Show - 01.mkv', 1234],
    ['[1/3] - "Show - 01.mkv" yEnc (1/3) 1234', 'Show - 01.mkv', 1234],
    ['Re: "a.mkv" and "b.mkv" (1/1)', 'b.mkv', null],
    ['Show - 01.mkv yEnc (1/3)', 'Show - 01.mkv', null],
    ['[2/3] - Show - 02.mkv (1/3) 77', 'Show - 02.mkv', 77],
    ['[2/3] Show 02.mkv yEnc (1/3)', 'Show 02.mkv', null],
    ['Show (2020) - 01.mkv yEnc (12/40) 9', 'Show (2020) - 01.mkv', 9],
    ['Show.mkv YENC(2/3)', 'Show.mkv', null],
    ['"unclosed yEnc (1/3)', '"unclosed', null],
    ['[1/3] - yEnc (1/3)', 'yEnc', null],
    ['Show.mkv yEnc (1/3) extra', '', null],
    ['no part counter', '', null],
  ] as const)
    assert.deepEqual(fileOfSubject(subject), { name, size, bytes: 5 }, subject)
})

test('a subject with a very long run of whitespace is read in one pass', () => {
  const run = ' '.repeat(1_000_000)
  const started = performance.now()
  assert.equal(fileOfSubject(`Show${run}01.mkv (1/3) 7`)?.name, `Show${run}01.mkv`)
  assert.equal(fileOfSubject(`"Show.mkv" (1/3)${run}extra`)?.name, '')
  assert.equal(fileOfSubject(`[1/3]${run}-${run}Show.mkv`)?.name, '')
  assert.equal(fileOfSubject(`[1/3]${run}-${run}Show.mkv yEnc${run}(1/3)`)?.name, 'Show.mkv')
  assert.ok(performance.now() - started < 10_000, 'Reading a subject takes time in proportion to its length')
})

test('plain and mixed segment lists count the same bytes and check every segment', () => {
  const segment = '<segment bytes="123" number="1">post@test</segment>'
  const read = (last: string) =>
    readNzbDocument(Buffer.from(`<nzb><file><segments>${segment.repeat(100)}\n${last}</segments></file></nzb>`))
  const expected = { kind: 'nzb', files: [{ name: '', size: null, bytes: 12423 }] }
  assert.deepEqual(read(segment), expected)
  assert.deepEqual(read('<segment number="3" bytes="123">post@test</segment>'), expected)
  assert.deepEqual(read('<segment bytes="123" number="3"><![CDATA[post@test]]></segment>'), expected)
  for (const invalid of ['bytes="-2"', 'bytes="9007199254740992"', 'bytes="NaN"'])
    assert.throws(() => read(segment.replace('bytes="123"', invalid)), /invalid segment/)
  assert.throws(() => read(segment.replace('number="1"', 'number="0"')), /invalid segment/)
  assert.throws(() => read(segment.replace('post@test', ' ')), /invalid segment/)
  assert.deepEqual(read('<error code="500"/>'), { kind: 'error', error: { code: 500 } })
})

test('segment lists are found in one pass, also among many that never close', () => {
  const file = '<file><segments><segment bytes="123" number="1">post@test</segment></segments></file>'
  const opened = '<segments>'.repeat(300_000)
  const posted = { name: '', size: null, bytes: 123 }
  const started = performance.now()
  assert.deepEqual(readNzbDocument(Buffer.from(`<nzb>${file}<head note="${opened}"/></nzb>`)), {
    kind: 'nzb',
    files: [posted],
  })
  assert.deepEqual(readNzbDocument(Buffer.from(`<nzb>${file}<head note="${opened}"/>${file}${file}</nzb>`)), {
    kind: 'nzb',
    files: [posted, posted, posted],
  })
  assert.ok(performance.now() - started < 10_000, 'Reading an NZB takes time in proportion to its length')
})

test('comments before the DOCTYPE are read one by one, also when something else follows them', () => {
  const withProlog = (prolog: string) => new TextEncoder().encode(NZB_XML.replace(NZB_DOCTYPE, prolog + NZB_DOCTYPE))
  assert.deepEqual(readNzbDocument(withProlog('<!-- one -->\n<!--two--><!---->\n')), {
    kind: 'nzb',
    files: [{ name: '', size: null, bytes: 1000 }],
  })
  const comments = '<!--a-->'.repeat(100_000)
  const started = performance.now()
  for (const prolog of [`${comments}x`, `${comments}<!--open`, `${comments}<?xml version="1.0"`, '<!-->'])
    assert.throws(() => readNzbDocument(withProlog(prolog)), /not valid XML/, prolog.slice(-20))
  assert.ok(performance.now() - started < 10_000, 'Checking a prolog takes time in proportion to its length')
})

test('readNzbDocument reads an error document by its code only where the error check ever looked', () => {
  const encode = (xml: string) => new TextEncoder().encode(xml)
  const limit = '<?xml version="1.0" encoding="UTF-8"?>\n<error code="500" description="Request limit reached"/>'
  assert.deepEqual(readNzbDocument(encode(limit)), { kind: 'error', error: { code: 500 } })
  assert.deepEqual(readNzbDocument(encode(newznab('', '<error code="100" description="Invalid API key"/>'))), {
    kind: 'error',
    error: { code: 100 },
  })
  assert.throws(
    () => readNzbDocument(encode(' <error code="500" description="Request limit reached"/>')),
    /wrong root element/,
  )
  assert.throws(() => readNzbDocument(encode(limit.replace('?>', `?>${NZB_DOCTYPE}`))), /wrong root element/)
  assert.throws(() => readNzbDocument(encode('<error description="no code"/>')), /wrong root element/)
})

test('readNzbDocument rejects entities, internal subsets and nonstandard DTDs', () => {
  for (const declaration of [
    '<!DOCTYPE nzb [<!ENTITY x "y">]>',
    NZB_DOCTYPE.replace('>', ' [<!ENTITY x SYSTEM "file:///secret">]>'),
    NZB_DOCTYPE.replace('>', ' []>'),
    '<!DOCTYPE nzb SYSTEM "https://attacker.example/nzb.dtd">',
    '<!ENTITY x SYSTEM "https://attacker.example/entity">',
    NZB_DOCTYPE + NZB_DOCTYPE,
  ]) {
    assert.throws(
      () => readNzbDocument(new TextEncoder().encode(NZB_XML.replace(NZB_DOCTYPE, declaration))),
      /DTD or entity/,
    )
  }
})

test('readNzbDocument rejects wrong roots, malformed XML and empty or flat manifests', () => {
  const encode = (xml: string) => new TextEncoder().encode(xml)
  assert.throws(() => readNzbDocument(encode('<html><body>nzb</body></html>')), /wrong root element/)
  assert.throws(() => readNzbDocument(encode('<nzb/><html/>')), /wrong root element|not valid XML/)
  assert.throws(() => readNzbDocument(encode('<nzb><file></nzb>')), /not valid XML/)
  assert.throws(() => readNzbDocument(encode('<nzb><file><segments><segment bytes="1" number="1">a')), /not valid XML/)
  assert.throws(
    () => readNzbDocument(encode('<nzb><file><segment bytes="1" number="1">a</segment></file></nzb>')),
    /no segments/,
  )
  assert.throws(() => readNzbDocument(encode('<nzb><file><segments/></file></nzb>')), /no segments/)
  assert.throws(
    () => readNzbDocument(encode(NZB_XML.replaceAll(/<segment[\s>][\s\S]*?<\/segment>/g, ''))),
    /no segments/,
  )
  assert.throws(() => readNzbDocument(encode(NZB_XML.replace('aaa111@example.com', ''))), /invalid segment/)
  assert.throws(() => readNzbDocument(encode(NZB_XML.replace('number="1"', 'number="0"'))), /invalid segment/)
  assert.throws(
    () => readNzbDocument(encode(NZB_XML.replace(NZB_DOCTYPE, '').replace('<groups>', NZB_DOCTYPE + '<groups>'))),
    /not valid XML/,
  )
  assert.throws(() => readNzbDocument(new Uint8Array(0)), /empty/)
  assert.throws(() => readNzbDocument(encode('PK\u0003\u0004binary')), /not valid XML/)
})

test('a refusal by AnimeTosho, which needs no key, does not send anyone to check an API key', async () => {
  const refusal = recorder(() => new Response('blocked', { status: 403 })).fetchImpl
  const lookup = await lookupAnimeTosho(ANIMETOSHO, HASH, refusal)
  assert.ok(lookup.kind === 'failed' && lookup.code === 'unauthorized')
  assert.match(lookup.message, /AnimeTosho returned HTTP 403/)
  assert.doesNotMatch(lookup.message, /API key/)
  const withoutAdvice = { message: 'AnimeTosho returned HTTP 403' }
  await assert.rejects(testAnimeTosho(ANIMETOSHO, refusal), withoutAdvice)
  await assert.rejects(fetchAnimeToshoNzb(ANIMETOSHO, ANIMETOSHO_MATCH, refusal), withoutAdvice)
  await assert.rejects(
    fetchAmeNZBNzb(AMENZB, AMENZB_MATCH, refusal),
    /check the API key and pinned API IP/,
    'AmeNZB has a key to check',
  )
})
