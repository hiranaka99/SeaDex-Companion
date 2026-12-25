import type { GroupedCard, ResultItem } from './types.js'
import type { ReleaseChange, ReleaseChangeDetail } from '../../shared/contracts.js'
import { releaseResultIdentity } from '../../shared/release-changes.js'

export interface ChangePresentation {
  summary: string
  release?: string
  note?: ReleaseChangeDetail['note_change']
  part?: string
}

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

const HELD_GROUPS = /^Your files changed: (.+)$|^Your (.+) files differ from the listed release$/

export function groupsNamed(description: string): string[] {
  const held = description.match(HELD_GROUPS)
  const named = held ? (held[1] ?? held[2]) : releaseChangeDetail(description).release
  if (!named) return []
  const groups = named.split(' · ')[0].split(/ → |, /)
  return groups.map(group => group.replace(/ \([^()]*\)$/, '')).filter(group => group !== 'none')
}

export function presentReleaseChange(change: ReleaseChangeDetail): ChangePresentation {
  const { note_change: note, release_replacement: replacement, part } = change
  if (note) return { summary: 'SeaDex note updated', note, part }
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

export interface ReviewedChange {
  key: string
  change: ReleaseChange
}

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
