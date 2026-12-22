import type { IgnoreKind, ResultsMutation } from '../../shared/contracts.js'
import { errorMessage } from '../../shared/errors.js'
import type {
  restoreReleaseChanges,
  reviewReleaseChanges,
  setExclusion,
  setMappingOverride,
  setSeasonMappingOverride,
} from './api.js'
import { withIgnoreRule } from './ignore-rules.js'
import { IGNORE_KIND_LABELS, ignoreKindOf } from '../../shared/ignore-kinds.js'
import { releaseResultIdentity } from '../../shared/release-changes.js'
import { withChangesRestored, withChangesReviewed, type ReviewedChange } from './release-changes.js'
import type { ResultItem } from './types.js'
import { detailsSeasonName, seasonLabel } from './utils.js'

const UNDO_MS = 12_000

export type ChangeResults = <T extends ResultsMutation>(
  patch: (results: ResultItem[]) => ResultItem[],
  send: () => Promise<T>,
) => Promise<T>

export interface Notice {
  message: string
  tone: 'success' | 'error' | 'info'
  durationMs?: number
  action?: { label: string; onClick: () => void }
}

export interface ResultsEditsPorts {
  results: ChangeResults
  api: {
    setExclusion: typeof setExclusion
    setMappingOverride: typeof setMappingOverride
    setSeasonMappingOverride: typeof setSeasonMappingOverride
    reviewReleaseChanges: typeof reviewReleaseChanges
    restoreReleaseChanges: typeof restoreReleaseChanges
  }
  notify: (notice: Notice) => void
  rescan: (libraryKey: string) => Promise<boolean>
  keepFocus: () => void
}

export interface ResultsEditsSnapshot {
  ignoring: { season: string; part: string } | null
  markingReviewed: boolean
  correction: { card: string; season: ResultItem | null } | null
}

export type ResultsEditCommand =
  | { type: 'ignore'; season: ResultItem; part: string; ignored: boolean; kind?: IgnoreKind }
  | { type: 'mark-reviewed'; ids: readonly string[] }
  | { type: 'correct-match'; card: string; season: ResultItem | null }
  | { type: 'apply-match'; seasons: readonly ResultItem[]; anilistIds: number[] | null }
  | { type: 'close-match'; card?: string }

export interface ResultsEdits {
  send: (command: ResultsEditCommand) => Promise<void>
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => ResultsEditsSnapshot
}

export function createResultsEdits(ports: ResultsEditsPorts): ResultsEdits {
  let snapshot: ResultsEditsSnapshot = { ignoring: null, markingReviewed: false, correction: null }
  const listeners = new Set<() => void>()
  const update = (changes: Partial<ResultsEditsSnapshot>) => {
    snapshot = { ...snapshot, ...changes }
    for (const listener of listeners) listener()
  }

  async function ignore(season: ResultItem, part: string, ignored: boolean, given?: IgnoreKind) {
    const kind = ignoreKindOf(given)
    const libraryKey = season.library_key
    if (!libraryKey || snapshot.ignoring) return
    update({ ignoring: { season: season.key, part } })
    try {
      await ports.results(
        shown => withIgnoreRule(shown, { libraryKey, season: season.season, part, ignored, kind }),
        () =>
          ignored
            ? ports.api.setExclusion(libraryKey, season.season, part, true, kind)
            : ports.api.setExclusion(libraryKey, season.season, part, false),
      )
      const done = ignored ? IGNORE_KIND_LABELS[kind].ignored : 'restored'
      ports.notify({ message: `${part || seasonLabel(season)} ${done}`, tone: 'success' })
    } catch (error) {
      ports.notify({ message: 'Could not update the ignore: ' + errorMessage(error), tone: 'error' })
    } finally {
      update({ ignoring: null })
    }
  }

  async function markReviewed(ids: readonly string[]) {
    if (snapshot.markingReviewed || !ids.length) return
    update({ markingReviewed: true })
    ports.keepFocus()
    const wanted = new Set(ids)
    let reviewed: ReviewedChange[] = []
    try {
      await ports.results(
        shown => {
          reviewed = shown.flatMap(result =>
            (result.unseen_changes || [])
              .filter(change => wanted.has(change.id))
              .map(change => ({ key: releaseResultIdentity(result), change })),
          )
          return withChangesReviewed(shown, ids)
        },
        () => ports.api.reviewReleaseChanges([...ids]),
      )
      const count = reviewed.length || ids.length
      ports.notify({
        message: `${count} ${count === 1 ? 'change' : 'changes'} marked reviewed`,
        tone: 'success',
        ...(reviewed.length
          ? { durationMs: UNDO_MS, action: { label: 'Undo', onClick: () => void undo(reviewed) } }
          : {}),
      })
    } catch (error) {
      ports.notify({ message: `Could not mark changes reviewed: ${errorMessage(error)}`, tone: 'error' })
    } finally {
      update({ markingReviewed: false })
    }
  }

  async function undo(reviewed: readonly ReviewedChange[]) {
    try {
      await ports.results(
        shown => withChangesRestored(shown, reviewed),
        () => ports.api.restoreReleaseChanges(reviewed),
      )
      ports.notify({ message: 'Changes are unseen again', tone: 'success' })
    } catch (error) {
      ports.notify({ message: `Could not undo: ${errorMessage(error)}`, tone: 'error' })
    }
  }

  async function applyMatch(seasons: readonly ResultItem[], anilistIds: number[] | null) {
    const { correction } = snapshot
    if (!correction) return
    const { season } = correction
    const libraryKey = season?.library_key || seasons[0]?.library_key
    if (!libraryKey) throw new Error('Run a new scan before correcting this match')
    if (season?.season) await ports.api.setSeasonMappingOverride(libraryKey, season.season, anilistIds)
    else await ports.api.setMappingOverride(libraryKey, anilistIds?.[0] ?? null)
    update({ correction: null })
    const saved = anilistIds
      ? `AniList match saved${season ? ` for ${detailsSeasonName(season)}` : ''}`
      : 'Automatic AniList matching restored'
    const later = `${saved}; the new match shows after the next scan`
    try {
      const rescanning = await ports.rescan(libraryKey)
      ports.notify({ message: rescanning ? `${saved}; rescanning this title` : later, tone: 'success' })
    } catch (error) {
      ports.notify({ message: `${later}. Could not rescan this title now: ${errorMessage(error)}`, tone: 'error' })
    }
  }

  return {
    async send(command) {
      switch (command.type) {
        case 'ignore':
          return ignore(command.season, command.part, command.ignored, command.kind)
        case 'mark-reviewed':
          return markReviewed(command.ids)
        case 'correct-match':
          return update({ correction: { card: command.card, season: command.season } })
        case 'apply-match':
          return applyMatch(command.seasons, command.anilistIds)
        case 'close-match': {
          const open = snapshot.correction
          if (open && (!command.card || command.card === open.card)) update({ correction: null })
          return
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => snapshot,
  }
}
