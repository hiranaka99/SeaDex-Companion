import { normalizeResults } from './result-model.js'
import type { ResultItem, JsonObject } from './types.js'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { RESULTS_FILE } from './paths.js'
import { readJson, writeJsonAtomic } from './persistence.js'
import { setState } from './scan-state.js'

/** Signatures of the settings the saved results were computed under. */
export interface ResultSettings {
  assessment?: string
  library?: string
}

/** Writes a scan's results and the signatures of the settings they were computed under. */
export function saveLastResults(
  results: ResultItem[],
  lastRun: string,
  options: { settings?: ResultSettings } = {},
): void {
  savedResults = null
  savedSettings = null
  writeJsonAtomic(RESULTS_FILE, {
    results,
    last_run: lastRun,
    ...(options.settings ? { settings: options.settings } : {}),
  })
  // The status poll asks for these right after a scan; they are known here without reading the file back.
  savedSettings = {
    stamp: resultsFileStamp(),
    value: { count: results.length, ...(options.settings ? { settings: options.settings } : {}) },
  }
}

export interface SavedResults {
  results: ResultItem[]
  last_run: string | null
  settings?: ResultSettings
}

/**
 * The parsed results file, kept until the file changes. Until a scan runs, status polls and every request that
 * reads results fall back to this file, which can take tens of milliseconds to parse and normalize. Like the scan
 * state's results, the returned value is shared and must not be modified.
 */
let savedResults: { stamp: string; value: SavedResults | null } | null = null
/** The settings signatures and result count of the results file, kept until the file changes. */
let savedSettings: { stamp: string; value: { count: number; settings?: ResultSettings } } | null = null

function resultsFileStamp(): string {
  try {
    const stat = statSync(RESULTS_FILE)
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`
  } catch {
    return ''
  }
}

export function loadLastResults(): SavedResults | null {
  // Stamped before reading, so a file replaced during the read is read again next time.
  const stamp = resultsFileStamp()
  if (savedResults?.stamp !== stamp) savedResults = { stamp, value: readLastResults() }
  return savedResults.value
}

function readLastResults(): SavedResults | null {
  const saved = readJson<JsonObject | null>(RESULTS_FILE, null)
  if (!saved || typeof saved !== 'object' || !Array.isArray(saved.results)) return null
  const settings =
    saved.settings && typeof saved.settings === 'object' && !Array.isArray(saved.settings)
      ? (saved.settings as JsonObject)
      : null
  return {
    results: normalizeResults(saved.results),
    last_run: typeof saved.last_run === 'string' ? saved.last_run : null,
    ...(settings
      ? {
          settings: {
            ...(typeof settings.assessment === 'string' ? { assessment: settings.assessment } : {}),
            ...(typeof settings.library === 'string' ? { library: settings.library } : {}),
          },
        }
      : {}),
  }
}

/**
 * The settings signatures of the saved results, without normalizing the results themselves. The file is only
 * parsed again after it changed: the answer is asked for whenever results, rules or reviewed changes move.
 */
export function loadResultSettings(): { count: number; settings?: ResultSettings } {
  const stamp = resultsFileStamp()
  if (savedSettings?.stamp !== stamp) savedSettings = { stamp, value: readResultSettings() }
  return savedSettings.value
}

function readResultSettings(): { count: number; settings?: ResultSettings } {
  const saved = readJson<JsonObject | null>(RESULTS_FILE, null)
  if (!saved || typeof saved !== 'object' || !Array.isArray(saved.results)) return { count: 0 }
  const settings =
    saved.settings && typeof saved.settings === 'object' && !Array.isArray(saved.settings)
      ? (saved.settings as JsonObject)
      : null
  return {
    count: saved.results.length,
    ...(settings
      ? {
          settings: {
            ...(typeof settings.assessment === 'string' ? { assessment: settings.assessment } : {}),
            ...(typeof settings.library === 'string' ? { library: settings.library } : {}),
          },
        }
      : {}),
  }
}

export function savedResultsInfo(resultsFile = RESULTS_FILE): {
  results: number
  last_run: string | null
  valid: boolean
} {
  let saved: JsonObject | null = null
  const resultsExists = existsSync(resultsFile)
  let resultsValid = true
  try {
    if (resultsExists) saved = JSON.parse(readFileSync(resultsFile, 'utf8')) as JsonObject
  } catch {
    resultsValid = false
  }
  const resultsShapeValid =
    !resultsExists ||
    (saved !== null &&
      typeof saved === 'object' &&
      Array.isArray(saved.results) &&
      (saved.last_run == null || typeof saved.last_run === 'string'))
  return {
    results: Array.isArray(saved?.results) ? saved.results.length : 0,
    last_run: typeof saved?.last_run === 'string' ? saved.last_run : null,
    valid: resultsValid && resultsShapeValid,
  }
}

export function clearSavedResults(resultsFile = RESULTS_FILE): number {
  const info = savedResultsInfo(resultsFile)
  savedResults = null
  savedSettings = null
  writeJsonAtomic(resultsFile, { results: [], last_run: null }, true)
  setState({ progress: 0, total: 0, message: 'Idle', results: [], error: null, last_run: null })
  return info.results
}
