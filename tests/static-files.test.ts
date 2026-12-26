import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { staticFiles, type StaticFiles } from '../server/static-files.js'

const SCRIPT = "console.log('SeaDex Companion');\n".repeat(200)
const PAGE = `<!doctype html><title>SeaDex Companion</title>${'<p>Library</p>\n'.repeat(120)}`
const ICON = `<svg xmlns="http://www.w3.org/2000/svg">${'<path d="M0 0h1v1z"/>'.repeat(80)}</svg>`
const PICTURE = Buffer.alloc(3000, 'png-bytes ')
const FONT = Buffer.alloc(3000, 'font-table-data ')
const BUILT_AT = new Date('2026-11-01T12:00:00Z')

let dir = ''
let root = ''
let files: StaticFiles
let server: Server
let origin = ''

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'seadex-static-'))
  root = join(dir, 'static')
  mkdirSync(join(root, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'secret.txt'), 'outside the static directory')
  writeBuilt(join(root, 'index.html'), PAGE)
  writeBuilt(join(root, 'icon.svg'), ICON)
  writeBuilt(join(root, 'picture.png'), PICTURE)
  writeBuilt(join(root, 'text.woff2'), FONT)
  writeBuilt(join(root, 'tiny.html'), '<!doctype html>')
  writeFileSync(join(root, 'assets', 'app-0a1b2c3d.js'), SCRIPT)
  files = staticFiles(root)
  server = createServer((request, response) => {
    void files.serve(request.url || '/', response, request.method === 'HEAD').then(served => {
      if (!served) response.writeHead(404).end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  origin = `http://127.0.0.1:${address.port}`
})

function writeBuilt(file: string, content: string | Buffer): void {
  writeFileSync(file, content)
  utimesSync(file, BUILT_AT, BUILT_AT)
}

function rawStatus(path: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(origin, { path }, response => {
      response.resume()
      response.once('end', () => resolve(response.statusCode))
    })
    request.once('error', reject)
    request.end()
  })
}

after(async () => {
  server?.close()
  if (server) await once(server, 'close')
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test('a content-hashed asset is served from memory after its first read, cached as immutable', async () => {
  const first = await fetch(`${origin}/assets/app-0a1b2c3d.js`, { headers: { 'Accept-Encoding': 'identity' } })
  assert.equal(await first.text(), SCRIPT)
  rmSync(join(root, 'assets', 'app-0a1b2c3d.js'))
  for (const [encoding, sentAs] of [
    ['identity', null],
    ['br', 'br'],
  ] as const) {
    const again = await fetch(`${origin}/assets/app-0a1b2c3d.js`, { headers: { 'Accept-Encoding': encoding } })
    assert.equal(again.status, 200)
    assert.equal(again.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    assert.equal(again.headers.get('etag'), first.headers.get('etag'))
    assert.equal(again.headers.get('content-encoding'), sentAs)
    assert.equal(await again.text(), SCRIPT)
  }
})

test('a small file that is not compressed is served from memory until its size or modification time changes', async () => {
  const file = join(root, 'picture.png')
  const first = await fetch(`${origin}/picture.png`)
  assert.equal(first.headers.get('content-type'), 'image/png')
  assert.equal(first.headers.get('cache-control'), 'no-cache')
  assert.equal(first.headers.get('vary'), null)
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), PICTURE)

  writeBuilt(file, Buffer.alloc(PICTURE.length, 'other-png '))
  const remembered = await fetch(`${origin}/picture.png`)
  assert.deepEqual(Buffer.from(await remembered.arrayBuffer()), PICTURE, 'The same version is not read again')

  const resized = Buffer.alloc(PICTURE.length + 10, 'resized ')
  writeBuilt(file, resized)
  const reread = await fetch(`${origin}/picture.png`)
  assert.deepEqual(Buffer.from(await reread.arrayBuffer()), resized)
  assert.notEqual(reread.headers.get('etag'), first.headers.get('etag'))

  const touched = Buffer.alloc(resized.length, 'touched ')
  writeFileSync(file, touched)
  utimesSync(file, new Date(), new Date(Date.now() + 60_000))
  assert.deepEqual(Buffer.from(await (await fetch(`${origin}/picture.png`)).arrayBuffer()), touched)
})

test('warming compresses the entry HTML and the top-level text files, so a first request finds them ready', async () => {
  await files.warm()
  writeBuilt(join(root, 'index.html'), 'x'.repeat(PAGE.length))
  writeBuilt(join(root, 'icon.svg'), 'y'.repeat(ICON.length))
  for (const [path, content, type] of [
    ['/', PAGE, 'text/html; charset=utf-8'],
    ['/icon.svg', ICON, 'image/svg+xml'],
  ]) {
    const brotli = await fetch(`${origin}${path}`, { headers: { 'Accept-Encoding': 'br' } })
    assert.equal(brotli.headers.get('content-encoding'), 'br')
    assert.equal(brotli.headers.get('content-type'), type)
    assert.equal(brotli.headers.get('vary'), 'Accept-Encoding')
    assert.equal(brotli.headers.get('cache-control'), 'no-cache')
    assert.equal(await brotli.text(), content)
    const gzipped = await fetch(`${origin}${path}`, { headers: { 'Accept-Encoding': 'gzip' } })
    assert.equal(gzipped.headers.get('content-encoding'), 'gzip')
    assert.equal(await gzipped.text(), content)
  }
})

test('a tiny file and a font, which is compressed already, are sent as they are', async () => {
  for (const [path, type, length] of [
    ['/tiny.html', 'text/html; charset=utf-8', 15],
    ['/text.woff2', 'font/woff2', FONT.length],
  ] as const) {
    const response = await fetch(`${origin}${path}`, { headers: { 'Accept-Encoding': 'br' } })
    assert.equal(response.headers.get('content-type'), type)
    assert.equal(response.headers.get('content-encoding'), null)
    assert.equal(response.headers.get('content-length'), String(length))
  }
})

test('paths outside the static directory and folders are not served', async () => {
  for (const path of ['/../secret.txt', '/assets/../../secret.txt', '/assets/..%2f..%2fsecret.txt', '/assets'])
    assert.equal(await rawStatus(path), 404, path)
})

test('a file held in memory still answers HEAD without a body and revalidates with 304', async () => {
  for (const path of ['/picture.png', '/assets/app-0a1b2c3d.js']) {
    const full = await fetch(`${origin}${path}`, { headers: { 'Accept-Encoding': 'identity' } })
    const length = (await full.arrayBuffer()).byteLength
    const head = await fetch(`${origin}${path}`, { method: 'HEAD', headers: { 'Accept-Encoding': 'identity' } })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-length'), String(length))
    assert.equal(head.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(await head.text(), '')
    const unchanged = await fetch(`${origin}${path}`, { headers: { 'If-None-Match': full.headers.get('etag')! } })
    assert.equal(unchanged.status, 304)
    assert.equal((await unchanged.arrayBuffer()).byteLength, 0)
  }
})
