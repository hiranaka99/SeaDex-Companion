/**
 * The current results: the one owner of the scan results every reader sees, in memory and in
 * `last_results.json`.
 *
 * A scan adds each title's results while it runs and commits them when it finishes; clearing scanned data empties
 * both. Two reads answer every caller:
 *
 * - `currentResults()`: what the library shows. The running scan's snapshot, otherwise the committed results.
 * - `committedResults()`: the results of the last finished scan, as saved. The Usenet sweep, its cache retention,
 *   notifications, status tags and the next scan's comparison read these, never a scan's partial snapshot.
 *
 * Both reads apply the user's ignore rules (`excluded` on a season, `ignored` on each part record) and the unseen
 * release changes (`unseen_changes`) as they stand now. Only what readers receive says what is ignored: every result
 * committed was given by a scan's assessment or decoded by `normalizeResults`, neither of which keeps an ignore flag
 * or an unseen change, so a stored result never carries a stale ignore flag. A read is cached until
 * `resultsRevision()` changes, and the returned arrays are shared, so readers must not modify them. A result keeps its
 * read object until its own flags or unseen changes move, so a rule or review reads only the seasons it touches again.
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

/** Signatures of the settings the saved results were computed under. */
export interface ResultSettings {
  assessment?: string
  library?: string
}

/** Results as readers receive them, with the ignore rules and unseen release changes applied. */
export interface ResultsView {
  results: ResultItem[]
  /** When the committed results were computed; null before the first finished scan. */
  last_run: string | null
}

interface SavedResults {
  results: ResultItem[]
  last_run: string | null
  settings?: ResultSettings
}

/**
 * The running scan's results: the committed results it keeps, then each title's, finished as they were added.
 * `snapshot` is the copy readers were last given. Readers see the committed results until the first title is added
 * (`shown`).
 */
interface RunningScan {
  results: ResultItem[]
  snapshot: ResultItem[] | null
  shown: boolean
}
let running: RunningScan | null = null
/**
 * Moves with every title a running scan adds, and every commit, discard of shown scan results and clear, and with a
 * restart, since a scan's snapshot never reaches disk. Each bump tells the event stream the status changed.
 */
const revisions = runRevision(() => liveChanged('status'))

/**
 * The parsed results file, kept until the file changes. It can take tens of milliseconds to parse and normalize,
 * and a commit puts what it wrote here instead of reading it back.
 */
let savedResults: { stamp: string; value: SavedResults | null } | null = null

/**
 * What the results file holds besides the results themselves, and saves ahead of them: when the results were
 * computed, how many there are, and the signatures of the settings they were computed under.
 */
interface SavedHead {
  last_run: string | null
  /** How many results the file holds. */
  count: number
  settings?: ResultSettings
}

/** The head, and whether the file is missing or holds results of the saved shape. */
interface SavedMetadata extends SavedHead {
  valid: boolean
}

/**
 * What is known of one version of the results file besides its results. The head is read from the file's first
 * bytes, without parsing the results, for the status poll every few seconds; the metadata takes parsing the whole
 * file, which can be many megabytes, and answers the scanned-data settings. Each is read at most once per version of the file,
 * and a commit or clear puts what it wrote here instead of reading it back.
 */
let savedInfo: { stamp: string; head?: SavedHead; metadata?: SavedMetadata } | null = null
/** How much of the results file is read for its head; the settings signatures are well under this. */
const HEAD_BYTES = 64 * 1024
/** A result's view, with what it was read under: the rules and changes, and what they said of this result. */
interface ResultView {
  rules: UserRules
  changes: ChangeStore
  /** `ignoredFlags` of the result; null for a result no rule covers. */
  ignored: (IgnoreKind | null)[] | null
  unseen: ReleaseChange[] | undefined
  value: ResultItem
}

/**
 * Each result's view, kept while what the rules and unseen release changes say of that result stays as it was, and
 * each array's, kept while the rules and changes files are unchanged. A result keeps its view object across a
 * running scan's snapshots, so reading one copies no earlier title, and across a rule or review that does not
 * touch it, so a mutation reads one season again rather than every season.
 */
let resultViews = new WeakMap<ResultItem, ResultView>()
let arrayViews = new WeakMap<ResultItem[], { stamp: string; value: ResultItem[] }>()

/**
 * Changes whenever what the reads return may have changed: a running scan's results added to, committed or
 * discarded, the results cleared or the results file replaced, the user rules or unseen release changes written, or
 * the server restarted.
 */
export function resultsRevision(): string {
  return `${revisions.current()}:${fileVersion(RESULTS_FILE)}:${decorationStamp()}`
}

/** Changes whenever the results file is written or replaced, and with nothing else. */
export function resultsFileVersion(): string {
  return fileVersion(RESULTS_FILE)
}

/** What a result's view depends on besides the result itself. */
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

/**
 * The result as readers receive it under these rules and changes. Its earlier view is kept when they say the same
 * of it: the same flags, and the same list of unseen changes, which a review or undo leaves in place for every
 * season it does not touch.
 */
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

/** What the library shows: the running scan's snapshot, otherwise the committed results. */
export function currentResults(): ResultsView {
  const committed = loadSaved()
  return {
    results: view(running?.shown ? scanSnapshot(running) : (committed?.results ?? [])),
    last_run: committed?.last_run ?? null,
  }
}

/** The results of the last finished scan, as saved. */
export function committedResults(): ResultsView {
  const committed = loadSaved()
  return { results: view(committed?.results ?? []), last_run: committed?.last_run ?? null }
}

/** A running scan's results, from `beginScanResults`. */
export interface ScanResults {
  /**
   * Finishes one title's results as the assessment gives them (`finishResults`) and adds them; the next read shows them
   * in place of the committed results. They are already of the saved shape, so they are never decoded.
   */
  add(results: readonly ResultItem[]): void
  /** The results kept and added so far, as readers see them on their next read. */
  results(): ResultItem[]
  /** Commits the results as they are, already finished, like `commitResults`, once they are on disk. */
  commit(lastRun: string, settings?: ResultSettings): Promise<void>
}

/**
 * How many titles the last finished scan found, counted as the library counts its cards: the seasons of one anime
 * in one Sonarr or Radarr instance are one title. The results hold one entry per season, so their count is larger.
 */
export function committedTitleCount(): number {
  return new Set((loadSaved()?.results ?? []).map(resultGroupKey)).size
}

/**
 * When the committed results were computed; null before the first finished scan. It neither reads the results nor
 * applies the rules to them, so the status poll can ask for it every few seconds.
 */
export function committedLastRun(): string | null {
  return loadHead().last_run
}

/**
 * Starts a scan's results with the committed results `keep` accepts, which are decoded already and kept as they
 * are. Each title's results are finished once as they are added, never decoded, and readers get a copy only when they
 * read after a title was added, so a scan copies its growing results once per read rather than once per title. A copy
 * readers hold never changes.
 */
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

/** The copy readers get of a scan's results: the last one, unless titles were added since. */
function scanSnapshot(scan: RunningScan): ResultItem[] {
  if (scan.snapshot?.length !== scan.results.length) scan.snapshot = scan.results.slice()
  return scan.snapshot
}

/** Drops a running scan's results that will not be committed, as when the scan fails or is cancelled. */
export function discardScanResults(): void {
  if (!running) return
  const { shown } = running
  running = null
  if (shown) revisions.bump()
}

/**
 * Writes results, normalized, with the signatures of the settings they were computed under, and once they are on
 * disk makes them the current and committed results. A scan commits through `beginScanResults` instead, as its
 * results are of the saved shape already.
 */
export async function commitResults(
  results: readonly unknown[],
  lastRun: string,
  settings?: ResultSettings,
): Promise<void> {
  await saveResults({ results: normalizeResults(results), last_run: lastRun, ...(settings ? { settings } : {}) })
}

/**
 * Writes results off the event loop; until they land, readers see what they saw before. When the write fails it
 * rejects and nothing changes, and a commit that `clearResults` overtook while it was written changes nothing either.
 */
async function saveResults(saved: SavedResults): Promise<void> {
  const stamp = await writeJsonAtomicAsync(RESULTS_FILE, headFirst(saved))
  if (stamp === null) return
  savedResults = { stamp, value: saved }
  // The status poll asks for the head right after a scan; it is known here without reading the file back.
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

/** The results as the file saves them: the head first, so a reader of the head never reads the results. */
function headFirst(saved: SavedResults): JsonObject {
  return { ...headOf(saved), results: saved.results }
}

function headOf({ results, last_run, settings }: SavedResults): SavedHead {
  return { last_run, count: results.length, ...(settings ? { settings } : {}) }
}

/** What is known of the results file as it is now, emptied when the file changed. */
function currentInfo(): NonNullable<typeof savedInfo> {
  // Stamped before reading, so a file replaced during the read is read again next time.
  const stamp = fileVersion(RESULTS_FILE)
  if (savedInfo?.stamp !== stamp) savedInfo = { stamp }
  return savedInfo
}

/** The results file's head: from its metadata when known, otherwise from its first bytes, or the whole file. */
function loadHead(): SavedHead {
  const info = currentInfo()
  // A file saved before the head was, is read whole once instead.
  info.head ??= info.metadata ?? readHead() ?? metadataOf(info)
  return info.head
}

/** The results file's metadata, parsed again only after the file changed. */
function loadMetadata(): SavedMetadata {
  return metadataOf(currentInfo())
}

function metadataOf(info: NonNullable<typeof savedInfo>): SavedMetadata {
  info.metadata ??= readMetadata()
  return info.metadata
}

/** The head saved ahead of the results, or null when the file is missing or does not start with one. */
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
  // A quote inside a JSON string is escaped, so the first unescaped "results" key after a comma is the file's own.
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

/** The results file, when it holds a list of results. */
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

function settingsOf(saved: JsonObject): { settings?: ResultSettings } {
  const settings =
    saved.settings && typeof saved.settings === 'object' && !Array.isArray(saved.settings)
      ? (saved.settings as JsonObject)
      : null
  if (!settings) return {}
  return {
    settings: {
      ...(typeof settings.assessment === 'string' ? { assessment: settings.assessment } : {}),
      ...(typeof settings.library === 'string' ? { library: settings.library } : {}),
    },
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

/**
 * How many results are saved and the signatures of the settings they were computed under, read from the file's head
 * without reading the results. The head is read again only after the file changed.
 */
export function loadResultSettings(): { count: number; settings?: ResultSettings } {
  return loadHead()
}

/**
 * How many results the results file holds, when they were computed, and whether the file holds results of the
 * saved shape (a missing file does). The file is only parsed again after it changed.
 */
export function savedResultsInfo(): {
  results: number
  last_run: string | null
  valid: boolean
} {
  const { count, last_run, valid } = loadMetadata()
  return { results: count, last_run, valid }
}

/** Empties the saved and the current results, and returns how many results the file held. The scan state is the
 * caller's to reset. */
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
