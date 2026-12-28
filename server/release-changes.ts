import { isRecord } from '../shared/guards.js'
import { randomUUID } from 'node:crypto'
import { RELEASE_CHANGES_FILE } from './paths.js'
import { changeStampedFile, readJson } from './persistence.js'
import { stampedFile } from './file-version.js'
import { releaseResultIdentity } from '../shared/release-changes.js'
import type { ScanComparison } from './scan-comparison.js'
import type { ReleaseChange, ReleaseChangeDetail, ResultItem } from '../shared/contracts.js'

export type ChangeStore = Record<string, ReleaseChange[]>

const CHANGE_KINDS: ReleaseChange['kind'][] = ['best', 'alternative', 'updated', 'removed', 'regression']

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

const changeFiles = stampedFile(parseReleaseChanges)

/** The store is shared between callers, who must not modify it. */
export function loadReleaseChanges(file = RELEASE_CHANGES_FILE): ChangeStore {
  return changeFiles.read(file)
}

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

const changeText = ({ kind, part, description }: ReleaseChangeDetail): string =>
  JSON.stringify([kind, part || '', description])

/** A season whose comparison is a baseline adds nothing: results computed under different preferences are not comparable. */
export function recordReleaseChanges(
  comparison: ScanComparison,
  file = RELEASE_CHANGES_FILE,
  detectedAt = new Date().toISOString(),
): Promise<void> {
  return changeReleaseChanges(file, stored => {
    const next: ChangeStore = {}
    for (const season of comparison.seasons) {
      if (!season.previous && !season.replaces) continue
      const additions = season.baseline
        ? []
        : [...season.releaseChanges, ...(season.regression ? [season.regression] : [])].map(change => ({
            ...change,
            id: randomUUID(),
            detected_at: detectedAt,
          }))
      const own = season.previous ? stored[releaseResultIdentity(season.previous)] || [] : []
      const replaced = season.replaces ? stored[releaseResultIdentity(season.replaces)] || [] : []
      const known = new Set([...own, ...additions].map(changeText))
      const moved = replaced.filter(change => !known.has(changeText(change)))
      const earlier = moved.length ? [...moved, ...own] : own
      const changes = additions.length ? [...earlier, ...additions] : earlier
      if (changes.length) next[releaseResultIdentity(season.current)] = changes
    }
    const keys = Object.keys(next)
    const unchanged = keys.length === Object.keys(stored).length && keys.every(key => next[key] === stored[key])
    return { value: unchanged ? undefined : next, result: undefined }
  })
}

export function unseenReleaseChanges(store: ChangeStore, result: ResultItem): ReleaseChange[] | undefined {
  return store[releaseResultIdentity(result)]
}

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

export function restoreReleaseChanges(
  entries: { key: string; change: ReleaseChange }[],
  file = RELEASE_CHANGES_FILE,
): Promise<number> {
  return changeReleaseChanges(file, current => {
    const stored = { ...current }
    const present = new Set(Object.values(stored).flatMap(changes => changes.map(change => change.id)))
    const touched = new Set<string>()
    let count = 0
    for (const { key, change } of entries) {
      if (present.has(change.id)) continue
      present.add(change.id)
      if (!touched.has(key)) {
        stored[key] = [...(stored[key] || [])]
        touched.add(key)
      }
      stored[key].push(change)
      count++
    }
    for (const key of touched) stored[key].sort((a, b) => a.detected_at.localeCompare(b.detected_at))
    return { value: count ? stored : undefined, result: count }
  })
}
