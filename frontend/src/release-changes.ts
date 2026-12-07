import type { GroupedCard } from './types.js'
import type { ReleaseChange, ReleaseChangeDetail, ResultItem } from '../../shared/contracts.js'
import { releaseResultIdentity } from '../../shared/release-changes.js'

export interface ChangePresentation {
  summary: string
  release?: string
  note?: ReleaseChangeDetail['note_change']
  part?: string
}

/** Action-first copy shared by library cards, release details, and scan history. */
export function releaseChangeDetail(description: string): ChangePresentation {
  const edit = description.match(/^(.+?) · ((?:Quality:|Torrent changed|Tags:|Dual audio:|Release size changed).*)$/)
  if (edit)
    return {
      summary: edit[2]
        .split('; ')
        .map(value => (value === 'Torrent changed' ? 'Torrent updated' : value))
        .join(' · '),
      release: edit[1],
    }
  const recommendation = description.match(
    /^(Best release changed|New best release|New alternative|New alternatives(?: \(\d+\))?|Alternative removed|Best release removed|Now an alternative): (.+)$/,
  )
  if (recommendation) return { summary: recommendation[1], release: recommendation[2] }
  return { summary: description }
}

export function presentReleaseChange(change: ReleaseChangeDetail): ChangePresentation {
  const { note_change: note, release_replacement: replacement, part } = change
  if (note) return { summary: 'SeaDex note updated', note, part }
  // The library changed, not the recommendation: say so first, then what changed.
  if (change.kind === 'regression')
    return { summary: 'No longer on the best release', release: change.description, part }
  if (replacement)
    return {
      summary: replacement.torrent_changed ? 'Torrent replaced' : 'Best release changed',
      release: `${replacement.previous} → ${replacement.next}`,
      part,
    }
  return { ...releaseChangeDetail(change.description), part }
}

export function groupReleaseChanges(group: GroupedCard) {
  return group.seasons
    .flatMap(season => (season.unseen_changes || []).map(change => ({ season, change })))
    .sort((a, b) => b.change.detected_at.localeCompare(a.change.detected_at))
}

export function latestReleaseChange(group: GroupedCard): number {
  return Math.max(
    0,
    ...group.seasons.flatMap(season =>
      (season.unseen_changes || []).map(change => Date.parse(change.detected_at) || 0),
    ),
  )
}

/** A reviewed change and the result it was unseen on, as Undo sends it back. */
export interface ReviewedChange {
  /** The result's `releaseResultIdentity`. */
  key: string
  change: ReleaseChange
}

/**
 * The results as they read once the given changes are marked reviewed, as the server marks them: each change leaves
 * the result it was unseen on. A result that held none of them is kept as it was, and so are the results when none did.
 */
export function withChangesReviewed(results: ResultItem[], ids: readonly string[]): ResultItem[] {
  const reviewed = new Set(ids)
  let changed = false
  const next = results.map(result => {
    const unseen = result.unseen_changes || []
    if (!unseen.some(change => reviewed.has(change.id))) return result
    changed = true
    return { ...result, unseen_changes: unseen.filter(change => !reviewed.has(change.id)) }
  })
  return changed ? next : results
}

/**
 * The results as they read once a review is undone, as the server undoes it: each change is unseen again on its
 * result, in the order the changes were detected. A change that is still unseen somewhere is not added twice, and a
 * result that gets none back is kept as it was.
 */
export function withChangesRestored(results: ResultItem[], entries: readonly ReviewedChange[]): ResultItem[] {
  const present = new Set(results.flatMap(result => (result.unseen_changes || []).map(change => change.id)))
  const restored = new Map<string, ReleaseChange[]>()
  for (const { key, change } of entries) {
    if (present.has(change.id)) continue
    present.add(change.id)
    restored.set(key, [...(restored.get(key) || []), change])
  }
  if (!restored.size) return results
  return results.map(result => {
    const back = restored.get(releaseResultIdentity(result))
    if (!back) return result
    return {
      ...result,
      unseen_changes: [...(result.unseen_changes || []), ...back].sort((a, b) =>
        a.detected_at.localeCompare(b.detected_at),
      ),
    }
  })
}
