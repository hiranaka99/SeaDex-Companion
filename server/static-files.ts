import type { Stats } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { extname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { acceptedEncoding, compress, COMPRESS_MIN_BYTES, type ContentEncoding } from './compression.js'
import { tagMatches } from './http-response.js'
import { SECURITY_HEADERS } from './security-headers.js'

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.txt', '.svg'])

const isHashed = (relativeFile: string) => relativeFile.startsWith('assets/')

interface StaticEntry {
  headers: Record<string, string>
  compressible: boolean
  body: () => Promise<Buffer>
  compressed: (encoding: ContentEncoding) => Promise<Buffer>
}

const entityTag = (stat: Stats) => `W/"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`

async function fileStat(file: string): Promise<Stats | undefined> {
  try {
    const found = await stat(file)
    return found.isFile() ? found : undefined
  } catch {
    return undefined
  }
}

function cachedRead<T>(read: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined
  return () => {
    const current = pending ?? read()
    pending = current
    current.catch(() => {
      if (pending === current) pending = undefined
    })
    return current
  }
}

function entryFor(file: string, relativeFile: string, stat: Stats): StaticEntry {
  const extension = extname(file).toLowerCase()
  const compressible = COMPRESSIBLE.has(extension) && stat.size >= COMPRESS_MIN_BYTES
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    'Content-Type': MIME_TYPES[extension] || 'application/octet-stream',
    // Hashed files are cached indefinitely. index.html and every other file keeps its name across
    // versions: the browser keeps a copy but asks whether it is still current, so a new deploy is
    // picked up on reload without downloading unchanged files again.
    'Cache-Control': isHashed(relativeFile) ? 'public, max-age=31536000, immutable' : 'no-cache',
    ETag: entityTag(stat),
    ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
  }
  const body = cachedRead(() => readFile(file))
  const encoded = (encoding: ContentEncoding) =>
    cachedRead(() => body().then(bytes => compress(bytes, encoding, 'small')))
  const compressed = { br: encoded('br'), gzip: encoded('gzip') }
  return {
    headers,
    compressible,
    body,
    compressed: encoding => compressed[encoding](),
  }
}

export interface StaticFiles {
  serve(pathname: string, response: ServerResponse, head?: boolean): Promise<boolean>
  warm(): Promise<void>
}

export function staticFiles(directory: string): StaticFiles {
  const root = resolve(directory)
  const entries = new Map<string, StaticEntry>()

  async function lookup(relativeFile: string): Promise<StaticEntry | undefined> {
    const file = resolve(root, normalize(relativeFile))
    const containedPath = relative(root, file)
    if (containedPath.startsWith('..') || isAbsolute(containedPath)) return undefined
    const cached = entries.get(file)
    if (cached && isHashed(relativeFile)) return cached
    const found = await fileStat(file)
    if (!found) {
      entries.delete(file)
      return undefined
    }
    if (cached?.headers.ETag === entityTag(found)) return cached
    const entry = entryFor(file, relativeFile, found)
    entries.set(file, entry)
    return entry
  }

  async function send(entry: StaticEntry, response: ServerResponse, head: boolean): Promise<void> {
    const request = response.req
    if (tagMatches(request.headers['if-none-match'], entry.headers.ETag)) {
      response.writeHead(304, entry.headers)
      response.end()
      return
    }
    const encoding = entry.compressible ? acceptedEncoding(request.headers['accept-encoding']) : null
    const body = encoding ? await entry.compressed(encoding) : await entry.body()
    response.writeHead(200, {
      ...entry.headers,
      ...(encoding ? { 'Content-Encoding': encoding } : {}),
      'Content-Length': String(body.length),
    })
    response.end(head ? undefined : body)
  }

  return {
    async serve(pathname, response, head = false) {
      const relativeFile = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
      const entry = await lookup(relativeFile)
      if (!entry) return false
      await send(entry, response, head).catch(() => response.destroy())
      return true
    },
    async warm() {
      const names = async (folder: string) => {
        try {
          return (await readdir(join(root, folder))).map(name => (folder ? `${folder}/${name}` : name))
        } catch {
          return []
        }
      }
      const candidates = [...(await names('')), ...(await names('assets'))]
      await Promise.all(
        candidates.map(async relativeFile => {
          const entry = await lookup(relativeFile)
          if (!entry?.compressible) return
          await Promise.all((['br', 'gzip'] as const).map(encoding => entry.compressed(encoding).catch(() => {})))
        }),
      )
    },
  }
}
