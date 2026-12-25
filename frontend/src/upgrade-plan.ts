import { leadsSelection, targetKey, wantedParts } from '../../shared/download-plan.js'
import type { DownloadProtocol } from '../../shared/download-contracts.js'
import { lastingKey } from '../../shared/ids.js'
import { addToList } from '../../shared/maps.js'
import { cutsListed } from '../../shared/episode-cuts.js'
import { episodeNumbersLabel, releaseIdentity } from '../../shared/releases.js'
import type { BrowserSendRoutes } from './send-routes.js'
import type { Release, ResultItem } from './types.js'
import { sameValues, seasonLabel } from './utils.js'
import { lastingPart, samePart } from '../../shared/season-parts.js'

export interface PlanPick {
  identity: string | null
  protocol?: DownloadProtocol
  cuts?: string[]
  label: string
}

export type PlanPicks = ReadonlyMap<string, PlanPick>

/** Rows to set in the plan; null takes a row out. Rows left out of the change stay as they are. */
export type PlanChanges = ReadonlyMap<string, PlanPick | null>

export interface PlanStorage {
  read(): PlanPicks
  write(picks: PlanPicks): void
  subscribe(listener: () => void): () => void
}

const NO_PICKS: PlanPicks = new Map()

export function browserPlanStorage(
  username: string,
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  page?: Pick<Window, 'addEventListener' | 'removeEventListener'>,
): PlanStorage {
  const key = `seadex-upgrade-plan-v1:${username}`
  return {
    read() {
      try {
        const raw = (storage ?? localStorage).getItem(key)
        if (!raw) return NO_PICKS
        const entries: unknown = JSON.parse(raw)
        if (!Array.isArray(entries)) return NO_PICKS
        const picks = new Map<string, PlanPick>()
        for (const entry of entries) {
          if (!Array.isArray(entry) || entry.length !== 2) return NO_PICKS
          const [id, pick] = entry
          if (
            typeof id !== 'string' ||
            !id ||
            typeof pick?.label !== 'string' ||
            (pick.identity !== null && typeof pick.identity !== 'string') ||
            (pick.protocol !== undefined && pick.protocol !== 'torrent' && pick.protocol !== 'usenet') ||
            (pick.cuts !== undefined &&
              !(Array.isArray(pick.cuts) && pick.cuts.every((file: unknown) => typeof file === 'string')))
          )
            return NO_PICKS
          picks.set(savedRowId(id), pick)
        }
        return picks
      } catch {
        return NO_PICKS
      }
    },
    write(picks) {
      const store = storage ?? localStorage
      if (picks.size) store.setItem(key, JSON.stringify([...picks]))
      else store.removeItem(key)
    },
    subscribe(listener) {
      const target = page ?? window
      // Browsers send this event only to the other tabs; clearing all storage sends it without a key.
      const onStorage = (event: Event) => {
        const changed = (event as StorageEvent).key
        if (changed === key || changed === null) listener()
      }
      target.addEventListener('storage', onStorage)
      return () => target.removeEventListener('storage', onStorage)
    },
  }
}

export function changedPicks(picks: PlanPicks, changes: PlanChanges): PlanPicks {
  const next = new Map(picks)
  for (const [id, pick] of changes)
    if (pick) next.set(id, pick)
    else next.delete(id)
  return next
}

const identities = new WeakMap<Release, string>()
export function identityOf(release: Release): string {
  let identity = identities.get(release)
  if (identity === undefined) {
    identity = releaseIdentity(release)
    identities.set(release, identity)
  }
  return identity
}

export const planRowId = (key: string, release: Release) => `${lastingKey(key)}::${targetKey(release) || 'all'}`

const seasonOfRow = (id: string) => id.slice(0, Math.max(0, id.indexOf('::')))

/** A plan saved by 3.6.3 or earlier names its rows by the whole result key. */
function savedRowId(id: string): string {
  const cut = id.indexOf('::')
  return cut < 0 ? id : lastingKey(id.slice(0, cut)) + id.slice(cut)
}

export interface PlanOption {
  index: number
  release: Release
}

export interface PlanRow {
  id: string
  part: string
  label: string
  options: PlanOption[]
}

const rowsByResult = new WeakMap<ResultItem, PlanRow[]>()

export function planRows(result: ResultItem): PlanRow[] {
  let rows = rowsByResult.get(result)
  if (!rows) {
    rows = wantedParts(result).map(({ part, options }) => {
      const { release } = options[0]
      const episodes = episodeNumbersLabel(release.episode_selection?.wanted ?? [])
      return {
        id: planRowId(result.key, release),
        part,
        label: [part, episodes].filter(Boolean).join(' · '),
        options,
      }
    })
    rowsByResult.set(result, rows)
  }
  return rows
}

export function matchesPick(options: readonly PlanOption[], pick: PlanPick): boolean {
  return pick.identity === null
    ? options.length > 1
    : options.some(
        option => identityOf(option.release) === pick.identity && cutsListed(option.release, pick.cuts ?? []),
      )
}

export const samePickedFiles = (left: PlanPick | undefined, right: PlanPick) =>
  left !== undefined && left.identity === right.identity && sameValues(left.cuts ?? [], right.cuts ?? [])

export const samePick = (left: PlanPick | undefined, right: PlanPick) =>
  samePickedFiles(left, right) && left?.protocol === right.protocol

/** A release's identity starts with its part's label, which can change while the release does not. */
function lastingIdentity(identity: string): string {
  const [part, ...release] = parsedList(identity)
  return typeof part === 'string' ? JSON.stringify([lastingPart(part), ...release]) : identity
}

function targetOfRow(id: string): { part: string; episodes: unknown[] } {
  const target = id.slice(id.indexOf('::') + 2)
  const [part, episodes] = parsedList(target)
  if (typeof part === 'string' && Array.isArray(episodes)) return { part, episodes }
  return { part: target === 'all' ? '' : target, episodes: [] }
}

function parsedList(text: string): unknown[] {
  try {
    const value: unknown = JSON.parse(text)
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

/** The row of the same part that wants some of the same episodes and still has several releases to choose from. */
function undecidedRow(rows: readonly PlanRow[], id: string): PlanRow | undefined {
  const { part, episodes } = targetOfRow(id)
  return rows.find(row => {
    const wanted = targetOfRow(row.id).episodes
    const overlaps = !episodes.length || !wanted.length || wanted.some(episode => episodes.includes(episode))
    return row.options.length > 1 && samePart(row.part, part) && overlaps
  })
}

function rowNow(rows: readonly PlanRow[], id: string, pick: PlanPick): { row: PlanRow; option?: PlanOption } | null {
  if (pick.identity === null) {
    const row = undecidedRow(rows, id)
    return row ? { row } : null
  }
  const identity = lastingIdentity(pick.identity)
  for (const row of rows) {
    const option = row.options.find(
      ({ release }) => lastingIdentity(identityOf(release)) === identity && cutsListed(release, pick.cuts ?? []),
    )
    if (option) return { row, option }
  }
  return null
}

/**
 * A row is named by its part, and by the episodes it wants once a listed release lacks some of the season. A pick whose
 * row was renamed moves to the row that offers its release now, or, without a release, to the row of its episodes.
 */
export function currentPicks(picks: PlanPicks, library: readonly ResultItem[]): PlanPicks {
  if (!picks.size || !library.length) return picks
  const bySeason = new Map<string, [string, PlanPick][]>()
  for (const saved of picks) addToList(bySeason, seasonOfRow(saved[0]), saved)
  const moved = new Map<string, [string, PlanPick]>()
  for (const result of library) {
    const planned = bySeason.get(lastingKey(result.key))
    if (!planned) continue
    const rows = planRows(result)
    const offers = (row: PlanRow, pick: PlanPick | undefined) => pick !== undefined && matchesPick(row.options, pick)
    for (const [id, pick] of planned) {
      if (rows.some(row => row.id === id && offers(row, pick))) continue
      const now = rowNow(rows, id, pick)
      if (!now || offers(now.row, picks.get(now.row.id))) continue
      const renamed = !now.option || identityOf(now.option.release) !== pick.identity
      const kept = renamed ? planPick(result, now.row, now.option, pick.protocol, pick.cuts) : pick
      moved.set(id, [now.row.id, kept])
    }
  }
  if (!moved.size) return picks
  const next = new Map([...picks].filter(([id]) => !moved.has(id)))
  const undecidedFirst = [...moved.values()].sort(
    ([, left], [, right]) => Number(left.identity !== null) - Number(right.identity !== null),
  )
  for (const [home, pick] of undecidedFirst) next.set(home, pick)
  return next
}

/** Picks whose release changed or is no longer an upgrade. An empty library says nothing about them. */
export function outdatedPicks(picks: PlanPicks, library: readonly ResultItem[]): { id: string; label: string }[] {
  if (!picks.size || !library.length) return []
  const left = new Map(currentPicks(picks, library))
  for (const result of library)
    for (const row of planRows(result)) {
      const pick = left.get(row.id)
      if (pick && matchesPick(row.options, pick)) left.delete(row.id)
    }
  return [...left].map(([id, { label }]) => ({ id, label }))
}

export const defaultOption = (options: readonly PlanOption[], preferTarget: boolean): PlanOption | undefined =>
  options.length === 1 ? options[0] : preferTarget ? options.find(({ release }) => leadsSelection(release)) : undefined

export function planPick(
  result: ResultItem,
  row: Pick<PlanRow, 'label'>,
  option: PlanOption | undefined,
  protocol?: DownloadProtocol,
  cuts: readonly string[] = [],
): PlanPick {
  return {
    identity: option ? identityOf(option.release) : null,
    protocol,
    ...(option && cuts.length ? { cuts: [...cuts] } : {}),
    label: [result.title, seasonLabel(result), row.label, option?.release.releaseGroup].filter(Boolean).join(' · '),
  }
}

export const mayUseUsenet = (routes: BrowserSendRoutes, result: ResultItem, release: Release): boolean =>
  !routes.release(result, release, undefined).usenet.refused && routes.usenetSearchable(release)

export function plannedUpgrades(seasons: readonly ResultItem[], picks: PlanPicks): number {
  let planned = 0
  for (const result of seasons)
    for (const row of planRows(result)) {
      const pick = picks.get(row.id)
      if (pick && matchesPick(row.options, pick)) planned++
    }
  return planned
}
