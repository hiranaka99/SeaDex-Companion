/**
 * The current results: the one owner of the scan results every reader sees, in memory and in
 * `last_results.json`.
 *
 * A scan publishes its growing snapshot while it runs and commits its results when it finishes; clearing
 * scanned data empties both. Two reads answer every caller:
 *
 * - `currentResults()`: what the library shows. The running scan's snapshot, otherwise the committed results.
 * - `committedResults()`: the results of the last finished scan, as saved. The Usenet sweep, its cache retention,
 *   notifications, status tags and the next scan's comparison read these, never a scan's partial snapshot.
 *
 * Both reads apply the user's ignore rules (`excluded` on a season, `ignored` on each part record) and the unseen
 * release changes (`unseen_changes`) as they stand now. Only what readers receive says what is ignored: a commit
 * passes the results through `normalizeResults`, which keeps no ignore flag and no unseen change, so a stored result
 * never carries a stale ignore flag. A read is cached until `resultsRevision()` changes, and the returned arrays are shared, so readers must
 * not modify them. A result keeps its read object until its own flags or unseen changes move, so a rule or review
 * reads only the seasons it touches again.
 */
import { normalizeResults } from './result-model.js'
import type { ResultItem, JsonObject } from './types.js'
import { closeSync, existsSync, openSync, readFileSync, readSync } from 'node:fs'
import { fileVersion } from './file-version.js'
import { RELEASE_CHANGES_FILE, RESULTS_FILE, USER_RULES_FILE } from './paths.js'
import { readJson, writeJsonAtomic, writeJsonAtomicAsync } from './persistence.js'
import { runRevision } from './run-revision.js'
import { loadReleaseChanges, unseenReleaseChanges, type ChangeStore } from './release-changes.js'
import { applyUserRulesToResults, ignoredFlags, loadUserRules, type UserRules } from './user-rules.js'
import { isRecord } from '../shared/guards.js'
import type { ReleaseChange } from '../shared/contracts.js'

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

/** The running scan's snapshot, or null when readers see the committed results. */
let published: ResultItem[] | null = null
/** Moves with every publish, commit, discard and clear, and with a restart, since a scan's snapshot never reaches disk. */
const revisions = runRevision()

/**
 * The parsed results file, kept until the file changes. It can take tens of milliseconds to parse and normalize,
 * and a commit puts what it wrote here instead of reading it back.
 */
let savedResults: { stamp: string; value: SavedResults | null } | null = null
/** What the results file holds besides the results themselves. */
interface SavedMetadata {
  /** How many results the file holds. */
  count: number
  last_run: string | null
  /** Whether the file is missing or holds results of the saved shape. */
  valid: boolean
  settings?: ResultSettings
}

/**
 * The results file's metadata, kept until the file changes. Configuration and the status poll ask for it often, and
 * the file can be many megabytes: it is parsed again only after it changed, and a commit or clear puts what it wrote
 * here instead of reading it back.
 */
let savedMetadata: { stamp: string; value: SavedMetadata } | null = null

/** What the status poll needs of the results file: when the results were computed, how many, and their settings. */
interface SavedHead {
  count: number
  last_run: string | null
  settings?: ResultSettings
}

/**
 * The results file's head, kept until the file changes. The file saves it ahead of the results, so it is read from
 * the file's first bytes without parsing the results; a file saved before the head was, is read whole once instead.
 */
let savedHead: { stamp: string; value: SavedHead } | null = null
/** How much of the results file is read for its head; the settings signatures are well under this. */
const HEAD_BYTES = 64 * 1024
/** A result's view, with what it was read under: the rules and changes, and what they said of this result. */
interface ResultView {
  rules: UserRules
  changes: ChangeStore
  /** `ignoredFlags` of the result; null for a result no rule covers. */
  ignored: boolean[] | null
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
 * Changes whenever what the reads return may have changed: results published, committed, discarded or cleared,
 * the results file replaced, the user rules or unseen release changes written, or the server restarted.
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

function sameFlags(a: boolean[] | null, b: boolean[] | null): boolean {
  return a === b || (!!a && !!b && a.length === b.length && a.every((flag, index) => flag === b[index]))
}

/** What the library shows: the running scan's snapshot, otherwise the committed results. */
export function currentResults(): ResultsView {
  const committed = loadSaved()
  return {
    results: view(published ?? committed?.results ?? []),
    last_run: committed?.last_run ?? null,
  }
}

/** The results of the last finished scan, as saved. */
export function committedResults(): ResultsView {
  const committed = loadSaved()
  return { results: view(committed?.results ?? []), last_run: committed?.last_run ?? null }
}

/**
 * When the committed results were computed; null before the first finished scan. It neither reads the results nor
 * applies the rules to them, so the status poll can ask for it every few seconds.
 */
export function committedLastRun(): string | null {
  return loadHead().last_run
}

/**
 * Shows a running scan's snapshot in place of the committed results. The snapshot must have passed through
 * `normalizeResults`, which the scan does once per title rather than for the whole snapshot each time, and a
 * published array must never change afterwards: publish a new one instead.
 */
export function publishResults(snapshot: ResultItem[]): void {
  published = snapshot
  revisions.bump()
}

/** Drops a snapshot that will not be committed, as when a scan fails or is cancelled. */
export function discardPublishedResults(): void {
  if (!published) return
  published = null
  revisions.bump()
}

/**
 * Writes a finished scan's results, normalized, with the signatures of the settings they were computed under, and
 * once they are on disk makes them the current and committed results. The file is written off the event loop;
 * until it lands, readers see what they saw before. When the write fails it rejects and nothing changes, and a
 * commit that `clearResults` overtook while it was written changes nothing either.
 */
export async function commitResults(
  results: readonly unknown[],
  lastRun: string,
  settings?: ResultSettings,
): Promise<void> {
  const saved: SavedResults = {
    results: normalizeResults(results),
    last_run: lastRun,
    ...(settings ? { settings } : {}),
  }
  const stamp = await writeJsonAtomicAsync(RESULTS_FILE, headFirst(saved))
  if (stamp === null) return
  savedResults = { stamp, value: saved }
  savedHead = { stamp, value: { count: saved.results.length, last_run: lastRun, ...(settings ? { settings } : {}) } }
  // The status poll asks for these right after a scan; they are known here without reading the file back.
  savedMetadata = {
    stamp,
    value: { count: saved.results.length, last_run: lastRun, valid: true, ...(settings ? { settings } : {}) },
  }
  published = null
  revisions.bump()
}

function loadSaved(): SavedResults | null {
  // Stamped before reading, so a file replaced during the read is read again next time.
  const stamp = fileVersion(RESULTS_FILE)
  if (savedResults?.stamp !== stamp) savedResults = { stamp, value: readSaved() }
  return savedResults.value
}

/** The results as the file saves them: the head first, so a reader of the head never reads the results. */
function headFirst({ results, last_run, settings }: SavedResults): JsonObject {
  return { last_run, count: results.length, ...(settings ? { settings } : {}), results }
}

/** The results file's head, read again only after the file changed. */
function loadHead(): SavedHead {
  // Stamped before reading, so a file replaced during the read is read again next time.
  const stamp = fileVersion(RESULTS_FILE)
  if (savedHead?.stamp !== stamp) savedHead = { stamp, value: readHead() ?? headOf(loadMetadata()) }
  return savedHead.value
}

function headOf({ count, last_run, settings }: SavedMetadata): SavedHead {
  return { count, last_run, ...(settings ? { settings } : {}) }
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
  const results = /,s*"results"s*:/.exec(text)
  if (!results) return null
  let head: unknown
  try {
    head = JSON.parse(`${text.slice(0, results.index)}}`)
  } catch {
    return null
  }
  if (!isRecord(head) || !Number.isInteger(head.count) || (head.last_run !== null && typeof head.last_run !== 'string'))
    return null
  return { count: head.count as number, last_run: head.last_run, ...settingsOf(head) }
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

/** The results file's metadata, parsed again only after the file changed. */
function loadMetadata(): SavedMetadata {
  // Stamped before reading, so a file replaced during the read is read again next time.
  const stamp = fileVersion(RESULTS_FILE)
  if (savedMetadata?.stamp !== stamp) savedMetadata = { stamp, value: readMetadata() }
  return savedMetadata.value
}

function readMetadata(): SavedMetadata {
  if (!existsSync(RESULTS_FILE)) return { count: 0, last_run: null, valid: true }
  let saved: unknown
  try {
    saved = JSON.parse(readFileSync(RESULTS_FILE, 'utf8'))
  } catch {
    return { count: 0, last_run: null, valid: false }
  }
  if (!isRecord(saved) || !Array.isArray(saved.results)) return { count: 0, last_run: null, valid: false }
  return {
    count: saved.results.length,
    last_run: typeof saved.last_run === 'string' ? saved.last_run : null,
    valid: saved.last_run == null || typeof saved.last_run === 'string',
    ...settingsOf(saved),
  }
}

/**
 * How many results are saved and the signatures of the settings they were computed under, read from the file's head
 * without reading the results. The head is read again only after the file changed.
 */
export function loadResultSettings(): { count: number; settings?: ResultSettings } {
  const { count, settings } = loadHead()
  return { count, ...(settings ? { settings } : {}) }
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
  published = null
  revisions.bump()
  writeJsonAtomic(RESULTS_FILE, headFirst({ results: [], last_run: null }), true)
  const stamp = fileVersion(RESULTS_FILE)
  savedMetadata = { stamp, value: { count: 0, last_run: null, valid: true } }
  savedHead = { stamp, value: { count: 0, last_run: null } }
  return cleared
}
