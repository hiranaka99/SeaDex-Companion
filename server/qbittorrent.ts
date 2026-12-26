import { INFO_HASH_PATTERN } from '../shared/ids.js'
import type { SelectableFile } from './download-client-types.js'
import { normalizeTorrentPath, sameTrailingPath } from '../shared/download-plan.js'
import { fetchWithTimeout, sleep } from './http.js'
import { errorMessage } from '../shared/errors.js'
import { credentialMissing } from '../shared/lost-credentials.js'
import { settleAll } from './concurrency.js'
import type { Config, JsonObject } from './types.js'

interface QbSession {
  cookie: string
}
interface QbConnection {
  session: Promise<QbSession> | null
  cache: { data: JsonObject[]; timestamp: number } | null
  pending: Promise<JsonObject[]> | null
  revision: number
  locks: Map<string, Promise<void>>
  storage: Map<string, { promise: Promise<QbStorageReading>; timestamp: number }>
  /**
   * This qBittorrent answered 404 or 405 for per-path free space, so it is read from the state dump instead. Saving
   * settings forgets it, so an upgraded client is asked again.
   */
  pathApiUnsupported: boolean
  legacyStateEndpoints: boolean
}
const connections = new Map<string, QbConnection>()
const endpointLocks = new Map<string, Map<string, Promise<void>>>()
const qbBaseUrl = (config: Config): string => String(config.qbittorrent_url || '').replace(/\/+$/, '')

function connectionFor(config: Config): QbConnection {
  const base = qbBaseUrl(config)
  const key = JSON.stringify([base, config.qbittorrent_user, config.qbittorrent_pass])
  let connection = connections.get(key)
  if (!connection) {
    const locks = endpointLocks.get(base) || new Map<string, Promise<void>>()
    endpointLocks.set(base, locks)
    connection = {
      session: null,
      cache: null,
      pending: null,
      revision: 0,
      locks,
      storage: new Map(),
      pathApiUnsupported: false,
      legacyStateEndpoints: false,
    }
    connections.set(key, connection)
  }
  return connection
}
function invalidateQbCache(config: Config): void {
  const connection = connectionFor(config)
  connection.cache = null
  connection.pending = null
  connection.revision += 1
}
const QB_METADATA_TIMEOUT_MS = 15_000
const QB_METADATA_POLL_DELAYS_MS = [100, 150, 250, 400, 600, 1_000]

async function withTorrentLocks<T>(config: Config, hashes: string[], operation: () => Promise<T>): Promise<T> {
  const locks = connectionFor(config).locks
  const unlock: (() => void)[] = []
  try {
    for (const hash of [...new Set(hashes)].sort()) {
      const previous = locks.get(hash) || Promise.resolve()
      let release!: () => void
      const current = new Promise<void>(done => {
        release = done
      })
      locks.set(hash, current)
      await previous
      unlock.push(() => {
        release()
        if (locks.get(hash) === current) locks.delete(hash)
      })
    }
    return await operation()
  } finally {
    for (const release of unlock.reverse()) release()
  }
}

function qbCookies(headers: Headers, previous = ''): string {
  const cookies = new Map<string, string>()
  // Read Set-Cookie individually; Expires attributes can contain commas.
  for (const value of [...previous.split(';'), ...headers.getSetCookie()]) {
    const pair = value.split(';', 1)[0].trim()
    const separator = pair.indexOf('=')
    if (separator > 0) cookies.set(pair.slice(0, separator), pair.slice(separator + 1))
  }
  return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ')
}

async function qbLogin(base: string, user: string, password: string): Promise<QbSession> {
  const response = await fetchWithTimeout(
    `${base}/api/v2/auth/login`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: user, password }),
    },
    30_000,
  )
  const text = await response.text()
  if (response.status === 204 || (response.status === 200 && text.trim() === 'Ok.')) {
    return { cookie: qbCookies(response.headers) }
  }
  throw new Error(`qBittorrent login failed (HTTP ${response.status})`)
}

export async function qbTestConnection(config: Config): Promise<void> {
  const base = qbBaseUrl(config)
  if (!base || !config.qbittorrent_user || !config.qbittorrent_pass)
    throw new Error('qBittorrent URL, username and password are required')
  await qbLogin(base, config.qbittorrent_user, config.qbittorrent_pass)
}

function isTimeoutLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const name = (error as { name?: string }).name
  if (name === 'TimeoutError' || name === 'AbortError') return true
  return /abort|timed out|timeout/i.test(error.message)
}

interface QbRequestOptions {
  timeoutMs?: number
  onDispatch?: () => void
  retryExpiredSession?: boolean
}

async function qbRequest(
  config: Config,
  path: string,
  init: RequestInit = {},
  options: QbRequestOptions = {},
): Promise<Response> {
  const { timeoutMs = 30_000, onDispatch, retryExpiredSession = true } = options
  const base = qbBaseUrl(config)
  if (!base) throw new Error('qBittorrent is not configured (Config tab)')
  // qBittorrent bans an address after a few failed logins, which would outlast the password being entered again.
  if (credentialMissing(config, 'qbittorrent_pass'))
    throw new Error('The saved qBittorrent password cannot be read. See Configuration.')
  const connection = connectionFor(config)
  const login = () => {
    const pending = qbLogin(base, config.qbittorrent_user, config.qbittorrent_pass).catch((error: unknown) => {
      if (connection.session === pending) connection.session = null
      throw error
    })
    return pending
  }
  connection.session ||= login()
  const sessionPromise = connection.session
  const session = await sessionPromise
  let cookie = session.cookie
  const headers = new Headers(init.headers)
  if (cookie) headers.set('Cookie', cookie)
  onDispatch?.()
  const response = await fetchWithTimeout(`${base}${path}`, { ...init, headers }, timeoutMs)
  // Authentication bypass can replace an expired session on a successful response.
  // A delayed response must not overwrite cookies adopted by a newer request.
  if (connection.session === sessionPromise && session.cookie === cookie) {
    cookie = session.cookie = qbCookies(response.headers, cookie)
  }
  if (response.status === 403 && retryExpiredSession) {
    await response.body?.cancel()
    if (connection.session === sessionPromise && session.cookie === cookie) connection.session = login()
    return qbRequest(config, path, init, { ...options, retryExpiredSession: false })
  }
  return response
}

function magnetInfoHash(magnet: string): string | null {
  const hash = magnet.match(/(?:[?&]xt=urn:btih:)([0-9a-f]{40})(?:&|$)/i)?.[1]
  return hash ? hash.toLowerCase() : null
}

const normalizedTorrentPath = (value: unknown) => normalizeTorrentPath(String(value || ''))

async function qbPostWithFallback(config: Config, paths: string[], body: URLSearchParams): Promise<string> {
  let lastError = ''
  for (const [index, path] of paths.entries()) {
    const response = await qbRequest(config, path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
    const text = await response.text()
    if (response.status === 200) return path
    lastError = `HTTP ${response.status}${text ? `: ${text.slice(0, 120)}` : ''}`
    if (index === paths.length - 1 || (response.status !== 404 && response.status !== 405)) break
  }
  throw new Error(`qBittorrent request failed (${lastError})`)
}

const QB_STATE_ENDPOINTS = {
  stop: { modern: '/api/v2/torrents/stop', legacy: '/api/v2/torrents/pause' },
  start: { modern: '/api/v2/torrents/start', legacy: '/api/v2/torrents/resume' },
} as const

/** qBittorrent v5 names these /stop and /start, v4 /pause and /resume; the connection remembers which one answered. */
async function qbSetTorrentState(config: Config, state: 'stop' | 'start', body: URLSearchParams): Promise<void> {
  const connection = connectionFor(config)
  const { modern, legacy } = QB_STATE_ENDPOINTS[state]
  const paths = connection.legacyStateEndpoints ? [legacy, modern] : [modern, legacy]
  connection.legacyStateEndpoints = (await qbPostWithFallback(config, paths, body)) === legacy
}

async function qbTorrentExists(config: Config, hash: string): Promise<boolean> {
  const response = await qbRequest(config, `/api/v2/torrents/info?hashes=${encodeURIComponent(hash)}`)
  const text = await response.text()
  if (response.status !== 200)
    throw new Error(`Could not check existing torrents (HTTP ${response.status}: ${text.slice(0, 120)})`)
  let torrents: JsonObject[]
  try {
    torrents = JSON.parse(text) as JsonObject[]
  } catch {
    throw new Error('qBittorrent returned an invalid existing-torrents response')
  }
  return torrents.some(torrent => String(torrent.hash || '').toLowerCase() === hash)
}

interface IndexedFile {
  file: JsonObject
  index: number
}

/** A path stands for a file under other leading folders only where no file has that very path. */
function filesAt(files: IndexedFile[], wanted: ReadonlySet<string>): IndexedFile[] {
  const listed = files.map(entry => ({ entry, path: normalizedTorrentPath(entry.file.name) }))
  const paths = new Set(listed.map(({ path }) => path))
  const elsewhere = [...wanted].filter(path => !paths.has(path))
  return listed
    .filter(({ path }) => wanted.has(path) || elsewhere.some(wantedPath => sameTrailingPath(path, wantedPath)))
    .map(({ entry }) => entry)
}

async function qbSelectTorrentFiles(
  config: Config,
  hash: string,
  selectedFiles: string[],
  timeoutMs = QB_METADATA_TIMEOUT_MS,
  metadataKnown = false,
): Promise<void> {
  const stateBody = new URLSearchParams({ hashes: hash })
  // Magnet metadata is exchanged only while the torrent runs: start it, poll for the file list, then stop it before
  // changing any priorities so only the requested files download.
  if (!metadataKnown) await qbSetTorrentState(config, 'start', stateBody)
  let files: JsonObject[] | null = null
  const metadataDeadline = performance.now() + timeoutMs
  try {
    let poll = 0
    while (performance.now() < metadataDeadline) {
      try {
        const response = await qbRequest(
          config,
          `/api/v2/torrents/files?hash=${encodeURIComponent(hash)}`,
          {},
          { timeoutMs: Math.max(1_000, Math.min(5_000, Math.ceil(metadataDeadline - performance.now()))) },
        )
        const text = await response.text()
        if (response.status === 200) {
          const parsed = JSON.parse(text) as JsonObject[]
          if (parsed.length) {
            files = parsed
            break
          }
        } else if (response.status !== 404 && response.status !== 409) {
          throw new Error(`Could not load torrent files (HTTP ${response.status}: ${text.slice(0, 120)})`)
        }
      } catch (error) {
        if (!isTimeoutLikeError(error)) throw error
      }
      await sleep(QB_METADATA_POLL_DELAYS_MS[Math.min(poll++, QB_METADATA_POLL_DELAYS_MS.length - 1)])
    }
  } catch (error) {
    try {
      await qbSetTorrentState(config, 'stop', stateBody)
    } catch {
      /* preserve the metadata error */
    }
    throw error
  }
  if (!files)
    throw new Error(
      `Metadata fetching failed: qBittorrent did not load the torrent metadata within ${Math.ceil(timeoutMs / 1000)} seconds`,
    )
  if (!metadataKnown) await qbSetTorrentState(config, 'stop', stateBody)

  const wanted = new Set(selectedFiles.map(normalizedTorrentPath).filter(Boolean))
  const indexedFiles = files.map((file, index) => ({ file, index }))
  const selected = filesAt(indexedFiles, wanted)
  if (!selected.length) throw new Error('The selected cour files could not be matched in qBittorrent')

  const selectedIndexes = new Set(selected.map(({ index }) => index))
  const unselectedIds = indexedFiles
    .filter(({ index }) => !selectedIndexes.has(index))
    .map(({ file, index }) => String(file.index ?? index))
  if (unselectedIds.length)
    await qbPostWithFallback(
      config,
      ['/api/v2/torrents/filePrio'],
      new URLSearchParams({ hash, id: unselectedIds.join('|'), priority: '0' }),
    )
  await qbSetTorrentState(config, 'start', stateBody)
}

const switchedOn = (file: JsonObject) => Number(file.priority ?? 0) > 0

async function qbTorrentFiles(config: Config, hash: string): Promise<JsonObject[]> {
  const response = await qbRequest(config, `/api/v2/torrents/files?hash=${encodeURIComponent(hash)}`)
  const text = await response.text()
  if (response.status !== 200)
    throw new Error(`Could not load torrent files (HTTP ${response.status}: ${text.slice(0, 120)})`)
  const files: unknown = JSON.parse(text)
  if (!Array.isArray(files) || !files.length)
    throw new Error('qBittorrent has not loaded this torrent’s file list yet; try again once it has')
  return files as JsonObject[]
}

export async function qbReadFileSelection(config: Config, hash: string): Promise<SelectableFile[]> {
  return (await qbTorrentFiles(config, hash)).map(file => ({ name: String(file.name || ''), on: switchedOn(file) }))
}

export async function qbEnableTorrentFiles(config: Config, hash: string, paths: string[]): Promise<void> {
  const id = hash.toLowerCase()
  return withTorrentLocks(config, [id], async () => {
    const files = await qbTorrentFiles(config, id)
    const wanted = new Set(paths.map(normalizedTorrentPath).filter(Boolean))
    const indexed = files.map((file, index) => ({ file, index }))
    const chosen = wanted.size ? filesAt(indexed, wanted) : indexed
    if (wanted.size && !chosen.length) throw new Error('The files to add could not be matched in qBittorrent')
    const off = chosen.filter(({ file }) => !switchedOn(file))
    if (off.length) {
      // A retry does nothing once the files are on, so they are switched on only in a torrent that was started.
      await qbSetTorrentState(config, 'start', new URLSearchParams({ hashes: id }))
      const ids = off.map(({ file, index }) => String(file.index ?? index)).join('|')
      await qbPostWithFallback(
        config,
        ['/api/v2/torrents/filePrio'],
        new URLSearchParams({ hash: id, id: ids, priority: '1' }),
      )
    }
    invalidateQbCache(config)
  })
}

export interface QbOwnershipHooks {
  record: (hash: string) => void
  forget: (hash: string) => void
}

export class QbittorrentAmbiguousError extends Error {}

export type QbTorrentSource = string | { hash: string; file: Uint8Array }

export async function qbAddTorrent(
  config: Config,
  source: QbTorrentSource,
  category?: string,
  selectedFiles: string[] = [],
  timeoutMs = QB_METADATA_TIMEOUT_MS,
  ownership?: QbOwnershipHooks,
): Promise<void> {
  const fromFile = typeof source === 'string' ? null : source
  const magnet = typeof source === 'string' ? source : ''
  const lockKey = fromFile?.hash || magnetInfoHash(magnet) || magnet
  return withTorrentLocks(config, [lockKey], async () => {
    const hash = fromFile ? fromFile.hash.toLowerCase() : magnetInfoHash(magnet)
    if (selectedFiles.length && !hash) throw new Error('Cannot select torrent files without a v1 info hash')
    if (hash && (await qbTorrentExists(config, hash)))
      throw new Error('Torrent already exists in qBittorrent and was not marked as app-owned')
    const fields: Record<string, string> = {}
    if (category) fields.category = category
    if (selectedFiles.length) {
      fields.paused = 'true'
      fields.stopped = 'true'
    }
    let init: RequestInit
    if (fromFile) {
      const form = new FormData()
      form.set(
        'torrents',
        new Blob([new Uint8Array(fromFile.file)], { type: 'application/x-bittorrent' }),
        `${fromFile.hash}.torrent`,
      )
      for (const [name, value] of Object.entries(fields)) form.set(name, value)
      init = { method: 'POST', body: form }
    } else {
      const body = new URLSearchParams({ urls: magnet, ...fields })
      init = { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }
    }
    let dispatched = false
    let response: Response
    try {
      response = await qbRequest(config, '/api/v2/torrents/add', init, {
        onDispatch: () => {
          dispatched = true
        },
      })
    } catch (error) {
      if (dispatched)
        throw new QbittorrentAmbiguousError(`qBittorrent submission status is unknown: ${errorMessage(error)}`)
      throw error
    }
    let text: string
    try {
      text = await response.text()
    } catch (error) {
      if (response.status === 200)
        throw new QbittorrentAmbiguousError(`qBittorrent submission response could not be read: ${errorMessage(error)}`)
      throw new Error(`qBittorrent rejected the torrent (HTTP ${response.status}: ${errorMessage(error)})`, {
        cause: error,
      })
    }
    if (response.status === 200) {
      let accepted = text.trim() === 'Ok.'
      let rejected = text.trim() === 'Fails.'
      if (!accepted && !rejected) {
        try {
          const data = JSON.parse(text)
          accepted =
            Number(data?.success_count) > 0 ||
            (Array.isArray(data?.added_torrent_ids) && data.added_torrent_ids.length > 0)
          rejected =
            data?.success_count === 0 || (Array.isArray(data?.added_torrent_ids) && data.added_torrent_ids.length === 0)
        } catch {
          /* Unknown responses retain duplicate protection below. */
        }
      }
      if (!accepted && !rejected)
        throw new QbittorrentAmbiguousError('qBittorrent did not confirm whether it accepted the torrent')
      if (accepted) {
        try {
          if (hash) ownership?.record(hash)
          if (selectedFiles.length)
            await qbSelectTorrentFiles(config, hash!, selectedFiles, timeoutMs, Boolean(fromFile))
        } catch (error) {
          if (!hash) throw error
          try {
            await qbPostWithFallback(
              config,
              ['/api/v2/torrents/delete'],
              new URLSearchParams({ hashes: hash, deleteFiles: 'false' }),
            )
            if ((await qbGetTorrents(config, [hash], true)).length)
              throw new Error('qBittorrent did not confirm removal; the torrent is still present', { cause: error })
            ownership?.forget(hash)
          } catch (cleanupError) {
            throw new QbittorrentAmbiguousError(
              `${errorMessage(error)}; cleanup failed and the torrent may remain in qBittorrent: ${errorMessage(cleanupError)}`,
            )
          } finally {
            invalidateQbCache(config)
          }
          throw error
        }
        invalidateQbCache(config)
        return
      }
    }
    throw new Error(`qBittorrent rejected the torrent (HTTP ${response.status}: ${text.slice(0, 120)})`)
  })
}

const QB_HASH_FILTER_LIMIT = 100

async function qbTorrentList(config: Config, query = ''): Promise<JsonObject[]> {
  const response = await qbRequest(config, `/api/v2/torrents/info${query}`)
  const text = await response.text()
  if (response.status !== 200) throw new Error(`qBittorrent error (HTTP ${response.status}: ${text.slice(0, 120)})`)
  const parsed: unknown = JSON.parse(text)
  if (
    !Array.isArray(parsed) ||
    parsed.some(
      torrent =>
        !torrent ||
        typeof torrent !== 'object' ||
        typeof torrent.hash !== 'string' ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(torrent.hash),
    )
  )
    throw new Error('qBittorrent returned an invalid torrent list')
  return parsed as JsonObject[]
}

export async function qbReadTorrents(config: Config, hashes: string[]): Promise<JsonObject[]> {
  const wanted = new Set(hashes.map(hash => hash.toLowerCase()))
  if (wanted.size > QB_HASH_FILTER_LIMIT) return qbGetTorrents(config, hashes, true)
  if (!wanted.size) return []
  const torrents = await qbTorrentList(config, `?hashes=${[...wanted].map(encodeURIComponent).join('|')}`)
  return torrents.filter(torrent => wanted.has(String(torrent.hash || '').toLowerCase()))
}

export async function qbGetTorrents(config: Config, hashes?: string[], fresh = false): Promise<JsonObject[]> {
  if (fresh) invalidateQbCache(config)
  const connection = connectionFor(config)
  let torrents =
    connection.cache && performance.now() - connection.cache.timestamp < 2000 ? connection.cache.data : null
  if (!torrents) {
    if (!connection.pending) {
      const revision = connection.revision
      const pending = (async () => {
        const parsed = await qbTorrentList(config)
        if (revision === connection.revision) connection.cache = { data: parsed, timestamp: performance.now() }
        return parsed
      })().finally(() => {
        if (connection.pending === pending) connection.pending = null
      })
      connection.pending = pending
    }
    torrents = await connection.pending
  }
  if (!hashes) return torrents
  const wanted = new Set(hashes.map(hash => hash.toLowerCase()))
  return torrents.filter(torrent => wanted.has(String(torrent.hash || '').toLowerCase()))
}

export interface QbStorageLocation {
  category: string
  path: string | null
  free_bytes: number | null
  reason?: string
}

interface QbStorageReading {
  locations: QbStorageLocation[]
  complete: boolean
}

const QB_STORAGE_TTL_MS = 10_000

/** This is space on qBittorrent's host, never on the Companion container's filesystem. */
export async function qbGetDownloadStorage(config: Config, categories: string[]): Promise<QbStorageLocation[]> {
  if (!categories.length) return []
  const connection = connectionFor(config)
  const key = JSON.stringify(categories)
  const cached = connection.storage.get(key)
  if (cached && performance.now() - cached.timestamp < QB_STORAGE_TTL_MS)
    return structuredClone((await cached.promise).locations)
  const entry = { timestamp: performance.now(), promise: readDownloadStorage(config, connection, categories) }
  connection.storage.set(key, entry)
  const forget = () => {
    if (connection.storage.get(key) === entry) connection.storage.delete(key)
  }
  const reading = await entry.promise.catch((error: unknown) => {
    forget()
    throw error
  })
  if (!reading.complete) forget()
  return structuredClone(reading.locations)
}

const isAbsolutePath = (path: string) => /^(?:\/|\\\\|[a-z]:[\\/])/i.test(path)

/** The folders qBittorrent writes a category's torrents to: where they are saved, then where incomplete ones are kept. */
function downloadFolders(
  category: string,
  preferences: JsonObject,
  categoryPaths: JsonObject | null,
): { paths: string[] } | { reason: string } {
  const savePath = String(preferences.save_path || '')
  const incompletePath = String(preferences.temp_path || '')
  const usual = preferences.temp_path_enabled ? [incompletePath] : []
  if (!categoryPaths || !category) return { paths: [savePath, ...usual] }
  if (!categoryPaths[category]) return { reason: 'The category download path could not be determined.' }

  // A subcategory takes from its parents what it does not set itself. qBittorrent 5.2 and later always do so and no
  // longer report the setting.
  const lineage = [category]
  if (preferences.use_subcategories !== false)
    for (let end = category.lastIndexOf('/'); end > 0; end = category.lastIndexOf('/', end - 1))
      lineage.push(category.slice(0, end))
  const settings = lineage.map(name => (categoryPaths[name] ?? {}) as JsonObject)
  const ownSavePath = settings.map(options => String(options.savePath || '')).find(Boolean) || savePath
  // `download_path` is a path, empty for the usual folder, false for no such folder, and null or absent when not set.
  const downloadPaths = settings.map(options => options.download_path as unknown)
  const chosen = downloadPaths.find(path => typeof path === 'string' || path === false)
  const ownIncompletePath = String(downloadPaths.find(Boolean) || incompletePath)
  const paths = [ownSavePath, ...(chosen === undefined ? usual : chosen === false ? [] : [ownIncompletePath])]
  return paths.every(path => !path || isAbsolutePath(path))
    ? { paths }
    : { reason: 'Relative category paths cannot be checked reliably.' }
}

async function readDownloadStorage(
  config: Config,
  connection: QbConnection,
  categories: string[],
): Promise<QbStorageReading> {
  let complete = true
  const read = async (path: string): Promise<JsonObject> => {
    const response = await qbRequest(config, path, {}, { timeoutMs: 5_000 })
    if (!response.ok) throw new Error(`qBittorrent storage check returned HTTP ${response.status}`)
    return (await response.json()) as JsonObject
  }
  const unavailable = (reason: string) => ({
    locations: categories.map(category => ({ category, path: null, free_bytes: null, reason })),
    complete: false,
  })
  const bytes = (value: unknown): number | null => {
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value.trim()))) return null
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  const [preferencesRead, categoriesRead] = await settleAll([
    read('/api/v2/app/preferences'),
    categories.some(Boolean) ? read('/api/v2/torrents/categories') : null,
  ])
  let preferences: JsonObject
  try {
    preferences = preferencesRead()
  } catch {
    return unavailable('Could not read qBittorrent download paths.')
  }
  if (typeof preferences.auto_tmm_enabled !== 'boolean')
    return { ...unavailable('Could not determine qBittorrent save-path settings.'), complete: true }
  const usesCategoryPaths =
    preferences.auto_tmm_enabled === true || preferences.use_category_paths_in_manual_mode === true
  let categoryPaths: JsonObject = {}
  if (usesCategoryPaths)
    try {
      categoryPaths = categoriesRead() ?? {}
    } catch {
      return unavailable('Could not read qBittorrent category paths.')
    }
  const locations = categories.flatMap((category): QbStorageLocation[] => {
    const folders = downloadFolders(category, preferences, usesCategoryPaths ? categoryPaths : null)
    if ('reason' in folders) return [{ category, path: null, free_bytes: null, reason: folders.reason }]
    return [...new Set(folders.paths)].map(path => ({ category, path: path || null, free_bytes: null }))
  })

  const freeAtPath = async (path: string): Promise<number | null> => {
    if (connection.pathApiUnsupported) return null
    try {
      const response = await qbRequest(
        config,
        `/api/v2/app/getFreeSpaceAtPath?path=${encodeURIComponent(path)}`,
        {},
        { timeoutMs: 5_000 },
      )
      if (response.status === 404 || response.status === 405) connection.pathApiUnsupported = true
      else if (!response.ok) complete = false
      return response.ok ? bytes(await response.text()) : null
    } catch {
      complete = false
      return null
    }
  }
  const uniquePaths = [...new Set(locations.flatMap(location => (location.path ? [location.path] : [])))]
  const free = await Promise.all(uniquePaths.map(freeAtPath))
  const freeByPath = new Map(uniquePaths.map((path, index) => [path, free[index]]))
  // The state dump reports free space only for the default save path, and can be megabytes on a large client, so it
  // is read only when that path is wanted and its own check gave no answer.
  const defaultPath = String(preferences.save_path || '')
  if (freeByPath.get(defaultPath) === null) {
    try {
      freeByPath.set(defaultPath, bytes((await read('/api/v2/sync/maindata?rid=0')).server_state?.free_space_on_disk))
    } catch {
      complete = false
    }
  }
  for (const location of locations) {
    if (!location.path) {
      location.reason ??= 'qBittorrent did not report a download path.'
      continue
    }
    location.free_bytes = freeByPath.get(location.path) ?? null
    if (location.free_bytes === null)
      location.reason = 'This qBittorrent client could not report free space for this path.'
  }
  return { locations, complete }
}

export type QbTorrentAction = 'pause' | 'resume' | 'remove'

export async function qbControlTorrents(
  config: Config,
  hashes: string[],
  action: QbTorrentAction,
  deleteFiles = false,
): Promise<void> {
  const validHashes = [...new Set(hashes.map(hash => hash.toLowerCase()).filter(hash => INFO_HASH_PATTERN.test(hash)))]
  if (!validHashes.length) throw new Error('No valid torrent hashes provided')
  return withTorrentLocks(config, validHashes, () => sendTorrentControl(config, validHashes, action, deleteFiles))
}

async function sendTorrentControl(
  config: Config,
  hashes: string[],
  action: QbTorrentAction,
  deleteFiles = false,
): Promise<void> {
  const body = new URLSearchParams({ hashes: hashes.join('|') })
  if (action === 'pause') await qbSetTorrentState(config, 'stop', body)
  else if (action === 'resume') await qbSetTorrentState(config, 'start', body)
  else {
    body.set('deleteFiles', String(deleteFiles))
    await qbPostWithFallback(config, ['/api/v2/torrents/delete'], body)
  }
  invalidateQbCache(config)
}

const QB_CONTROL_POLL_MS = 250
const QB_CONTROL_WAIT_MS = 5_000

/**
 * qBittorrent answers a stop or start at once but keeps reporting the old state until its next refresh, 1.5 seconds
 * apart by default. The torrent stays locked meanwhile, so a control that follows cannot be mistaken for this one.
 */
export async function qbControlUntil(
  config: Config,
  hash: string,
  action: 'pause' | 'resume',
  settled: (torrent: JsonObject) => boolean,
): Promise<JsonObject | undefined> {
  const id = hash.toLowerCase()
  if (!INFO_HASH_PATTERN.test(id)) throw new Error('No valid torrent hashes provided')
  return withTorrentLocks(config, [id], async () => {
    await sendTorrentControl(config, [id], action)
    const deadline = performance.now() + QB_CONTROL_WAIT_MS
    try {
      for (;;) {
        const [torrent] = await qbReadTorrents(config, [id])
        if (!torrent || settled(torrent) || performance.now() >= deadline) return torrent
        await sleep(QB_CONTROL_POLL_MS)
      }
    } catch {
      // The control itself was accepted; the caller reads the torrent again and reports a client it cannot reach.
      return undefined
    }
  })
}

export function resetQbRuntime(): void {
  connections.clear()
  endpointLocks.clear()
}

export function invalidateQbSnapshots(): void {
  for (const connection of connections.values()) {
    connection.storage.clear()
    connection.pathApiUnsupported = false
    connection.cache = null
    connection.pending = null
    connection.revision += 1
  }
}
