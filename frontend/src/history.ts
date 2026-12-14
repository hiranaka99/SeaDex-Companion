import type { ScanHistoryChange, ScanHistoryEntry } from '../../shared/contracts.js'
import type { ResultItem } from './types.js'
import { formatLocaleDateTime, parseTimestamp } from '../../shared/datetime-format.js'
import {
  savedHistoryStatus,
  seasonHistoryStatus,
  seasonStatus,
  STATUS_LABEL,
  upgradeWanted,
} from '../../shared/season-status.js'
import { presentReleaseChange, releaseChangeDetail, type ChangePresentation } from './release-changes.js'

/** Change types in the order a reader cares about them: actionable first, bookkeeping last. */
export const changeTypeOrder = ['regression', 'upgrade', 'resolved', 'changed', 'new', 'removed'] as const
type ChangeType = (typeof changeTypeOrder)[number]
/** One name per change type, used by the filter, the section headings and (lowercased) the scan summaries. */
const CHANGE_TYPE_NAMES: Record<ChangeType, string> = {
  regression: 'No longer best',
  upgrade: 'Upgrade available',
  resolved: 'Resolved',
  changed: 'Updated',
  new: 'Added',
  removed: 'Removed',
}
export const changeTypeLabel: Record<string, string> = Object.fromEntries(
  changeTypeOrder.map(type => [type, CHANGE_TYPE_NAMES[type]]),
)

/** Each change type's place in the reading order, looked up once per change. */
const CHANGE_TYPE_RANK = new Map<string, number>(changeTypeOrder.map((type, index) => [type, index]))
const changeRank = (type: string) => CHANGE_TYPE_RANK.get(type) ?? changeTypeOrder.length

/** How many changes of each known type there are, in the reading order, counted in one pass over the changes. */
export function summarizeChanges(changes: ScanHistoryChange[]): Array<{ type: string; count: number; label: string }> {
  const counts = changeTypeOrder.map(() => 0)
  for (const change of changes) {
    const rank = CHANGE_TYPE_RANK.get(change.type)
    if (rank !== undefined) counts[rank]++
  }
  return changeTypeOrder.flatMap((type, rank) =>
    counts[rank] ? [{ type, count: counts[rank], label: CHANGE_TYPE_NAMES[type].toLowerCase() }] : [],
  )
}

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
  !change.details?.some(detail => detail.trim())

/**
 * Orders a scan's changes by importance and folds long runs of identical
 * "added to / removed from your library" entries into one expandable group so
 * a first scan or a library reset does not bury the changes that matter.
 */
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

/** Consecutive rows of one change type, each run introduced by a heading inside an expanded scan. */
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

/** How many rows of an expanded scan show at first, and how many more each "Show more" adds. */
export const HISTORY_ROW_PAGE = 40

/**
 * The row limit that shows a summary count's section: the rows before it and one page of its own, or the current
 * limit when that already reaches the section. Never more rows than there are.
 */
export function summaryJumpLimit(rows: HistoryRow[], type: string, limit: number, page = HISTORY_ROW_PAGE): number {
  const start = rows.findIndex(row => historyRowType(row) === type)
  if (start < 0 || start < limit) return limit
  return Math.max(limit, Math.min(rows.length, start + page))
}

/**
 * A search read once into a test of each change: the title, or a season token such as "S02" or "season 2". A blank
 * search filters nothing and gives null.
 */
export function historyQueryMatcher(query: string): ((change: ScanHistoryChange) => boolean) | null {
  const text = query.trim().toLowerCase()
  if (!text) return null
  const season = /^(?:s|season\s*)(\d{1,3})$/.exec(text)
  if (season) {
    const number = Number(season[1])
    return change => change.season === number
  }
  return change => change.title.toLowerCase().includes(text)
}

/** Lookup keys joined by a character no title, source or key contains. */
const lookupKey = (...parts: Array<string | number | null | undefined>) => parts.map(String).join('\u0000')

/**
 * A history change's current library result: the season with the change's key, else the same library item's season,
 * else the season of that source with the same title. The first result of each wins.
 */
export function currentResultLookup(results: ResultItem[]): (change: ScanHistoryChange) => ResultItem | undefined {
  const byKey = new Map<string, ResultItem>()
  const byTitle = new Map<string, ResultItem>()
  const byLibrary = new Map<string, ResultItem>()
  for (const result of results) {
    const identity = lookupKey(result.arr, result.title, result.season)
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
  // Only today's scans carry an age; earlier days are named by their heading, so every scan under one heading reads alike.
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

/**
 * A status saved in history as the library reads and names it ("uncovered", saved by older scans, reads as Not on
 * SeaDex), so history and the library never describe one state two ways; a string history does not know is shown as
 * saved.
 */
function savedStatus(saved: string): { kind: string; label: string } {
  const kind = savedHistoryStatus(saved)
  return kind ? { kind, label: STATUS_LABEL[kind] } : { kind: saved, label: saved }
}

/** A scan's counts of seasons by status, as the library names them, in the scan's order and each kind once. */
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
  /** The status before this scan, or null when the title is new or the status did not change. */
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

/** Plain text for a status, e.g. "Upgrade available → Best owned" or "Upgrade available · unchanged". */
export function historyStatusText(change: ScanHistoryChange): string | null {
  const status = historyStatus(change)
  if (!status) return null
  if (status.fromLabel) return `${status.fromLabel} → ${status.toLabel}`
  return status.changed ? status.toLabel : `${status.toLabel} · unchanged`
}

/**
 * Release-level detail for a row. The status line and the section heading already say what happened to the
 * title, so a change without release detail adds a line only when it names a release or a recommendation edit.
 */
export function historyDetails(change: ScanHistoryChange): ChangePresentation[] {
  if (change.release_changes?.length) return change.release_changes.map(presentReleaseChange)
  const details = change.details?.filter(detail => detail.trim()) || []
  if (details.length) return details.map(releaseChangeDetail)
  if ((change.type === 'upgrade' || change.type === 'regression') && change.best_group)
    return [{ summary: 'Best release', release: change.best_group }]
  if (change.type === 'changed' && change.from === change.to)
    return [{ summary: 'Release recommendation updated', ...(change.best_group ? { release: change.best_group } : {}) }]
  return []
}

export interface VisitDigest {
  /** "since-visit" covers every scan newer than the last one seen here; "latest" covers only the newest scan. */
  scope: 'since-visit' | 'latest'
  scans: ScanHistoryEntry[]
  /** Titles a scan in the window made upgradable and whose latest change still leaves them upgradable. */
  upgrades: ScanHistoryChange[]
  /** Titles a scan in the window brought to the best release and still best. */
  resolved: ScanHistoryChange[]
  /** Scans in the window that failed, were cancelled, or could not reach a source. */
  attention: ScanHistoryEntry[]
  /** Everything else, counted once per title by its latest change. */
  other: Array<{ type: string; count: number; label: string }>
}

const scanNeedsAttention = (scan: ScanHistoryEntry) =>
  Boolean(scan.error && scan.outcome !== 'cancelled') ||
  scan.outcome === 'failed' ||
  scan.outcome === 'partial' ||
  Object.keys(scan.source_errors || {}).length > 0

/**
 * What changed since the reader last opened history, netted per title so a title upgraded and then
 * resolved within the window counts once, as resolved. Scans are newest first. Given the library's current result
 * for a change, upgrades and resolved seasons are kept only while the library still reads them so: an upgrade the
 * user has since ignored is left out, as the library leaves it out.
 */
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
  // Given the library, keep only what is still true of it: the season is still in it, with the status recorded.
  const stillTrue = (change: ScanHistoryChange) => {
    if (!currentResult) return true
    const result = currentResult(change)
    return Boolean(result && change.to && seasonHistoryStatus(result) === savedHistoryStatus(change.to))
  }
  const stillWanted = (change: ScanHistoryChange) => {
    const result = currentResult?.(change)
    return !result || upgradeWanted(seasonStatus(result))
  }
  return {
    scope,
    scans: window,
    upgrades: upgrades.filter(change => stillTrue(change) && stillWanted(change)),
    resolved: resolved.filter(stillTrue),
    attention: window.filter(scanNeedsAttention),
    other: summarizeChanges(rest),
  }
}

/** The library's seasons with an upgrade available that the user has not ignored, as the library counts them. */
export const upgradeSeasonCount = (results: ResultItem[]): number =>
  results.filter(result => upgradeWanted(seasonStatus(result))).length
