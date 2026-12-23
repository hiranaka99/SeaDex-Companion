import type { PartOutcome, Release, ReleaseChangeDetail, ResultItem } from '../shared/contracts.js'
import { isDownloadable } from '../shared/download-plan.js'
import { isInfoHash } from '../shared/ids.js'
import { listedHashes } from '../shared/releases.js'
import { isUnmatched, seasonParts } from '../shared/season-parts.js'

/** Holds nothing the library or the release preferences decide, so neither can be reported as a SeaDex change. */
interface SeaDexListing {
  releases: ListedRelease[]
  offers: PartOffer[]
  notes: Map<string, string | null>
}

interface PartOffer {
  key: string
  name: string
  offer: Exclude<PartOutcome, 'outside_preferences'>
}

interface ListedRelease {
  part: string
  group: string
  tracker: string
  best: boolean
  quality: string
  tags: string[]
  dualAudio: boolean
  size: number
  torrents: string[]
}

export interface ListingChanges {
  changes: ReleaseChangeDetail[]
  newBest: string[]
}

const clean = (value: string | undefined | null) => (value || '').trim().replace(/\s+/g, ' ')
const normalized = (value: string | undefined | null) => clean(value).toLowerCase()
const values = (items: string[]) => [...new Set(items.map(normalized).filter(Boolean))].sort().join(', ')
const slot = (release: ListedRelease) =>
  JSON.stringify([normalized(release.part), normalized(release.group), normalized(release.tracker)])
const name = (release: ListedRelease) =>
  `${release.group || 'Unknown group'}${release.tracker ? ` (${release.tracker})` : ''}`

/** `publicOnly` says that either scan ran in public-tracker mode. */
export function listingChanges(
  previous: ResultItem,
  current: ResultItem,
  { publicOnly, settingsChanged }: { publicOnly: boolean; settingsChanged: boolean },
): ListingChanges {
  // Public-tracker mode lists a private release only while the library holds it, so it says nothing about SeaDex.
  const leaveOutPrivate = publicOnly && !isUnmatched(previous) && !isUnmatched(current)
  const before = listingOf(previous, leaveOutPrivate)
  const after = listingOf(current, leaveOutPrivate)
  return compareListings(before, settingsChanged ? withEarlierMarks(before, after) : after)
}

function listingOf(season: ResultItem, leaveOutPrivate: boolean): SeaDexListing {
  const isListed = (release: Release) => !leaveOutPrivate || isDownloadable({ info_hashes: listedHashes(release) })
  return {
    releases: season.releases.filter(isListed).map(listedRelease),
    offers: seasonParts(season).map(({ key, name, outcome, releases }) => {
      const onlyPrivate = releases.length > 0 && !releases.some(({ release }) => isListed(release))
      return { key, name, offer: onlyPrivate ? 'private_only' : outcome === 'outside_preferences' ? 'listed' : outcome }
    }),
    notes: notesByPart(season),
  }
}

function listedRelease(release: Release): ListedRelease {
  const selection = release.episode_selection
  return {
    part: clean(release.part),
    group: clean(release.releaseGroup),
    tracker: clean(release.tracker),
    best: release.kind === 'best',
    quality: clean(release.quality),
    tags: release.tags,
    dualAudio: Boolean(release.dual_audio),
    size: (selection?.scope === 'narrowed' ? selection.listed_size : undefined) ?? release.size,
    torrents: listedHashes(release),
  }
}

function notesByPart(season: ResultItem): Map<string, string | null> {
  const noteText = (note: string | null | undefined) => (note?.trim() ? note : null)
  const noted = seasonParts(season).filter(part => noteText(part.notes))
  if (!noted.length) return new Map([['', season.notes?.trim() === '-' ? null : noteText(season.notes)]])
  return new Map(noted.map(part => [part.key, noteText(part.notes)]))
}

/** Where SeaDex marks no release the settings allow, the settings choose which one the results mark best. */
function withEarlierMarks(previous: SeaDexListing, current: SeaDexListing): SeaDexListing {
  const earlier = new Map(
    pairReleases(previous.releases, current.releases).pairs.map(([old, release]) => [release, old]),
  )
  return {
    ...current,
    releases: current.releases.map(release => ({ ...release, best: earlier.get(release)?.best ?? release.best })),
  }
}

function compareListings(previous: SeaDexListing, current: SeaDexListing): ListingChanges {
  const best = bestChanges(previous, current)
  const { pairs, added, removed } = pairReleases(previous.releases, current.releases)
  return {
    changes: [
      ...best.changes,
      ...added.filter(release => !(release.best && best.changedParts.has(release.part))).map(describeAdded),
      ...pairs.flatMap(([old, release]) => describeEdits(old, release)),
      ...removed.filter(release => !(release.best && best.changedParts.has(release.part))).map(describeRemoved),
      ...noteChanges(previous, current),
      ...offerChanges(previous, current),
    ],
    newBest: best.newBest,
  }
}

function bestChanges(previous: SeaDexListing, current: SeaDexListing) {
  const changes: ReleaseChangeDetail[] = []
  const changedParts = new Set<string>()
  const newBest = new Set<string>()
  const parts = new Set([...previous.releases, ...current.releases].map(release => release.part))
  for (const part of parts) {
    const bestOf = (listing: SeaDexListing) => listing.releases.filter(release => release.best && release.part === part)
    const groups = (releases: ListedRelease[]) => [...new Set(releases.map(release => release.group))].sort()
    const before = bestOf(previous)
    const after = bestOf(current)
    const [oldGroups, newGroups] = [groups(before), groups(after)]
    if (values(oldGroups) === values(newGroups)) continue
    changedParts.add(part)
    const known = new Set(oldGroups.map(normalized))
    for (const group of newGroups) if (group && !known.has(normalized(group))) newBest.add(group)
    const replacement = releaseReplacement(before, after)
    changes.push({
      kind: newGroups.length ? 'best' : 'removed',
      part,
      ...(replacement ? { release_replacement: replacement } : {}),
      description: !newGroups.length
        ? `Best release removed: ${oldGroups.join(', ')}`
        : oldGroups.length
          ? `Best release changed: ${oldGroups.join(', ')} → ${newGroups.join(', ')}`
          : `New best release: ${newGroups.join(', ')}`,
    })
  }
  return { changes, changedParts, newBest: [...newBest] }
}

function releaseReplacement(
  previous: ListedRelease[],
  current: ListedRelease[],
): ReleaseChangeDetail['release_replacement'] {
  const missingFrom = (releases: ListedRelease[], others: ListedRelease[]) => {
    const groups = new Set(others.map(release => normalized(release.group)))
    return releases.filter(release => !groups.has(normalized(release.group)))
  }
  const removed = missingFrom(previous, current)
  const added = missingFrom(current, previous)
  if (removed.length !== 1 || added.length !== 1) return undefined
  const [oldHashes, newHashes] = [removed[0], added[0]].map(release => values(release.torrents.filter(isInfoHash)))
  return {
    previous: name(removed[0]),
    next: name(added[0]),
    torrent_changed: Boolean(oldHashes && newHashes && oldHashes !== newHashes),
  }
}

function sharesTorrent(left: ListedRelease, right: ListedRelease): boolean {
  const hashes = new Set(right.torrents.map(normalized))
  return left.torrents.some(hash => hashes.has(normalized(hash)))
}

const sameSize = (left: ListedRelease, right: ListedRelease): boolean => left.size === right.size

function pairReleases(
  previous: ListedRelease[],
  current: ListedRelease[],
): { pairs: [ListedRelease, ListedRelease][]; added: ListedRelease[]; removed: ListedRelease[] } {
  const pairs: [ListedRelease, ListedRelease][] = []
  const added: ListedRelease[] = []
  const removed: ListedRelease[] = []
  const bySlot = (releases: ListedRelease[]) => {
    const slots = new Map<string, ListedRelease[]>()
    for (const release of releases) slots.set(slot(release), [...(slots.get(slot(release)) || []), release])
    return slots
  }
  const before = bySlot(previous)
  const after = bySlot(current)
  for (const [key, releases] of after) {
    const unmatched = [...(before.get(key) || [])]
    let leftover = releases
    for (const matches of [sharesTorrent, sameSize, () => true]) {
      leftover = leftover.filter(release => {
        const index = unmatched.findIndex(old => matches(old, release))
        if (index >= 0) pairs.push([unmatched.splice(index, 1)[0], release])
        return index < 0
      })
    }
    added.push(...leftover)
    removed.push(...unmatched)
  }
  for (const [key, releases] of before) if (!after.has(key)) removed.push(...releases)
  return { pairs, added, removed }
}

const describeAdded = (release: ListedRelease): ReleaseChangeDetail => ({
  kind: release.best ? 'best' : 'alternative',
  part: release.part,
  description: `New ${release.best ? 'best release' : 'alternative'}: ${name(release)}${release.quality ? ` · ${release.quality}` : ''}`,
})

const describeRemoved = (release: ListedRelease): ReleaseChangeDetail => ({
  kind: 'removed',
  part: release.part,
  description: `${release.best ? 'Best release' : 'Alternative'} removed: ${name(release)}`,
})

function describeEdits(old: ListedRelease, release: ListedRelease): ReleaseChangeDetail[] {
  const { part } = release
  const edits: string[] = []
  if (normalized(old.quality) !== normalized(release.quality))
    edits.push(`Quality: ${old.quality || 'Unknown'} → ${release.quality || 'Unknown'}`)
  if (values(old.torrents) !== values(release.torrents)) edits.push('Torrent changed')
  if (values(old.tags) !== values(release.tags))
    edits.push(`Tags: ${values(old.tags) || 'None'} → ${values(release.tags) || 'None'}`)
  if (old.dualAudio !== release.dualAudio) edits.push(`Dual audio: ${release.dualAudio ? 'Yes' : 'No'}`)
  if (old.size !== release.size) edits.push('Release size changed')
  return [
    ...(old.best && !release.best
      ? [{ kind: 'alternative' as const, part, description: `Now an alternative: ${name(release)}` }]
      : []),
    ...(edits.length
      ? [{ kind: 'updated' as const, part, description: `${name(release)} · ${edits.join('; ')}` }]
      : []),
  ]
}

function noteChanges(previous: SeaDexListing, current: SeaDexListing): ReleaseChangeDetail[] {
  // A part without a public release has notes only while the library holds its private one.
  const privateOnly = (key: string) =>
    [previous, current].every(({ offers }) => offers.find(part => part.key === key)?.offer === 'private_only')
  const text = (note: string | null) => note?.trim().replace(/\r\n/g, '\n')
  return [...new Set([...previous.notes.keys(), ...current.notes.keys()])].flatMap((part): ReleaseChangeDetail[] => {
    const before = previous.notes.get(part) ?? null
    const after = current.notes.get(part) ?? null
    if (text(before) === text(after)) return []
    if ((!before || !after) && privateOnly(part)) return []
    return [
      {
        kind: 'updated',
        description: 'SeaDex recommendation notes updated',
        ...(part ? { part } : {}),
        note_change: { previous: before, next: after },
      },
    ]
  })
}

function offerChanges(previous: SeaDexListing, current: SeaDexListing): ReleaseChangeDetail[] {
  const unavailable = ({ offers }: SeaDexListing) =>
    new Set(offers.filter(part => part.offer !== 'listed').map(part => part.name))
  const before = unavailable(previous)
  const after = unavailable(current)
  return [
    ...[...before]
      .filter(part => !after.has(part))
      .map(part => ({ kind: 'updated' as const, part, description: `${part} now covered` })),
    ...[...after]
      .filter(part => !before.has(part))
      .map(part => ({ kind: 'removed' as const, part, description: `${part} no longer available on SeaDex` })),
  ]
}
