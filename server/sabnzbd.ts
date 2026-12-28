import { isRecord } from '../shared/guards.js'
import { errorMessage } from '../shared/errors.js'
import { forEachBounded, settleAll } from './concurrency.js'
import { requireUsableAddress } from './http.js'
import { readResponseCapped } from './indexer-http.js'
import type { RemovalOutcome } from './download-client-types.js'
// Every read and control targets explicit nzo_ids, never the broad forms (`value=all`, category purges, global pause).
// The API key goes in the query string only and is redacted from all error text. A timed-out submission is a
// SabnzbdAmbiguousError and must not be retried; a failed read reports `read_complete: false`, never absence.

const READ_TIMEOUT_MS = 15_000
const ADD_TIMEOUT_MS = 20_000
const MAX_JSON_BYTES = 8 * 1024 * 1024
const ID_CHUNK_SIZE = 20
const MAX_ERROR_TEXT = 200

export interface SabnzbdSettings {
  apiUrl: string
  apiKey: string
}

export interface SabQueueJob {
  nzo_id: string
  name: string
  status: string
  category: string
  total_bytes: number
  downloaded_bytes: number
  percentage: number
}

export interface SabHistoryJob {
  nzo_id: string
  name: string
  status: string
  fail_message: string
  category: string
  total_bytes: number
  downloaded_bytes: number
  loaded: boolean
}

export interface SabQueueRead {
  jobs: SabQueueJob[]
  read_complete: boolean
}

export interface SabSpace {
  incomplete_free_bytes: number | null
  complete_free_bytes: number | null
}

export interface SabHistoryRead {
  jobs: SabHistoryJob[]
  read_complete: boolean
}

export class SabnzbdError extends Error {}

class SabnzbdRedirectError extends SabnzbdError {
  constructor(response: Response, asked: string) {
    const address = redirectAddress(response, asked)
    super(
      !address
        ? `SABnzbd answered with a redirect (HTTP ${response.status})`
        : address.base
          ? `SABnzbd redirects to ${address.base}. Enter that address as its Server URL.`
          : `SABnzbd redirects to ${address.url}`,
    )
  }
}

/** Leaves out the query, which can repeat the API key. */
function redirectAddress(response: Response, asked: string): { url: string; base?: string } | null {
  const location = response.headers.get('Location')
  const target = location && URL.canParse(location, asked) ? new URL(location, asked) : null
  if (!target) return null
  const url = `${target.origin}${target.pathname}`
  const base = url.match(/^(.*)\/api\/?$/)?.[1]
  return base ? { url, base } : { url }
}

// A mutating submission's outcome could not be established (timeout, abort,
// connection loss). Callers must treat acceptance as unknown and must NOT
// retry automatically.
export class SabnzbdAmbiguousError extends SabnzbdError {}

const AUTH_KEY_MESSAGE = 'SABnzbd rejected the API key; the full API key (not the NZB add-only key) is required'

// Provider text is never trusted for display: strip markup, collapse
// whitespace, redact the API key if it ever echoes back, cap the length.
function safeText(text: unknown, apiKey?: string): string {
  if (typeof text !== 'string') return ''
  let out = text
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (apiKey && out.includes(apiKey)) out = out.split(apiKey).join('[redacted]')
  return out.length > MAX_ERROR_TEXT ? out.slice(0, MAX_ERROR_TEXT) : out
}

function describeError(error: unknown, apiKey?: string): string {
  const message = errorMessage(error)
  return safeText(message, apiKey) || 'unknown error'
}

function providerErrorText(payload: unknown, apiKey?: string): string | null {
  if (!isRecord(payload)) return null
  for (const field of ['error', 'errormsg']) {
    const text = safeText(payload[field], apiKey)
    if (text) return text
  }
  return null
}

function isApiKeyRejection(text: string): boolean {
  return /api key (incorrect|required)/i.test(text)
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim() !== '') return Number(value)
  return NaN
}

// SABnzbd reports sizes in binary units whatever the field names say: its `mb` and `mbleft` are bytes divided by
// 2^20 and `diskspace1`/`diskspace2` by 2^30 (`MEBI` and `GIGI` in its constants).
const MEBI = 1024 ** 2
const GIBI = 1024 ** 3

function mbToBytes(value: unknown): number {
  const n = toNumber(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n * MEBI) : 0
}

// Queue diskspace values are gibibyte-float strings; absence or an
// unparseable value is unknown space, never zero.
function gbToBytes(value: unknown): number | null {
  const n = toNumber(value)
  return Number.isFinite(n) && n >= 0 ? Math.round(n * GIBI) : null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function byteCount(value: unknown): number {
  const n = toNumber(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

function chunkIds(ids: string[]): string[][] {
  const chunks: string[][] = []
  for (let index = 0; index < ids.length; index += ID_CHUNK_SIZE) {
    chunks.push(ids.slice(index, index + ID_CHUNK_SIZE))
  }
  return chunks
}

function buildApiUrl(settings: SabnzbdSettings, params: Record<string, string>): string {
  return `${settings.apiUrl}?${new URLSearchParams(params).toString()}`
}

function keyParams(settings: SabnzbdSettings): Record<string, string> {
  return { apikey: settings.apiKey, output: 'json' }
}

interface JsonResult {
  ok: boolean
  status: number
  payload: unknown
}

async function requestJson(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<JsonResult> {
  requireUsableAddress(url)
  const response = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel()
    throw new SabnzbdRedirectError(response, url)
  }
  const bodyText = new TextDecoder().decode(await readResponseCapped(response, MAX_JSON_BYTES))
  if (!response.ok) {
    let errorPayload: unknown
    try {
      errorPayload = JSON.parse(bodyText)
    } catch {
      if (response.status >= 500 || response.status === 408)
        throw new Error(`SABnzbd responded HTTP ${response.status} without a JSON error body`)
      // SABnzbd refuses a key or host name in plain text, or with nothing at all; a page comes from a proxy.
      const refusal = bodyText.trim()
      errorPayload = refusal.startsWith('<') ? null : { error: refusal }
    }
    return { ok: false, status: response.status, payload: errorPayload }
  }
  try {
    return { ok: true, status: response.status, payload: JSON.parse(bodyText) }
  } catch {
    throw new Error('SABnzbd response was not valid JSON')
  }
}

function readSection(result: JsonResult, section: 'queue' | 'history', apiKey: string): Record<string, unknown> {
  const errorText = providerErrorText(result.payload, apiKey)
  if (errorText) throw new SabnzbdError(`SABnzbd ${section} read failed: ${errorText}`)
  if (!result.ok) throw new SabnzbdError(`SABnzbd ${section} read failed (HTTP ${result.status})`)
  if (!isRecord(result.payload) || !isRecord(result.payload[section])) {
    throw new SabnzbdError(`SABnzbd did not return a ${section} object`)
  }
  return result.payload[section]
}

function parseQueueSlot(slot: unknown): SabQueueJob | null {
  if (!isRecord(slot)) return null
  const nzoId = text(slot.nzo_id).trim()
  if (nzoId === '') return null
  const total = mbToBytes(slot.mb)
  const percentage = toNumber(slot.percentage)
  return {
    nzo_id: nzoId,
    name: text(slot.filename),
    status: text(slot.status),
    category: text(slot.cat),
    total_bytes: total,
    downloaded_bytes: Math.max(0, total - mbToBytes(slot.mbleft)),
    percentage: Number.isFinite(percentage) && percentage > 0 ? percentage : 0,
  }
}

function parseHistorySlot(slot: unknown): SabHistoryJob | null {
  if (!isRecord(slot)) return null
  const nzoId = text(slot.nzo_id).trim()
  if (nzoId === '') return null
  return {
    nzo_id: nzoId,
    name: text(slot.name),
    status: text(slot.status),
    fail_message: text(slot.fail_message),
    category: text(slot.category),
    total_bytes: byteCount(slot.bytes),
    downloaded_bytes: byteCount(slot.downloaded),
    loaded: slot.loaded === true,
  }
}

function collectJobs<Job extends { nzo_id: string }>(
  slots: unknown,
  parse: (slot: unknown) => Job | null,
  jobs: Map<string, Job>,
): boolean {
  if (!Array.isArray(slots)) return false
  let complete = true
  for (const slot of slots) {
    const job = parse(slot)
    if (!job) complete = false
    else if (!jobs.has(job.nzo_id)) jobs.set(job.nzo_id, job)
  }
  return complete
}

export async function sabQueueJobs(
  settings: SabnzbdSettings,
  nzoIds: string[],
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<SabQueueRead> {
  const jobs = new Map<string, SabQueueJob>()
  let readComplete = true
  const reads = await Promise.allSettled(
    chunkIds(nzoIds).map(async chunk => {
      const url = buildApiUrl(settings, {
        ...keyParams(settings),
        mode: 'queue',
        nzo_ids: chunk.join(','),
        limit: String(chunk.length),
      })
      return readSection(
        await requestJson(url, { method: 'GET' }, READ_TIMEOUT_MS, fetchImpl),
        'queue',
        settings.apiKey,
      )
    }),
  )
  for (const read of reads) {
    // A failed chunk is never evidence of absence; keep partial results.
    if (read.status === 'rejected' || !collectJobs(read.value.slots, parseQueueSlot, jobs)) readComplete = false
  }
  return { jobs: [...jobs.values()], read_complete: readComplete }
}

export async function sabHistoryJobs(
  settings: SabnzbdSettings,
  nzoIds: string[],
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<SabHistoryRead> {
  const jobs = new Map<string, SabHistoryJob>()
  let readComplete = true
  const chunks = chunkIds(nzoIds)
  const reads = await Promise.allSettled(
    [false, true].flatMap(archive =>
      chunks.map(async chunk => {
        const params: Record<string, string> = {
          ...keyParams(settings),
          mode: 'history',
          nzo_ids: chunk.join(','),
          limit: String(chunk.length),
        }
        if (archive) params.archive = '1'
        return readSection(
          await requestJson(buildApiUrl(settings, params), { method: 'GET' }, READ_TIMEOUT_MS, fetchImpl),
          'history',
          settings.apiKey,
        )
      }),
    ),
  )
  for (const read of reads) {
    if (read.status === 'rejected' || !collectJobs(read.value.slots, parseHistorySlot, jobs)) readComplete = false
  }
  return { jobs: [...jobs.values()], read_complete: readComplete }
}

/** SABnzbd cuts a job name at its first slash and takes the rest as the unpacking password. */
export function sabSubmissionName(nzbName: string | undefined, sourceHash: string): string {
  return (
    (nzbName || '')
      .trim()
      .replace(/\.nzb$/i, '')
      .trim()
      .replaceAll('/', '-') || sourceHash.slice(0, 12)
  )
}

// SABnzbd replaces these characters in a job's name, some of them only on Windows or with its "sanitize safe" switch
// on: 4.5 and later by an underscore, earlier versions by the character listed here.
const SAB_REPLACED = /[\\<>?*|:"]/
const SAB_REPLACEMENT: Partial<Record<string, string>> = {
  '\\': '+',
  '<': '{',
  '>': '}',
  '?': '!',
  '*': '@',
  '|': '#',
  ':': '-',
  '"': "'",
}

function sabJobName(name: string): string {
  return name
    .trim()
    .replace(/\.nzb$/i, '')
    .replace(/[.\s]+$/, '')
    .toLowerCase()
}

function sabListsAs(submitted: string, listed: string): boolean {
  if (submitted.length !== listed.length) return false
  for (let index = 0; index < submitted.length; index++) {
    const replacement = SAB_REPLACEMENT[submitted[index]]
    if (listed[index] !== submitted[index] && !(replacement && ['_', replacement].includes(listed[index]))) return false
  }
  return true
}

export async function sabFindJobsByName(
  settings: SabnzbdSettings,
  name: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ nzo_id: string; category: string }[]> {
  const wanted = sabJobName(name)
  if (!wanted) return []
  // SABnzbd searches for the literal text, so only a stretch of the name it leaves alone finds the job.
  const search = wanted
    .split(SAB_REPLACED)
    .reduce((longest, part) => (part.length > longest.length ? part : longest))
    .trim()
  const found = new Map<string, { nzo_id: string; category: string }>()
  const reads: [Record<string, string>, 'queue' | 'history'][] = [
    [{ mode: 'queue', search, limit: '50' }, 'queue'],
    [{ mode: 'history', search, limit: '50' }, 'history'],
  ]
  for (const [params, section] of reads) {
    const body = readSection(
      await requestJson(
        buildApiUrl(settings, { ...keyParams(settings), ...params }),
        { method: 'GET' },
        READ_TIMEOUT_MS,
        fetchImpl,
      ),
      section,
      settings.apiKey,
    )
    if (!Array.isArray(body.slots)) throw new SabnzbdError(`SABnzbd did not return ${section} slots`)
    for (const slot of body.slots) {
      const job = section === 'queue' ? parseQueueSlot(slot) : parseHistorySlot(slot)
      if (job && sabListsAs(wanted, sabJobName(job.name)) && !found.has(job.nzo_id))
        found.set(job.nzo_id, { nzo_id: job.nzo_id, category: job.category })
    }
  }
  return [...found.values()]
}

export async function sabMissingCategories(
  settings: SabnzbdSettings,
  wanted: string[],
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<string[] | null> {
  const names = [...new Set(wanted.map(category => category.trim()).filter(Boolean))]
  if (!names.length) return []
  try {
    const result = await requestJson(
      buildApiUrl(settings, { ...keyParams(settings), mode: 'get_cats' }),
      { method: 'GET' },
      READ_TIMEOUT_MS,
      fetchImpl,
    )
    if (
      !result.ok ||
      providerErrorText(result.payload, settings.apiKey) ||
      !isRecord(result.payload) ||
      !Array.isArray(result.payload.categories)
    )
      return null
    const known = result.payload.categories.filter((category): category is string => typeof category === 'string')
    const lower = new Set(known.map(category => category.toLowerCase()))
    return names.filter(category => !lower.has(category.toLowerCase()))
  } catch {
    return null
  }
}

export async function sabDiskSpace(
  settings: SabnzbdSettings,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<SabSpace> {
  const url = buildApiUrl(settings, { ...keyParams(settings), mode: 'queue', limit: '0' })
  const queue = readSection(
    await requestJson(url, { method: 'GET' }, READ_TIMEOUT_MS, fetchImpl),
    'queue',
    settings.apiKey,
  )
  return { incomplete_free_bytes: gbToBytes(queue.diskspace1), complete_free_bytes: gbToBytes(queue.diskspace2) }
}

export async function sabTestConnection(
  settings: SabnzbdSettings,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ version: string }> {
  const read = (params: Record<string, string>) =>
    requestJson(buildApiUrl(settings, params), { method: 'GET' }, READ_TIMEOUT_MS, fetchImpl).catch(
      (error: unknown) => {
        if (error instanceof SabnzbdRedirectError) throw error
        throw new SabnzbdError(`Could not reach SABnzbd: ${describeError(error, settings.apiKey)}`, { cause: error })
      },
    )
  // mode=version needs no API key. The targeted queue read proves full API access: an add-only NZB key answers it with
  // `API Key Incorrect`.
  const [versionRead, queueRead] = await settleAll([
    read({ mode: 'version', output: 'json' }),
    read({ ...keyParams(settings), mode: 'queue', limit: '1' }),
  ])
  const versionResult = versionRead()
  const versionText = providerErrorText(versionResult.payload, settings.apiKey)
  if (versionText) throw new SabnzbdError(`SABnzbd refused the connection: ${versionText}`)
  if (!versionResult.ok) throw new SabnzbdError(`SABnzbd version check failed (HTTP ${versionResult.status})`)
  const version = isRecord(versionResult.payload) ? text(versionResult.payload.version).trim() : ''
  if (version === '') throw new SabnzbdError('SABnzbd responded without reporting a version')

  const queueResult = queueRead()
  const keyText = providerErrorText(queueResult.payload, settings.apiKey)
  if (keyText) {
    if (isApiKeyRejection(keyText)) throw new SabnzbdError(AUTH_KEY_MESSAGE)
    throw new SabnzbdError(`SABnzbd rejected the API key check: ${keyText}`)
  }
  // With its API warnings off, SABnzbd refuses a wrong key without a word.
  if (queueResult.status === 403 && isRecord(queueResult.payload) && queueResult.payload.error === '')
    throw new SabnzbdError(AUTH_KEY_MESSAGE)
  if (!queueResult.ok) throw new SabnzbdError(`SABnzbd API key check failed (HTTP ${queueResult.status})`)
  if (!isRecord(queueResult.payload) || !isRecord(queueResult.payload.queue)) {
    throw new SabnzbdError('SABnzbd did not return a queue object for the API key check')
  }
  return { version }
}

/** The code of a connection that never opened, so that nothing was sent over it. */
function unopenedConnection(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause : undefined
  const attempts: unknown[] = cause instanceof AggregateError ? cause.errors : [cause]
  const codes = attempts.map(attempt => {
    if (!isRecord(attempt)) return undefined
    const { code, syscall } = attempt
    return syscall === 'connect' || syscall === 'getaddrinfo' || code === 'UND_ERR_CONNECT_TIMEOUT'
      ? String(code)
      : undefined
  })
  return codes.every(Boolean) ? codes[0] : undefined
}

export async function sabAddNzb(
  settings: SabnzbdSettings,
  nzb: Uint8Array,
  nzoName: string,
  category: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<string[]> {
  const form = new FormData()
  form.set('mode', 'addfile')
  form.set('name', new Blob([new Uint8Array(nzb)], { type: 'application/x-nzb+xml' }), 'download.nzb')
  form.set('nzbname', nzoName)
  form.set('cat', category)
  form.set('pp', '-1')
  const url = buildApiUrl(settings, { apikey: settings.apiKey, output: 'json' })
  requireUsableAddress(url)
  let result: JsonResult
  try {
    result = await requestJson(url, { method: 'POST', body: form }, ADD_TIMEOUT_MS, fetchImpl)
  } catch (error) {
    if (error instanceof SabnzbdRedirectError) throw error
    const unopened = unopenedConnection(error)
    if (unopened)
      throw new SabnzbdError(`Could not connect to SABnzbd, so the NZB was not sent (${unopened})`, { cause: error })
    throw new SabnzbdAmbiguousError(
      `SABnzbd NZB submission outcome unknown: ${describeError(error, settings.apiKey)}`,
      { cause: error },
    )
  }
  const accepted = isRecord(result.payload) && result.payload.status === true
  const rawIds = isRecord(result.payload) ? result.payload.nzo_ids : undefined
  const usable =
    Array.isArray(rawIds) && rawIds.length > 0 && rawIds.every(id => typeof id === 'string' && id.trim() !== '')
  if (accepted && !usable) {
    throw new SabnzbdAmbiguousError(
      'SABnzbd accepted the NZB but returned no usable nzo_ids. Check SABnzbd before retrying.',
    )
  }
  const errorText = providerErrorText(result.payload, settings.apiKey)
  if (accepted && (errorText || !result.ok)) {
    throw new SabnzbdAmbiguousError(
      `SABnzbd reported acceptance with an inconsistent response: ${errorText || `HTTP ${result.status}`}. Check SABnzbd before retrying.`,
    )
  }
  if (errorText) throw new SabnzbdError(`SABnzbd rejected the NZB submission: ${errorText}`)
  if (result.status === 413)
    throw new SabnzbdError('SABnzbd, or a proxy in front of it, refused the NZB as too large (HTTP 413)')
  if (!result.ok) throw new SabnzbdError(`SABnzbd NZB submission failed (HTTP ${result.status})`)
  if (!accepted) {
    throw new SabnzbdError('SABnzbd did not accept the NZB submission')
  }
  return [...new Set((rawIds as string[]).map(id => id.trim()))]
}

// SABnzbd answers many controls with `status: true` even when they did not take effect, so each is confirmed with a
// fresh targeted read. A confirmation read that fails never proves absence.

class SabnzbdRefusedError extends SabnzbdError {}

async function runControl(
  settings: SabnzbdSettings,
  params: Record<string, string>,
  operation: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  const url = buildApiUrl(settings, { ...keyParams(settings), ...params })
  let result: JsonResult
  try {
    result = await requestJson(url, { method: 'GET' }, READ_TIMEOUT_MS, fetchImpl)
  } catch (error) {
    throw new SabnzbdError(`SABnzbd ${operation} request failed: ${describeError(error, settings.apiKey)}`, {
      cause: error,
    })
  }
  const errorText = providerErrorText(result.payload, settings.apiKey)
  if (errorText) throw new SabnzbdError(`SABnzbd ${operation} failed: ${errorText}`)
  if (!result.ok) throw new SabnzbdError(`SABnzbd ${operation} failed (HTTP ${result.status})`)
  if (!isRecord(result.payload) || result.payload.status !== true) {
    throw new SabnzbdRefusedError(`SABnzbd ${operation} failed: SABnzbd reported the operation was not successful`)
  }
}

async function confirmedQueueJob(
  settings: SabnzbdSettings,
  nzoId: string,
  control: string,
  fetchImpl: typeof fetch,
): Promise<SabQueueJob | undefined> {
  const read = await sabQueueJobs(settings, [nzoId], fetchImpl)
  if (!read.read_complete)
    throw new SabnzbdError(`could not confirm the ${control}: SABnzbd queue state could not be read`)
  return read.jobs.find(entry => entry.nzo_id === nzoId)
}

export async function sabPauseJob(
  settings: SabnzbdSettings,
  nzoId: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<SabQueueJob> {
  await runControl(settings, { mode: 'queue', name: 'pause', value: nzoId }, 'job pause', fetchImpl)
  const job = await confirmedQueueJob(settings, nzoId, 'pause', fetchImpl)
  if (!job) throw new SabnzbdError(`could not confirm the pause: ${safeText(nzoId)} is no longer in the SABnzbd queue`)
  if (job.status !== 'Paused') {
    throw new SabnzbdError(
      `could not confirm the pause: ${safeText(nzoId)} reports status ${safeText(job.status) || 'unknown'}`,
    )
  }
  return job
}

export async function sabResumeJob(
  settings: SabnzbdSettings,
  nzoId: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<SabQueueJob> {
  await runControl(settings, { mode: 'queue', name: 'resume', value: nzoId }, 'job resume', fetchImpl)
  const job = await confirmedQueueJob(settings, nzoId, 'resume', fetchImpl)
  if (!job) throw new SabnzbdError(`could not confirm the resume: ${safeText(nzoId)} is no longer in the SABnzbd queue`)
  if (job.status === 'Paused')
    throw new SabnzbdError(`could not confirm the resume: ${safeText(nzoId)} is still paused`)
  return job
}

export interface SabDeletion {
  nzoId: string
  queue: boolean
  delFiles: boolean
}

const DELETE_CONCURRENCY = 4

async function settleBounded<T>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<RemovalOutcome[]> {
  const outcomes: RemovalOutcome[] = []
  await forEachBounded(items, limit, async (item, index) => {
    try {
      await work(item)
      outcomes[index] = { ok: true }
    } catch (error) {
      outcomes[index] = { ok: false, error }
    }
  })
  return outcomes
}

async function remainingJobs(
  settings: SabnzbdSettings,
  section: 'queue' | 'history',
  nzoIds: string[],
  fetchImpl: typeof fetch,
): Promise<{ statuses: ReadonlyMap<string, string>; error?: SabnzbdError }> {
  if (!nzoIds.length) return { statuses: new Map() }
  const read =
    section === 'queue'
      ? await sabQueueJobs(settings, nzoIds, fetchImpl)
      : await sabHistoryJobs(settings, nzoIds, fetchImpl)
  const statuses = new Map(read.jobs.map(job => [job.nzo_id, safeText(job.status) || 'unknown']))
  return read.read_complete
    ? { statuses }
    : {
        statuses,
        error: new SabnzbdError(`could not confirm the deletion: SABnzbd ${section} state could not be read`),
      }
}

/**
 * A job can finish downloading while it is being deleted. SABnzbd then goes on with it in the history, whether it
 * refused the queue delete or accepted it, so it is deleted there too, unless it is complete and may be importing.
 */
export async function sabDeleteJobs(
  settings: SabnzbdSettings,
  deletions: SabDeletion[],
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<RemovalOutcome[]> {
  const outcomes = await settleBounded(deletions, DELETE_CONCURRENCY, ({ nzoId, queue, delFiles }) =>
    queue
      ? runControl(
          settings,
          { mode: 'queue', name: 'delete', value: nzoId, del_files: delFiles ? '1' : '0' },
          'queue delete',
          fetchImpl,
        )
      : runControl(
          settings,
          { mode: 'history', name: 'delete', value: nzoId, archive: '0', del_files: delFiles ? '1' : '0' },
          'history delete',
          fetchImpl,
        ),
  )
  const answered = [...deletions.entries()].filter(([index, { queue }]) => {
    const outcome = outcomes[index]
    return outcome.ok || (queue && outcome.error instanceof SabnzbdRefusedError)
  })
  const idsOf = (entries: [number, SabDeletion][]) => entries.map(([, { nzoId }]) => nzoId)
  const inQueue = await remainingJobs(settings, 'queue', idsOf(answered.filter(([, { queue }]) => queue)), fetchImpl)
  // Read after the queue, because a job goes from there to the history.
  const inHistory = await remainingJobs(
    settings,
    'history',
    idsOf(answered.filter(([, { nzoId, queue }]) => !queue || !(inQueue.error || inQueue.statuses.has(nzoId)))),
    fetchImpl,
  )
  const moved: [number, SabDeletion][] = []
  for (const [index, deletion] of answered) {
    const { nzoId, queue } = deletion
    const fail = (error: SabnzbdError) => {
      outcomes[index] = { ok: false, error }
    }
    const unread = (queue && inQueue.error) || inHistory.error
    const queued = queue && inQueue.statuses.get(nzoId)
    const status = inHistory.statuses.get(nzoId)
    if (queued)
      fail(
        new SabnzbdError(
          `could not confirm the queue deletion: ${safeText(nzoId)} is still in the SABnzbd queue with status ${queued}`,
        ),
      )
    else if (unread) fail(unread)
    else if (!status) continue
    else if (!queue)
      fail(
        new SabnzbdError(
          `could not confirm the history deletion: ${safeText(nzoId)} is still in SABnzbd history or archive with status ${status}`,
        ),
      )
    else if (status.toLowerCase() === 'completed')
      fail(new SabnzbdError('SABnzbd finished this job before it could be removed, so it was left in its history.'))
    else moved.push([index, { ...deletion, queue: false }])
  }
  if (moved.length) {
    const deleted = await sabDeleteJobs(
      settings,
      moved.map(([, deletion]) => deletion),
      fetchImpl,
    )
    moved.forEach(([index], at) => (outcomes[index] = deleted[at]))
  }
  return outcomes
}

// Credential-free normalized identity for job ownership: scheme, lowercase
// host (with non-default port), and path with a trailing /api removed. A
// rotated key or an added trailing slash must not orphan existing jobs.
export function sabEndpointId(apiUrl: string): string {
  const { protocol, host, pathname } = new URL(apiUrl)
  return `${protocol}//${host}${pathname.replace(/\/+$/, '').replace(/\/api$/, '')}`
}
