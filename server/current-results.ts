/**
 * The current results: the one owner of the scan results every reader sees. `currentResults()` is what the library
 * shows, a running scan's partial snapshot included; `committedResults()` is the last finished scan, which the sweep,
 * notifications and status tags must read instead. Returned arrays are cached and shared, so readers must not modify
 * them.
 */
import { finishResults, normalizeResults } from './result-model.js'
import type { ResultItem, JsonObject } from './types.js'
import { closeSync, existsSync, openSync, readFileSync, readSync } from 'node:fs'
import { fileVersion } from './file-version.js'
import { RELEASE_CHANGES_FILE, RESULTS_FILE, USER_RULES_FILE } from './paths.js'
import { readJson, writeJsonAtomic, writeJsonAtomicAsync } from './persistence.js'
import { runRevision } from './run-revision.js'
import { loadReleaseChanges, unseenReleaseChanges, type ChangeStore } from './release-changes.js'
import { applyUserRulesToResults, ignoredFlags, loadUserRules, type UserRules } from './user-rules.js'
import { isRecord } from '../shared/guards.js'
import { resultGroupKey } from '../shared/ids.js'
import { liveChanged } from './live-changes.js'
import type { IgnoreKind, ReleaseChange } from '../shared/contracts.js'

export interface JudgedSettings {
  assessment?: string
  library?: string
}

/** `kept` holds, by instance ID, the earlier settings of the results a full scan kept as it could not reach them. */
export interface ResultSettings extends JudgedSettings {
  kept?: Record<string, JudgedSettings>
}

export interface ResultsView {
  results: ResultItem[]
  last_run: string | null
}

interface SavedResults {
  results: ResultItem[]
  last_run: string | null
  settings?: ResultSettings
}

interface RunningScan {
  results: ResultItem[]
  snapshot: ResultItem[] | null
  shown: boolean
}
let running: RunningScan | null = null
const revisions = runRevision(() => liveChanged('status'))

let savedResults: { stamp: string; value: SavedResults | null } | null = null

interface SavedHead {
  last_run: string | null
  count: number
  settings?: ResultSettings
}

interface SavedMetadata extends SavedHead {
  valid: boolean
}

let savedInfo: { stamp: string; head?: SavedHead; metadata?: SavedMetadata } | null = null
const HEAD_BYTES = 64 * 1024
interface ResultView {
  rules: UserRules
  changes: ChangeStore
  ignored: (IgnoreKind | null)[] | null
  unseen: ReleaseChange[] | undefined
  value: ResultItem
}

let resultViews = new WeakMap<ResultItem, ResultView>()
let arrayViews = new WeakMap<ResultItem[], { stamp: string; value: ResultItem[] }>()

export function resultsRevision(): string {
  return `${revisions.current()}:${fileVersion(RESULTS_FILE)}:${decorationStamp()}`
}

export function resultsFileVersion(): string {
  return fileVersion(RESULTS_FILE)
}

const decorationStamp = (): string => `${fileVersion(USER_RULES_FILE)}:${fileVersion(RELEASE_CHANGES_FILE)}`

function view(results: ResultItem[]): ResultItem[] {
  const stamp = decorationStamp()
  const cached = arrayViews.get(results)
  if (cached?.stamp === stamp) return cached.value
  const rules = loadUserRules()
  const changes = loadReleaseChanges()
  const value = results.map(result => resultView(result, rules, changes))
  arrayViews.set(results, { stamp, value })
  return value
}

function resultView(result: ResultItem, rules: UserRules, changes: ChangeStore): ResultItem {
  const kept = resultViews.get(result)
  if (kept?.rules === rules && kept.changes === changes) return kept.value
  const ignored = ignoredFlags(result, rules)
  const unseen = unseenReleaseChanges(changes, result)
  if (kept && sameFlags(kept.ignored, ignored) && kept.unseen === unseen) {
    kept.rules = rules
    kept.changes = changes
    return kept.value
  }
  const [value] = applyUserRulesToResults([{ ...result, unseen_changes: unseen || [] }], rules)
  resultViews.set(result, { rules, changes, ignored, unseen, value })
  return value
}

function sameFlags(a: (IgnoreKind | null)[] | null, b: (IgnoreKind | null)[] | null): boolean {
  return a === b || (!!a && !!b && a.length === b.length && a.every((flag, index) => flag === b[index]))
}

export function currentResults(): ResultsView {
  const committed = loadSaved()
  return {
    results: view(running?.shown ? scanSnapshot(running) : (committed?.results ?? [])),
    last_run: committed?.last_run ?? null,
  }
}

export function committedResults(): ResultsView {
  const committed = loadSaved()
  return { results: view(committed?.results ?? []), last_run: committed?.last_run ?? null }
}

export interface ScanResults {
  add(results: readonly ResultItem[]): void
  results(): ResultItem[]
  commit(lastRun: string, settings?: ResultSettings): Promise<void>
}

export function committedTitleCount(): number {
  return new Set((loadSaved()?.results ?? []).map(resultGroupKey)).size
}

export function committedLastRun(): string | null {
  return loadHead().last_run
}

export function beginScanResults(keep: (result: ResultItem) => boolean): ScanResults {
  discardScanResults()
  const scan: RunningScan = { results: (loadSaved()?.results ?? []).filter(keep), snapshot: null, shown: false }
  running = scan
  const ensureRunning = () => {
    if (running !== scan) throw new Error('These scan results were committed or discarded')
  }
  return {
    add(results) {
      ensureRunning()
      for (const result of finishResults(results)) scan.results.push(result)
      scan.shown = true
      revisions.bump()
    },
    results() {
      ensureRunning()
      return scanSnapshot(scan)
    },
    async commit(lastRun, settings) {
      ensureRunning()
      await saveResults({ results: scanSnapshot(scan), last_run: lastRun, ...(settings ? { settings } : {}) })
    },
  }
}

function scanSnapshot(scan: RunningScan): ResultItem[] {
  if (scan.snapshot?.length !== scan.results.length) scan.snapshot = scan.results.slice()
  return scan.snapshot
}

export function discardScanResults(): void {
  if (!running) return
  const { shown } = running
  running = null
  if (shown) revisions.bump()
}

export async function commitResults(
  results: readonly unknown[],
  lastRun: string,
  settings?: ResultSettings,
): Promise<void> {
  await saveResults({ results: normalizeResults(results), last_run: lastRun, ...(settings ? { settings } : {}) })
}

async function saveResults(saved: SavedResults): Promise<void> {
  const stamp = await writeJsonAtomicAsync(RESULTS_FILE, headFirst(saved))
  if (stamp === null) return
  savedResults = { stamp, value: saved }
  savedInfo = { stamp, metadata: { ...headOf(saved), valid: true } }
  running = null
  revisions.bump()
}

function loadSaved(): SavedResults | null {
  // Stamped before reading, so a file replaced during the read is read again next time.
  const stamp = fileVersion(RESULTS_FILE)
  if (savedResults?.stamp !== stamp) savedResults = { stamp, value: readSaved() }
  return savedResults.value
}

function headFirst(saved: SavedResults): JsonObject {
  return { ...headOf(saved), results: saved.results }
}

function headOf({ results, last_run, settings }: SavedResults): SavedHead {
  return { last_run, count: results.length, ...(settings ? { settings } : {}) }
}

function currentInfo(): NonNullable<typeof savedInfo> {
  // Stamped before reading, so a file replaced during the read is read again next time.
  const stamp = fileVersion(RESULTS_FILE)
  if (savedInfo?.stamp !== stamp) savedInfo = { stamp }
  return savedInfo
}

function loadHead(): SavedHead {
  const info = currentInfo()
  info.head ??= info.metadata ?? readHead() ?? metadataOf(info)
  return info.head
}

function loadMetadata(): SavedMetadata {
  return metadataOf(currentInfo())
}

function metadataOf(info: NonNullable<typeof savedInfo>): SavedMetadata {
  info.metadata ??= readMetadata()
  return info.metadata
}

function readHead(): SavedHead | null {
  let text: string
  try {
    const descriptor = openSync(RESULTS_FILE, 'r')
    try {
      const buffer = Buffer.alloc(HEAD_BYTES)
      text = buffer.toString('utf8', 0, readSync(descriptor, buffer, 0, HEAD_BYTES, 0))
    } finally {
      closeSync(descriptor)
    }
  } catch {
    return null
  }
  const results = /,\s*"results"\s*:/.exec(text)
  if (!results) return null
  let head: unknown
  try {
    head = JSON.parse(`${text.slice(0, results.index)}}`)
  } catch {
    return null
  }
  if (!isRecord(head) || !Number.isInteger(head.count) || (head.last_run !== null && typeof head.last_run !== 'string'))
    return null
  return { last_run: head.last_run, count: head.count as number, ...settingsOf(head) }
}

function readFile(): (JsonObject & { results: unknown[] }) | null {
  const saved = readJson<unknown>(RESULTS_FILE, null)
  return isRecord(saved) && Array.isArray(saved.results) ? (saved as JsonObject & { results: unknown[] }) : null
}

function readSaved(): SavedResults | null {
  const saved = readFile()
  if (!saved) return null
  return {
    results: normalizeResults(saved.results),
    last_run: typeof saved.last_run === 'string' ? saved.last_run : null,
    ...settingsOf(saved),
  }
}

function settingsOf({ settings }: JsonObject): { settings?: ResultSettings } {
  if (!isRecord(settings)) return {}
  const kept = isRecord(settings.kept)
    ? Object.entries(settings.kept).flatMap(([id, judged]) => (isRecord(judged) ? [[id, judgedOf(judged)]] : []))
    : []
  return { settings: { ...judgedOf(settings), ...(kept.length ? { kept: Object.fromEntries(kept) } : {}) } }
}

function judgedOf(settings: JsonObject): JudgedSettings {
  return {
    ...(typeof settings.assessment === 'string' ? { assessment: settings.assessment } : {}),
    ...(typeof settings.library === 'string' ? { library: settings.library } : {}),
  }
}

function readMetadata(): SavedMetadata {
  if (!existsSync(RESULTS_FILE)) return { last_run: null, count: 0, valid: true }
  let saved: unknown
  try {
    saved = JSON.parse(readFileSync(RESULTS_FILE, 'utf8'))
  } catch {
    return { last_run: null, count: 0, valid: false }
  }
  if (!isRecord(saved) || !Array.isArray(saved.results)) return { last_run: null, count: 0, valid: false }
  return {
    last_run: typeof saved.last_run === 'string' ? saved.last_run : null,
    count: saved.results.length,
    valid: saved.last_run == null || typeof saved.last_run === 'string',
    ...settingsOf(saved),
  }
}

export function loadResultSettings(): { count: number; settings?: ResultSettings } {
  return loadHead()
}

export function savedResultsInfo(): {
  results: number
  last_run: string | null
  valid: boolean
} {
  const { count, last_run, valid } = loadMetadata()
  return { results: count, last_run, valid }
}

export function clearResults(): number {
  const cleared = loadMetadata().count
  savedResults = null
  resultViews = new WeakMap()
  arrayViews = new WeakMap()
  running = null
  revisions.bump()
  const empty: SavedResults = { results: [], last_run: null }
  writeJsonAtomic(RESULTS_FILE, headFirst(empty), true)
  savedInfo = { stamp: fileVersion(RESULTS_FILE), metadata: { ...headOf(empty), valid: true } }
  return cleared
}
