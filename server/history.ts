import { fileVersion } from './file-version.js'
import { HISTORY_FILE } from './paths.js'
import { readJson, writeJsonAtomicAsync } from './persistence.js'
import { isRecord } from '../shared/guards.js'
import { seasonHistoryStatus } from '../shared/season-status.js'
import { sourceNameOf } from '../shared/arr-instances.js'
import { resultIdentity, type ScanComparison } from './scan-comparison.js'
import {
  SCAN_CHANGE_TYPES,
  type ResultItem,
  type ScanHistoryChange,
  type ScanHistoryEntry,
  type ScanTrigger,
} from '../shared/contracts.js'

const CHANGES_KEPT = 250

export interface ScanRunMetadata {
  durationSeconds?: number
  scannedTitles?: number
  sourceErrors?: Record<string, string>
  outcome?: ScanHistoryEntry['outcome']
  error?: string
}

export function buildScanHistoryEntry(
  comparison: ScanComparison,
  runAt: string,
  trigger: ScanTrigger = 'manual',
  metadata: ScanRunMetadata = {},
): ScanHistoryEntry {
  const counts: Record<string, number> = {}
  for (const { current } of comparison.seasons)
    counts[seasonHistoryStatus(current)] = (counts[seasonHistoryStatus(current)] || 0) + 1
  const changes: ScanHistoryChange[] = []
  const describe = (result: ResultItem) => ({
    library_key: result.library_key,
    key: resultIdentity(result),
    title: result.title || 'Unknown title',
    arr: sourceNameOf(result),
    season: result.season || 0,
    best_group: result.best_group || null,
  })
  const endedFirst = [
    ...comparison.seasons.filter(season => season.endedIgnores.length),
    ...comparison.seasons.filter(season => !season.endedIgnores.length),
  ]
  for (const season of endedFirst) {
    const { current: result, previous: old, releaseChanges, libraryChanges, regression } = season
    const endedIgnores = season.endedIgnores.map(({ description }) => description)
    const to = seasonHistoryStatus(result)
    if (!old) {
      const details = [...endedIgnores, ...libraryChanges]
      changes.push({ type: 'new', ...describe(result), details, from: null, to })
      continue
    }
    const from = seasonHistoryStatus(old)
    const unchanged = from === to && !releaseChanges.length
    if (unchanged && !endedIgnores.length) continue
    const type = regression
      ? 'regression'
      : from !== 'upgrade' && to === 'upgrade'
        ? 'upgrade'
        : from === 'upgrade' && to !== 'upgrade'
          ? 'resolved'
          : 'changed'
    const recorded = regression ? [regression] : releaseChanges
    const details = [
      ...endedIgnores,
      ...(recorded.length
        ? recorded.map(change => change.description)
        : type === 'resolved' || unchanged
          ? []
          : libraryChanges),
    ]
    changes.push({
      type,
      ...describe(result),
      from,
      to,
      details,
      ...(recorded.length ? { release_changes: recorded } : {}),
    })
  }
  for (const result of comparison.removed)
    changes.push({ type: 'removed', ...describe(result), details: [], from: seasonHistoryStatus(result), to: null })
  const changeCounts: ScanHistoryEntry['change_counts'] = {}
  for (const { type } of changes) changeCounts[type] = (changeCounts[type] || 0) + 1
  const byImportance = SCAN_CHANGE_TYPES.flatMap(type => changes.filter(change => change.type === type))
  const sourceErrors = metadata.sourceErrors || {}
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    run_at: runAt,
    trigger,
    duration_seconds: metadata.durationSeconds || 0,
    outcome: metadata.outcome || (Object.keys(sourceErrors).length ? 'partial' : 'success'),
    scanned_titles: metadata.scannedTitles ?? comparison.seasons.length,
    source_errors: sourceErrors,
    ...(metadata.error ? { error: metadata.error } : {}),
    counts,
    change_counts: changeCounts,
    changes: byImportance.slice(0, CHANGES_KEPT),
  }
}

const isStoredChange = (change: unknown): change is ScanHistoryChange =>
  isRecord(change) && typeof change.title === 'string' && typeof change.type === 'string'
const isStoredScan = (scan: unknown): scan is ScanHistoryEntry =>
  isRecord(scan) && typeof scan.id === 'string' && typeof scan.run_at === 'string' && Array.isArray(scan.changes)

let writes = 0

export function scanHistoryRevision(file = HISTORY_FILE): string {
  return `${writes}|${fileVersion(file)}`
}

export function loadScanHistory(file = HISTORY_FILE): ScanHistoryEntry[] {
  const stored = readJson<unknown>(file, { version: 1, scans: [] }, 'Could not read scan history')
  if (!isRecord(stored) || !Array.isArray(stored.scans)) return []
  return stored.scans
    .filter(isStoredScan)
    .slice(0, 30)
    .map(scan => ({ ...scan, changes: scan.changes.filter(isStoredChange) }))
}

export async function recordScanHistory(
  comparison: ScanComparison,
  runAt: string,
  file = HISTORY_FILE,
  trigger: ScanTrigger = 'manual',
  metadata: ScanRunMetadata = {},
): Promise<ScanHistoryEntry> {
  const entry = buildScanHistoryEntry(comparison, runAt, trigger, metadata)
  await writeJsonAtomicAsync(file, () => ({ version: 1, scans: [entry, ...loadScanHistory(file)].slice(0, 30) }), {
    pretty: true,
  })
  writes += 1
  return entry
}
