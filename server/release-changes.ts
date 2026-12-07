import { isRecord } from '../shared/guards.js'
import { randomUUID } from 'node:crypto'
import { RELEASE_CHANGES_FILE } from './paths.js'
import { changeStampedFile, readJson } from './persistence.js'
import { stampedFile } from './file-version.js'
import { releaseResultIdentity } from '../shared/release-changes.js'
import type { ScanComparison } from './scan-comparison.js'
import type { ReleaseChange, ResultItem } from '../shared/contracts.js'

/** The unseen release changes, by each season's `releaseResultIdentity`. */
export type ChangeStore = Record<string, ReleaseChange[]>

const CHANGE_KINDS: ReleaseChange['kind'][] = ['best', 'alternative', 'updated', 'removed', 'regression']

/** A stored or submitted release change with the fields every reader relies on. */
export function isReleaseChange(change: unknown): change is ReleaseChange {
  if (!change || typeof change !== 'object') return false
  const candidate = change as ReleaseChange
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    candidate.id.length <= 100 &&
    typeof candidate.description === 'string' &&
    CHANGE_KINDS.includes(candidate.kind) &&
    typeof candidate.detected_at === 'string' &&
    Number.isFinite(Date.parse(candidate.detected_at)) &&
    (candidate.part === undefined || typeof candidate.part === 'string')
  )
}

/** The parsed release-changes files, kept until a file changes. */
const changeFiles = stampedFile(parseReleaseChanges)

/**
 * The unseen release changes as the file holds them. The file is parsed again only after it changed, so the store
 * is shared between callers, who must not modify it. A change written by the app keeps the list of every season it
 * leaves alone, so a reader can tell which seasons' changes moved by comparing their lists.
 */
export function loadReleaseChanges(file = RELEASE_CHANGES_FILE): ChangeStore {
  return changeFiles.read(file)
}

/**
 * Changes the store as the writes before this one left it, off the event loop (`changeStampedFile`): `change`
 * answers the new store, or none to leave the file alone, and a result. Two changes made at once never lose either,
 * and a written store is the store the next read returns. Resolves with `change`'s result; a failed write rejects and
 * leaves the previous store.
 */
function changeReleaseChanges<Result>(
  file: string,
  change: (stored: ChangeStore) => { value?: ChangeStore; result: Result },
): Promise<Result> {
  return changeStampedFile(changeFiles, file, change)
}

function parseReleaseChanges(file: string): ChangeStore {
  const stored = readJson<unknown>(file, {}, 'Could not read unseen release changes')
  if (!isRecord(stored)) return {}
  return Object.fromEntries(
    Object.entries(stored)
      .filter(([, changes]) => Array.isArray(changes))
      .map(([key, changes]) => [key, (changes as unknown[]).filter(isReleaseChange)]),
  )
}

/**
 * Adds each season's release changes and regression to the changes waiting for review. A baseline scan adds
 * nothing: results computed under different preferences are not comparable, so their differences are neither
 * SeaDex changes nor regressions. Earlier unseen changes are kept, and move with a title re-added under a new
 * item ID. A season new to the library starts with none, and the changes of seasons that are gone are dropped.
 */
export function recordReleaseChanges(
  comparison: ScanComparison,
  file = RELEASE_CHANGES_FILE,
  detectedAt = new Date().toISOString(),
): Promise<void> {
  return changeReleaseChanges(file, stored => {
    const next: ChangeStore = {}
    for (const season of comparison.seasons) {
      if (!season.previous) continue
      const additions = comparison.baseline
        ? []
        : [...season.releaseChanges, ...(season.regression ? [season.regression] : [])].map(change => ({
            ...change,
            id: randomUUID(),
            detected_at: detectedAt,
          }))
      const earlier = stored[releaseResultIdentity(season.previous)] || []
      // A season with nothing new keeps its stored list, so readers can tell it was left alone.
      const changes = additions.length ? [...earlier, ...additions] : earlier
      if (changes.length) next[releaseResultIdentity(season.current)] = changes
    }
    return { value: JSON.stringify(next) !== JSON.stringify(stored) ? next : undefined, result: undefined }
  })
}

/** A season's unseen changes in the store; none when it has none. */
export function unseenReleaseChanges(store: ChangeStore, result: ResultItem): ReleaseChange[] | undefined {
  return store[releaseResultIdentity(result)]
}

/** Acknowledge explicit event IDs so a concurrent scan cannot clear a newer event. */
export function reviewReleaseChanges(ids: string[], file = RELEASE_CHANGES_FILE): Promise<number> {
  const reviewed = new Set(ids)
  return changeReleaseChanges(file, stored => {
    let count = 0
    const next: ChangeStore = {}
    for (const [key, changes] of Object.entries(stored)) {
      const remaining = changes.filter(change => !reviewed.has(change.id))
      count += changes.length - remaining.length
      if (remaining.length) next[key] = remaining.length === changes.length ? changes : remaining
    }
    return { value: count ? next : undefined, result: count }
  })
}

/**
 * Undoes a review: puts the given changes back as unseen under the result they belonged to.
 * Changes that are still unseen are left alone, so a repeated undo adds nothing twice.
 */
export function restoreReleaseChanges(
  entries: { key: string; change: ReleaseChange }[],
  file = RELEASE_CHANGES_FILE,
): Promise<number> {
  return changeReleaseChanges(file, current => {
    const stored = { ...current }
    const present = new Set(Object.values(stored).flatMap(changes => changes.map(change => change.id)))
    let count = 0
    for (const { key, change } of entries) {
      if (present.has(change.id)) continue
      present.add(change.id)
      stored[key] = [...(stored[key] || []), change].sort((a, b) => a.detected_at.localeCompare(b.detected_at))
      count++
    }
    return { value: count ? stored : undefined, result: count }
  })
}
