import { isInfoHash } from './ids.js'
import type { Release, ReleaseChange, ReleaseChangeDetail, ResultItem } from './contracts.js'
import { seasonStatusWithoutIgnores, upgradeAvailable } from './season-status.js'
import { seasonParts, unavailableParts } from './season-parts.js'

export const RELEASE_CHANGE_LABELS: Record<ReleaseChange['kind'], string> = {
  best: 'New best release',
  alternative: 'New alternative',
  updated: 'Release updated',
  removed: 'Release removed',
  regression: 'No longer the best release',
}

export function releaseResultIdentity(
  result: Pick<ResultItem, 'library_key' | 'arr' | 'group_id' | 'anilist_id' | 'title' | 'season'>,
): string {
  return JSON.stringify([
    result.library_key || `${result.arr}:${result.group_id ?? result.anilist_id ?? result.title}`,
    result.season || 0,
  ])
}

const clean = (value: string | undefined | null) => (value || '').trim().replace(/\s+/g, ' ')
const normalized = (value: string | undefined | null) => clean(value).toLowerCase()
const values = (items: string[] = []) => [...new Set(items.map(normalized).filter(Boolean))].sort().join(', ')
const slot = (release: Release) =>
  JSON.stringify([normalized(release.part), normalized(release.releaseGroup), normalized(release.tracker)])
const name = (release: Release) =>
  `${clean(release.releaseGroup) || 'Unknown group'}${release.tracker ? ` (${clean(release.tracker)})` : ''}`

/**
 * Matches each listed release with its previous listing. A group can list several releases on one
 * tracker, so a shared torrent pairs them first; the rest pair in order, which reports a replaced torrent.
 */
function pairReleases(
  previous: Release[],
  current: Release[],
): { pairs: [Release, Release][]; added: Release[]; removed: Release[] } {
  const pairs: [Release, Release][] = []
  const added: Release[] = []
  const removed: Release[] = []
  const bySlot = (releases: Release[]) => {
    const slots = new Map<string, Release[]>()
    for (const release of releases) slots.set(slot(release), [...(slots.get(slot(release)) || []), release])
    return slots
  }
  const before = bySlot(previous)
  const after = bySlot(current)
  for (const [key, releases] of after) {
    const unmatched = [...(before.get(key) || [])]
    const leftover: Release[] = []
    for (const release of releases) {
      const hashes = new Set(release.info_hashes.map(normalized))
      const index = unmatched.findIndex(old => old.info_hashes.some(hash => hashes.has(normalized(hash))))
      if (index < 0) leftover.push(release)
      else pairs.push([unmatched.splice(index, 1)[0], release])
    }
    for (const release of leftover) {
      const old = unmatched.shift()
      if (old) pairs.push([old, release])
      else added.push(release)
    }
    removed.push(...unmatched)
  }
  for (const [key, releases] of before) if (!after.has(key)) removed.push(...releases)
  return { pairs, added, removed }
}

function bestReleases(result: ResultItem, part: string): Release[] {
  return (result.releases || []).filter(release => release.kind === 'best' && clean(release.part) === part)
}

function releaseReplacement(previous: Release[], next: Release[]): ReleaseChangeDetail['release_replacement'] {
  const wasBest = new Set(previous.map(release => normalized(release.releaseGroup)))
  const isBest = new Set(next.map(release => normalized(release.releaseGroup)))
  const removed = previous.filter(release => !isBest.has(normalized(release.releaseGroup)))
  const added = next.filter(release => !wasBest.has(normalized(release.releaseGroup)))
  if (removed.length !== 1 || added.length !== 1) return undefined
  const [old] = removed,
    [current] = added
  const hashes = (release: Release) => values(release.info_hashes?.filter(isInfoHash))
  const oldHashes = hashes(old),
    newHashes = hashes(current)
  return {
    previous: name(old),
    next: name(current),
    torrent_changed: Boolean(oldHashes && newHashes && oldHashes !== newHashes),
  }
}

/**
 * SeaDex's notes by part key. A season whose parts carry no notes compares its own: an unmatched season's match note,
 * or the notes of a result saved before notes were kept per part.
 */
function notesByPart(result: ResultItem): Map<string, string | null> {
  const noteText = (note: string | null | undefined) => (note?.trim() ? note : null)
  const noted = seasonParts(result).filter(part => noteText(part.notes))
  // The season's own notes say `-` when SeaDex gives none.
  if (!noted.length) return new Map([['', result.notes?.trim() === '-' ? null : noteText(result.notes)]])
  return new Map(noted.map(part => [part.key, noteText(part.notes)]))
}

/** Compare catalog facts only: ownership, selected files, and download state are local. */
export function describeReleaseChanges(previous: ResultItem, current: ResultItem): ReleaseChangeDetail[] {
  const changes: ReleaseChangeDetail[] = []
  // An import changes the remaining files and their size, while the catalog listing stays the same.
  const catalog = (release: Release): Release => {
    const selection = release.episode_selection
    return selection?.scope === 'narrowed'
      ? {
          ...release,
          size: selection.listed_size ?? release.size,
          info_hashes: selection.listed_hashes ?? release.info_hashes,
        }
      : release
  }
  const { pairs, added, removed } = pairReleases(
    (previous.releases || []).map(catalog),
    (current.releases || []).map(catalog),
  )
  const changedBestParts = new Set<string>()
  const parts = new Set([...(previous.releases || []), ...(current.releases || [])].map(release => clean(release.part)))
  for (const part of parts) {
    const oldReleases = bestReleases(previous, part),
      newReleases = bestReleases(current, part)
    const groups = (releases: Release[]) => [...new Set(releases.map(release => clean(release.releaseGroup)))].sort()
    const oldBest = groups(oldReleases),
      newBest = groups(newReleases)
    if (values(oldBest) === values(newBest)) continue
    changedBestParts.add(part)
    const replacement = releaseReplacement(oldReleases, newReleases)
    changes.push({
      kind: newBest.length ? 'best' : 'removed',
      part,
      ...(replacement ? { release_replacement: replacement } : {}),
      description: !newBest.length
        ? `Best release removed: ${oldBest.join(', ')}`
        : oldBest.length
          ? `Best release changed: ${oldBest.join(', ')} → ${newBest.join(', ')}`
          : `New best release: ${newBest.join(', ')}`,
    })
  }
  for (const release of added) {
    const part = clean(release.part)
    if (release.kind !== 'best' || !changedBestParts.has(part))
      changes.push({
        kind: release.kind === 'best' ? 'best' : 'alternative',
        part,
        description: `New ${release.kind === 'best' ? 'best release' : 'alternative'}: ${name(release)}${release.quality ? ` · ${clean(release.quality)}` : ''}`,
      })
  }
  for (const [old, release] of pairs) {
    const part = clean(release.part)
    if (old.kind === 'best' && release.kind === 'alt')
      changes.push({ kind: 'alternative', part, description: `Now an alternative: ${name(release)}` })
    const edits: string[] = []
    if (normalized(old.quality) !== normalized(release.quality))
      edits.push(`Quality: ${clean(old.quality) || 'Unknown'} → ${clean(release.quality) || 'Unknown'}`)
    if (values(old.info_hashes) !== values(release.info_hashes)) edits.push('Torrent changed')
    if (values(old.tags) !== values(release.tags))
      edits.push(`Tags: ${values(old.tags) || 'None'} → ${values(release.tags) || 'None'}`)
    if (Boolean(old.dual_audio) !== Boolean(release.dual_audio))
      edits.push(`Dual audio: ${release.dual_audio ? 'Yes' : 'No'}`)
    if (old.size !== release.size) edits.push('Release size changed')
    if (edits.length) changes.push({ kind: 'updated', part, description: `${name(release)} · ${edits.join('; ')}` })
  }
  for (const release of removed)
    if (!(release.kind === 'best' && changedBestParts.has(clean(release.part)))) {
      changes.push({
        kind: 'removed',
        part: clean(release.part),
        description: `${release.kind === 'best' ? 'Best release' : 'Alternative'} removed: ${name(release)}`,
      })
    }
  const oldNotes = notesByPart(previous),
    newNotes = notesByPart(current)
  for (const part of new Set([...oldNotes.keys(), ...newNotes.keys()])) {
    const oldNote = oldNotes.get(part) ?? null,
      newNote = newNotes.get(part) ?? null
    if (oldNote?.trim().replace(/\r\n/g, '\n') === newNote?.trim().replace(/\r\n/g, '\n')) continue
    changes.push({
      kind: 'updated',
      description: 'SeaDex recommendation notes updated',
      ...(part ? { part } : {}),
      note_change: { previous: oldNote, next: newNote },
    })
  }
  // Named as history shows them: the unnamed part after its season (S02) or as Movie.
  const unavailable = (result: ResultItem) => new Set(unavailableParts(result).map(part => part.name))
  const oldUnavailable = unavailable(previous),
    newUnavailable = unavailable(current)
  for (const part of oldUnavailable)
    if (!newUnavailable.has(part)) changes.push({ kind: 'updated', part, description: `${part} now covered` })
  for (const part of newUnavailable)
    if (!oldUnavailable.has(part))
      changes.push({ kind: 'removed', part, description: `${part} no longer available on SeaDex` })
  return changes
}

/**
 * A season that held its best release and no longer does, although SeaDex still recommends
 * the same releases. The cause is in the library: Sonarr or Radarr replaced the files, or
 * they stopped matching the listed release. A changed recommendation is never a regression.
 */
export function describeRegression(previous: ResultItem, current: ResultItem): ReleaseChangeDetail | null {
  // Whether the season held its best release is a fact about the catalog and the library, whatever the user ignored.
  if (seasonStatusWithoutIgnores(previous).kind !== 'best' || !upgradeAvailable(current)) return null
  if (describeReleaseChanges(previous, current).some(change => !change.note_change)) return null
  const groups = (result: ResultItem) =>
    [...new Set((result.have || []).map(clean).filter(Boolean))].sort((left, right) => left.localeCompare(right))
  const before = groups(previous),
    after = groups(current)
  const renamed = values(before) !== values(after)
  if (!renamed && (previous.local_size || 0) === (current.local_size || 0)) return null
  return {
    kind: 'regression',
    description: renamed
      ? `Your files changed: ${before.join(', ') || 'none'} → ${after.join(', ') || 'none'}`
      : 'Your files changed and no longer match the best release',
  }
}
