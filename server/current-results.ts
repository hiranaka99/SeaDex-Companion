/**
 * The current results: the one owner of the scan results every reader sees. `currentResults()` is what the library
 * shows, a running scan's partial snapshot included; `committedResults()` is the last finished scan, which the sweep,
 * notifications and status tags must read instead. Returned arrays are cached and shared, so readers must not modify
 * them.
 */
import { normalizeResults } from './result-model.js'
import type { ResultItem } from './types.js'
import { existsSync } from 'node:fs'
import { fileVersion } from './file-version.js'
import { RELEASE_CHANGES_FILE, RESULTS_FILE, USER_RULES_FILE } from './paths.js'
import { readJson, writeJsonAtomic, writeJsonAtomicAsync } from './persistence.js'
import { runRevision } from './run-revision.js'
import { loadReleaseChanges, unseenReleaseChanges, type ChangeStore } from './release-changes.js'
import { applyUserRulesToResults, ignoredFlags, loadUserRules, type UserRules } from './user-rules.js'
import { isRecord, strings } from '../shared/guards.js'
import { resultGroupKey } from '../shared/ids.js'
import { linkSplitSeasons } from '../shared/split-season.js'
import { liveChanged } from './live-changes.js'
import type { IgnoreKind, ReleaseChange } from '../shared/contracts.js'

export interface ResultSettings {
  assessment?: string
  /** Signatures some results were judged under since the last scan that judged them all, other than `assessment`. */
  other_assessments?: string[]
  /** Only for mixed results. Zero names assessment, one the first of other_assessments. */
  title_assessments?: Record<string, number>
  library?: string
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
  return loadSaved()?.last_run ?? null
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
      for (const result of linkSplitSeasons(results)) scan.results.push(result)
      scan.shown = true
      revisions.bump()
    },
    results() {
      ensureRunning()
      return scanSnapshot(scan)
    },
    async commit(lastRun, settings) {
      ensureRunning()
      await saveResults({ last_run: lastRun, ...(settings ? { settings } : {}), results: scanSnapshot(scan) })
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

async function saveResults(saved: SavedResults): Promise<void> {
  const stamp = await writeJsonAtomicAsync(RESULTS_FILE, saved)
  if (stamp === null) return
  savedResults = { stamp, value: saved }
  running = null
  revisions.bump()
}

function loadSaved(): SavedResults | null {
  // Stamped before reading, so a file replaced during the read is read again next time.
  const stamp = fileVersion(RESULTS_FILE)
  if (savedResults?.stamp !== stamp) savedResults = { stamp, value: readSaved() }
  return savedResults.value
}

function readSaved(): SavedResults | null {
  const saved = readJson<unknown>(RESULTS_FILE, null)
  if (!isRecord(saved) || !Array.isArray(saved.results)) return null
  return {
    results: normalizeResults(saved.results),
    last_run: typeof saved.last_run === 'string' ? saved.last_run : null,
    ...settingsOf(saved.settings),
  }
}

function settingsOf(settings: unknown): { settings?: ResultSettings } {
  if (!isRecord(settings)) return {}
  const others = strings(settings.other_assessments)
  const titles: Record<string, number> = {}
  if (isRecord(settings.title_assessments)) {
    for (const [key, index] of Object.entries(settings.title_assessments))
      if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index <= others.length)
        titles[key] = index
  }
  return {
    settings: {
      ...(typeof settings.assessment === 'string' ? { assessment: settings.assessment } : {}),
      ...(others.length ? { other_assessments: others } : {}),
      ...(Object.keys(titles).length ? { title_assessments: titles } : {}),
      ...(typeof settings.library === 'string' ? { library: settings.library } : {}),
    },
  }
}

export function loadResultSettings(): { count: number; settings?: ResultSettings } {
  const saved = loadSaved()
  return { count: saved?.results.length ?? 0, ...(saved?.settings ? { settings: saved.settings } : {}) }
}

export function savedResultsInfo(): { results: number; last_run: string | null; valid: boolean } {
  const saved = loadSaved()
  return {
    results: saved?.results.length ?? 0,
    last_run: saved?.last_run ?? null,
    valid: saved !== null || !existsSync(RESULTS_FILE),
  }
}

export function clearResults(): number {
  const cleared = loadSaved()?.results.length ?? 0
  resultViews = new WeakMap()
  arrayViews = new WeakMap()
  running = null
  revisions.bump()
  const empty: SavedResults = { results: [], last_run: null }
  writeJsonAtomic(RESULTS_FILE, empty, true)
  savedResults = { stamp: fileVersion(RESULTS_FILE), value: empty }
  return cleared
}
