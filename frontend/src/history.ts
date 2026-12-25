import {
  SCAN_CHANGE_TYPES,
  type ScanChangeType,
  type ScanHistoryChange,
  type ScanHistoryEntry,
} from '../../shared/contracts.js'
import type { ResultItem } from './types.js'
import { sourceNameOf } from '../../shared/arr-instances.js'
import { formatLocaleDateTime, parseTimestamp } from '../../shared/datetime-format.js'
import { NEWLY_ADDED } from '../../shared/release-changes.js'
import {
  savedHistoryStatus,
  seasonHistoryStatus,
  seasonStatus,
  STATUS_LABEL,
  upgradeWanted,
} from '../../shared/season-status.js'
import { groupsNamed, presentReleaseChange, releaseChangeDetail, type ChangePresentation } from './release-changes.js'

const CHANGE_TYPE_NAMES: Record<ScanChangeType, string> = {
  regression: 'No longer best',
  upgrade: 'Upgrade available',
  resolved: 'Resolved',
  changed: 'Updated',
  new: 'Added',
  removed: 'Removed',
}
export const changeTypeLabel: Record<string, string> = Object.fromEntries(
  SCAN_CHANGE_TYPES.map(type => [type, CHANGE_TYPE_NAMES[type]]),
)

const CHANGE_TYPE_RANK = new Map<string, number>(SCAN_CHANGE_TYPES.map((type, index) => [type, index]))
const changeRank = (type: string) => CHANGE_TYPE_RANK.get(type) ?? SCAN_CHANGE_TYPES.length

type ChangeCounts = NonNullable<ScanHistoryEntry['change_counts']>
type ChangeSummary = Array<{ type: string; count: number; label: string }>

function countChanges(changes: ScanHistoryChange[]): ChangeCounts {
  const counts: ChangeCounts = {}
  for (const { type } of changes) counts[type] = (counts[type] ?? 0) + 1
  return counts
}

const summarizeCounts = (counts: ChangeCounts): ChangeSummary =>
  SCAN_CHANGE_TYPES.flatMap(type => {
    const count = counts[type]
    return count ? [{ type, count, label: CHANGE_TYPE_NAMES[type].toLowerCase() }] : []
  })

export const summarizeChanges = (changes: ScanHistoryChange[]): ChangeSummary => summarizeCounts(countChanges(changes))

const scanChangeCounts = (scan: ScanHistoryEntry): ChangeCounts => scan.change_counts ?? countChanges(scan.changes)

export const summarizeScan = (scan: ScanHistoryEntry): ChangeSummary => summarizeCounts(scanChangeCounts(scan))

export const scanChangeTotal = (scan: ScanHistoryEntry): number =>
  Object.values(scanChangeCounts(scan)).reduce((sum, count) => sum + count, 0)

export const onlyUpdates = (scan: ScanHistoryEntry): boolean =>
  scanChangeTotal(scan) === (scanChangeCounts(scan).changed ?? 0)

export function pluralize(count: number, singular: string, plural = singular + 's'): string {
  return `${count.toLocaleString()} ${count === 1 ? singular : plural}`
}

export type HistoryRow =
  | { kind: 'change'; change: ScanHistoryChange }
  | { kind: 'group'; type: 'new' | 'removed'; changes: ScanHistoryChange[] }

export const historyRowType = (row: HistoryRow): string => (row.kind === 'group' ? row.type : row.change.type)

const isBareLibraryChange = (change: ScanHistoryChange) =>
  (change.type === 'new' || change.type === 'removed') &&
  !change.release_changes?.length &&
  !change.details?.some(detail => detail.trim() && detail !== NEWLY_ADDED)

export function groupChanges(changes: ScanHistoryChange[], threshold = 5): HistoryRow[] {
  const ordered = changes
    .map((change, index) => ({ change, index, rank: changeRank(change.type) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(entry => entry.change)
  const bareOf = { new: [] as ScanHistoryChange[], removed: [] as ScanHistoryChange[] }
  for (const change of ordered)
    if ((change.type === 'new' || change.type === 'removed') && isBareLibraryChange(change))
      bareOf[change.type].push(change)
  const groupOf = new Map<ScanHistoryChange, Extract<HistoryRow, { kind: 'group' }>>()
  for (const type of ['new', 'removed'] as const) {
    const bare = bareOf[type]
    if (bare.length < threshold) continue
    const group = { kind: 'group' as const, type, changes: bare }
    for (const change of bare) groupOf.set(change, group)
  }
  const rows: HistoryRow[] = []
  const placed = new Set<unknown>()
  for (const change of ordered) {
    const group = groupOf.get(change)
    if (!group) rows.push({ kind: 'change', change })
    else if (!placed.has(group)) {
      placed.add(group)
      rows.push(group)
    }
  }
  return rows
}

export function sectionRows(rows: HistoryRow[]): Array<{ type: string; rows: HistoryRow[] }> {
  const sections: Array<{ type: string; rows: HistoryRow[] }> = []
  for (const row of rows) {
    const type = historyRowType(row)
    const last = sections[sections.length - 1]
    if (last?.type === type) last.rows.push(row)
    else sections.push({ type, rows: [row] })
  }
  return sections
}

export const HISTORY_ROW_PAGE = 40

export function summaryJumpLimit(rows: HistoryRow[], type: string, limit: number, page = HISTORY_ROW_PAGE): number {
  const start = rows.findIndex(row => historyRowType(row) === type)
  if (start < 0 || start < limit) return limit
  return Math.max(limit, Math.min(rows.length, start + page))
}

export function historyQueryMatcher(query: string): ((change: ScanHistoryChange) => boolean) | null {
  const text = query.trim().toLowerCase()
  if (!text) return null
  const season = /^(?:s|season\s*)(\d{1,3})$/.exec(text)
  if (season) {
    const number = Number(season[1])
    return change => change.season === number
  }
  const matches = (name: string) => name.toLowerCase().includes(text)
  return change =>
    matches(change.title) ||
    matches(change.best_group || '') ||
    Boolean(change.details?.some(detail => matches(detail) && groupsNamed(detail).some(matches)))
}

const lookupKey = (...parts: Array<string | number | null | undefined>) => parts.map(String).join('\u0000')

export function currentResultLookup(results: ResultItem[]): (change: ScanHistoryChange) => ResultItem | undefined {
  const byKey = new Map<string, ResultItem>()
  const byTitle = new Map<string, ResultItem>()
  const byLibrary = new Map<string, ResultItem>()
  for (const result of results) {
    const identity = lookupKey(sourceNameOf(result), result.title, result.season)
    if (result.library_key) byLibrary.set(lookupKey(result.library_key, result.season), result)
    if (!byKey.has(result.key)) byKey.set(result.key, result)
    if (!byTitle.has(identity)) byTitle.set(identity, result)
  }
  return change =>
    byKey.get(change.key) ||
    (change.library_key ? byLibrary.get(lookupKey(change.library_key, change.season)) : undefined) ||
    byTitle.get(lookupKey(change.arr, change.title, change.season))
}

export function scanTimes(
  runAt: string,
  now = new Date(),
): { dayKey: string; dayLabel: string; time: string; age: string | null } {
  const date = parseTimestamp(runAt)
  if (!date) return { dayKey: 'unknown', dayLabel: 'Earlier', time: runAt, age: null }
  const startOfDay = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000)
  const dayLabel =
    days === 0
      ? 'Today'
      : days === 1
        ? 'Yesterday'
        : formatLocaleDateTime(date, {
            weekday: 'short',
            day: 'numeric',
            month: 'short',
            ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
          })
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000)
  const age =
    days !== 0 || minutes < 0
      ? null
      : minutes < 1
        ? 'just now'
        : minutes < 60
          ? `${minutes} min ago`
          : `${Math.floor(minutes / 60)} h ago`
  return {
    dayKey: `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`,
    dayLabel,
    time: formatLocaleDateTime(date, { hour: '2-digit', minute: '2-digit' }),
    age,
  }
}

function savedStatus(saved: string): { kind: string; label: string } {
  const kind = savedHistoryStatus(saved)
  return kind ? { kind, label: STATUS_LABEL[kind] } : { kind: saved, label: saved }
}

export function scanStatusTotals(
  counts: Record<string, number>,
): Array<{ kind: string; count: number; label: string }> {
  const totals = new Map<string, { kind: string; count: number; label: string }>()
  for (const [saved, count] of Object.entries(counts)) {
    if (count <= 0) continue
    const { kind, label } = savedStatus(saved)
    const total = totals.get(kind)
    if (total) total.count += count
    else totals.set(kind, { kind, count, label })
  }
  return [...totals.values()]
}

export interface HistoryStatus {
  from: string | null
  fromLabel: string | null
  to: string
  toLabel: string
  changed: boolean
}

export function historyStatus(change: ScanHistoryChange): HistoryStatus | null {
  const { from, to } = change
  if (change.type === 'removed' || !to) return null
  const before = from ? savedStatus(from) : null
  const after = savedStatus(to)
  const changed = !!before && before.kind !== after.kind
  return {
    from: changed ? from : null,
    fromLabel: changed && before ? before.label : null,
    to: after.kind,
    toLabel: after.label,
    changed: changed || !from,
  }
}

export function historyStatusText(change: ScanHistoryChange): string | null {
  const status = historyStatus(change)
  if (!status) return null
  if (status.fromLabel) return `${status.fromLabel} → ${status.toLabel}`
  return status.changed ? status.toLabel : `${status.toLabel} · unchanged`
}

export function historyDetails(change: ScanHistoryChange): ChangePresentation[] {
  const releaseChanges = change.release_changes || []
  const described = new Set(releaseChanges.map(({ description }) => description))
  const details = change.details?.filter(detail => detail.trim() && !described.has(detail)) || []
  const shown = [...details.map(releaseChangeDetail), ...releaseChanges.map(presentReleaseChange)]
  if (shown.length) return shown
  if ((change.type === 'upgrade' || change.type === 'regression') && change.best_group)
    return [{ summary: 'Upgrade to', release: change.best_group }]
  if (change.type === 'changed' && change.from === change.to)
    return [{ summary: 'Release recommendation updated', ...(change.best_group ? { release: change.best_group } : {}) }]
  return []
}

export interface VisitDigest {
  scope: 'since-visit' | 'latest'
  scans: ScanHistoryEntry[]
  upgrades: ScanHistoryChange[]
  resolved: ScanHistoryChange[]
  attention: ScanHistoryEntry[]
  other: Array<{ type: string; count: number; label: string }>
}

const scanNeedsAttention = (scan: ScanHistoryEntry) =>
  Boolean(scan.error && scan.outcome !== 'cancelled') ||
  scan.outcome === 'failed' ||
  scan.outcome === 'partial' ||
  Object.keys(scan.source_errors || {}).length > 0

export function visitDigest(
  scans: ScanHistoryEntry[],
  seenId: string | null,
  currentResult?: (change: ScanHistoryChange) => ResultItem | undefined,
): VisitDigest | null {
  if (!scans.length) return null
  const seenIndex = seenId ? scans.findIndex(scan => scan.id === seenId) : -1
  const scope = seenId && seenIndex !== 0 ? 'since-visit' : 'latest'
  const window = scope === 'latest' ? scans.slice(0, 1) : seenIndex > 0 ? scans.slice(0, seenIndex) : scans
  const byTitle = new Map<string, { latest: ScanHistoryChange; types: Set<string> }>()
  for (const scan of window)
    for (const change of scan.changes) {
      const key = change.key + ':' + change.season
      const entry = byTitle.get(key)
      if (entry) entry.types.add(change.type)
      else byTitle.set(key, { latest: change, types: new Set([change.type]) })
    }
  const upgrades: ScanHistoryChange[] = []
  const resolved: ScanHistoryChange[] = []
  const rest: ScanHistoryChange[] = []
  for (const { latest, types } of byTitle.values()) {
    if (latest.to === 'upgrade' && (types.has('upgrade') || types.has('regression'))) upgrades.push(latest)
    else if (latest.to === 'best' && types.has('resolved')) resolved.push(latest)
    else rest.push(latest)
  }
  const stillTrue = (change: ScanHistoryChange) => {
    if (!currentResult) return true
    const result = currentResult(change)
    return Boolean(result && change.to && seasonHistoryStatus(result) === savedHistoryStatus(change.to))
  }
  const stillWanted = (change: ScanHistoryChange) => {
    const result = currentResult?.(change)
    return !result || upgradeWanted(seasonStatus(result))
  }
  const other = countChanges(rest)
  for (const scan of window) {
    const found = scanChangeCounts(scan)
    const listed = countChanges(scan.changes)
    for (const type of SCAN_CHANGE_TYPES) other[type] = (other[type] ?? 0) + (found[type] ?? 0) - (listed[type] ?? 0)
  }
  return {
    scope,
    scans: window,
    upgrades: upgrades.filter(change => stillTrue(change) && stillWanted(change)),
    resolved: resolved.filter(stillTrue),
    attention: window.filter(scanNeedsAttention),
    other: summarizeCounts(other),
  }
}

export const upgradeSeasonCount = (results: ResultItem[]): number =>
  results.filter(result => upgradeWanted(seasonStatus(result))).length
