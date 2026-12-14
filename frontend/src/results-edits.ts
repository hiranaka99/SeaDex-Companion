// The library's edits that change results: ignoring a season or part, either kind, and restoring it, correcting
// a title's or season's AniList match, and marking release changes reviewed, with Undo. One store serves the whole
// library: it owns what is on its way and what each edit tells the person, and the views only send commands
// (`send`) and render its snapshot.
//
// The store reaches the outside world only through `ResultsEditsPorts`: the shown results, the API, notices, the
// rescan of a title and the page's focus. The browser's adapter is in `useResultsEdits.ts`; the tests use an
// in-memory one.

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

/** How long the notice of changes marked reviewed offers Undo. */
const UNDO_MS = 12_000

/**
 * Shows a change to the results at once and makes it on the server: the library data hook's `changeResults`. It calls
 * `patch` with the shown results before it sends, and takes the change back when the server refuses it.
 */
export type ChangeResults = <T extends ResultsMutation>(
  patch: (results: ResultItem[]) => ResultItem[],
  send: () => Promise<T>,
) => Promise<T>

/** A message to the person, with an action they can take from it. */
export interface Notice {
  message: string
  tone: 'success' | 'error' | 'info'
  /** How long it shows; left out, the notice's own default. */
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
  /** Scans again the title a library key names. */
  rescan: (libraryKey: string) => void
  /** Called as changes start being marked reviewed: keeps focus in the library if the button that sent it goes away with the changes. */
  keepFocus: () => void
}

/** What the library shows of its edits. */
export interface ResultsEditsSnapshot {
  /** The ignore rule on its way: the season's key and the part's label (`''` for the whole season). */
  ignoring: { season: string; part: string } | null
  /** Release changes are being marked reviewed. */
  markingReviewed: boolean
  /** The match correction open: the card it corrects and its season, or null for the whole title. */
  correction: { card: string; season: ResultItem | null } | null
}

export type ResultsEditCommand =
  /**
   * Ignores a season, or one of its parts, `always` (when `kind` is left out) or until SeaDex changes its targets;
   * setting either kind on an ignored season or part switches it, and `ignored: false` restores it.
   */
  | { type: 'ignore'; season: ResultItem; part: string; ignored: boolean; kind?: IgnoreKind }
  /** Marks the release changes with these ids reviewed; its notice offers Undo. */
  | { type: 'mark-reviewed'; ids: readonly string[] }
  /** Opens the match correction of a card (`cardKey`): of one season, or of the whole title when given none. */
  | { type: 'correct-match'; card: string; season: ResultItem | null }
  /**
   * Saves the open correction (null restores automatic matching) and rescans the title. `seasons` are the title's,
   * as shown now; a correction of the whole title is saved on its first season's library item.
   */
  | { type: 'apply-match'; seasons: readonly ResultItem[]; anilistIds: number[] | null }
  /** Closes the open match correction; given a card, only that card's. */
  | { type: 'close-match'; card?: string }

export interface ResultsEdits {
  /** Settles once the edit has. Only saving a match correction rejects, with the reason its dialog shows. */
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

  /** One rule at a time: the details disable every rule and match control while one is on its way. */
  async function ignore(season: ResultItem, part: string, ignored: boolean, given?: IgnoreKind) {
    const kind = ignoreKindOf(given)
    const libraryKey = season.library_key
    if (!libraryKey || snapshot.ignoring) return
    update({ ignoring: { season: season.key, part } })
    try {
      // The rule shows at once; the server is told alongside.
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

  /** Marks one batch at a time, whichever button sent it. */
  async function markReviewed(ids: readonly string[]) {
    if (snapshot.markingReviewed || !ids.length) return
    update({ markingReviewed: true })
    ports.keepFocus()
    const wanted = new Set(ids)
    // Kept so Undo can put exactly these changes back where they were, as the results showed them.
    let reviewed: ReviewedChange[] = []
    try {
      // The changes leave the library at once; the server is told alongside.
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

  /** Makes reviewed changes unseen again, on the results they were unseen on. */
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
    ports.notify({
      message: anilistIds
        ? `AniList match saved${season ? ` for ${detailsSeasonName(season)}` : ''}; rescanning this title`
        : 'Automatic AniList matching restored; rescanning this title',
      tone: 'success',
    })
    ports.rescan(libraryKey)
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
