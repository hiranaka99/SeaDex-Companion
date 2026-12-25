import type {
  SeaDexPartListing,
  PartOutcome,
  Release,
  ReleaseChangeDetail,
  ResultItem,
  SeaDexCopy,
  SeaDexRelease,
} from '../shared/contracts.js'
import { listedHashes } from '../shared/download-plan.js'
import { VIDEO_FILE } from '../shared/releases.js'
import { isUnmatched, sameGroup, seasonParts } from '../shared/season-parts.js'
import { trackerKey } from '../shared/send-routes.js'
import { episodeKey, listedFiles, numberedEpisodes, type EpisodeFile } from './episode-map.js'
import type { ReleaseCandidate, SeaDexEntry } from './types.js'

/** Holds nothing the library or the release preferences decide, so neither can be reported as a SeaDex change. */
interface SeaDexListing extends ListingReading {
  offers: PartOffer[]
}

interface ListingReading {
  saved: boolean
  releases: ListedRelease[]
  notes: Map<string, string | null>
}

interface PartOffer {
  key: string
  name: string
  offer: Exclude<PartOutcome, 'outside_preferences'>
}

interface ListedRelease extends SeaDexRelease {
  part: string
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

export function seadexPartListing(entry: SeaDexEntry | undefined): SeaDexPartListing {
  return {
    releases: groupCopies(entry?.releases || []).map(seadexRelease),
    ...(entry?.notes ? { notes: entry.notes } : {}),
  }
}

function groupCopies(releases: readonly ReleaseCandidate[]): ReleaseCandidate[][] {
  const listed: ReleaseCandidate[][] = []
  for (const release of releases) {
    const copies = listed.find(others =>
      others.every(other => trackerKey(other.tracker) !== trackerKey(release.tracker) && isCopy(other, release)),
    )
    if (copies) copies.push(release)
    else listed.push([release])
  }
  return listed
}

const preferredCopy = (copies: readonly ReleaseCandidate[]): ReleaseCandidate =>
  copies.find(copy => listedHashes(copy).length > 0) ?? copies[0]

function isCopy(left: ReleaseCandidate, right: ReleaseCandidate): boolean {
  if (!sameGroup(left.releaseGroup, right.releaseGroup)) return false
  const videos = (release: ReleaseCandidate) =>
    listedFiles(release).filter(file => VIDEO_FILE.test(file.name) && file.length > 0)
  const [smaller, larger] = [videos(left), videos(right)].sort((one, other) => one.length - other.length)
  const unmatched = smaller.map(file => file.length)
  const extras = new Set(
    larger.filter(file => {
      const index = unmatched.indexOf(file.length)
      if (index >= 0) unmatched.splice(index, 1)
      return index < 0
    }),
  )
  if (!smaller.length || unmatched.length) return false
  if (!extras.size) return true
  // Both copies' episodes are read from the larger one's names, as a tracker can number the same files otherwise.
  const episodes = numberedEpisodes(larger)
  const regular = episodes.filter(({ episode }) => episode.season !== 0)
  const judged = regular.length ? regular : episodes
  const shared = new Set(judged.filter(({ file }) => !extras.has(file)).flatMap(episodeKeys))
  return shared.size > 0 && judged.flatMap(episodeKeys).every(key => shared.has(key))
}

const episodeKeys = ({ episode: { season, episode, last = episode } }: EpisodeFile): string[] =>
  Array.from({ length: last - episode + 1 }, (_, index) => episodeKey({ season, episode: episode + index }))

function seadexRelease(copies: readonly ReleaseCandidate[]): SeaDexRelease {
  const listed = preferredCopy(copies)
  const others = copies.filter(copy => copy !== listed)
  return {
    group: listed.releaseGroup,
    ...listedTerms(listed),
    quality: listed.quality,
    tags: [...listed.tags],
    ...(others.length ? { copies: others.map(listedTerms) } : {}),
  }
}

const listedTerms = (release: ReleaseCandidate): SeaDexCopy => ({
  tracker: release.tracker,
  best: release.is_best,
  dual_audio: Boolean(release.dual_audio),
  size: release.size,
  torrents: listedHashes(release),
})

/** `publicOnly` says that either scan ran in public-tracker mode. */
export function listingChanges(
  previous: ResultItem,
  current: ResultItem,
  { publicOnly, settingsChanged }: { publicOnly: boolean; settingsChanged: boolean },
): ListingChanges {
  const leaveOutPrivate = publicOnly && !isUnmatched(previous) && !isUnmatched(current)
  // Results saved by 3.6.3 or earlier have no saved listing, and one read from release rows compares only with another.
  const saved = [previous, current].every(hasSavedListing)
  const read = saved ? savedListing : rowListing
  const before = listingOf(previous, read(previous), leaveOutPrivate)
  const after = listingOf(current, read(current), leaveOutPrivate)
  return compareListings(before, settingsChanged && !saved ? withEarlierMarks(before, after) : after)
}

/**
 * The uploads SeaDex lists on other terms now, or `null` where either season was saved without its listing. Quality
 * and tags are left out, as neither decides a target.
 */
export function editedReleases(
  previous: ResultItem,
  current: ResultItem,
): Pick<ListedRelease, 'part' | 'group' | 'tracker' | 'best'>[] | null {
  if (![previous, current].every(hasSavedListing)) return null
  const [before, after] = [previous, current].map(
    season =>
      new Map(
        savedListing(season)
          .releases.flatMap(release => [release, ...(release.copies ?? []).map(copy => ({ ...release, ...copy }))])
          .map(upload => [
            JSON.stringify([slot(upload), upload.best, upload.dual_audio, upload.size, values(upload.torrents)]),
            upload,
          ]),
      ),
  )
  const missingFrom = (releases: typeof before, others: typeof before) =>
    [...releases].filter(([terms]) => !others.has(terms)).map(([, release]) => release)
  return [...missingFrom(before, after), ...missingFrom(after, before)]
}

function hasSavedListing(season: ResultItem): boolean {
  const parts = seasonParts(season)
  return parts.length > 0 && parts.every(part => part.seadexListing)
}

function listingOf(season: ResultItem, reading: ListingReading, leaveOutPrivate: boolean): SeaDexListing {
  const { releases } = reading
  const isListed = (release: ListedRelease) => !leaveOutPrivate || release.torrents.length > 0
  return {
    ...reading,
    releases: releases.filter(isListed),
    offers: seasonParts(season).map(({ key, name, outcome }) => {
      const ofPart = releases.filter(release => release.part === clean(key))
      if (ofPart.length && outcome !== 'none_in_scope')
        return { key, name, offer: ofPart.some(isListed) ? 'listed' : 'private_only' }
      return { key, name, offer: outcome === 'outside_preferences' ? 'listed' : outcome }
    }),
  }
}

const noteText = (note: string | null | undefined) => (note?.trim() ? note : null)

const savedListing = (season: ResultItem): ListingReading => ({
  saved: true,
  releases: seasonParts(season).flatMap(({ key, seadexListing }) =>
    (seadexListing?.releases || []).map(release => ({
      ...release,
      part: clean(key),
      group: clean(release.group),
      tracker: clean(release.tracker),
      quality: clean(release.quality),
    })),
  ),
  notes: new Map(seasonParts(season).map(({ key, seadexListing }) => [key, noteText(seadexListing?.notes)])),
})

const rowListing = (season: ResultItem): ListingReading => ({
  saved: false,
  releases: season.releases.map(listedRelease),
  notes: notesByPart(season),
})

function listedRelease(release: Release): ListedRelease {
  return {
    part: clean(release.part),
    group: clean(release.releaseGroup),
    tracker: clean(release.tracker),
    best: release.kind === 'best',
    quality: clean(release.quality),
    tags: release.tags,
    dual_audio: Boolean(release.dual_audio),
    size: release.listed_size ?? release.size,
    torrents: listedHashes(release),
  }
}

function notesByPart(season: ResultItem): Map<string, string | null> {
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
  const removed = soleRelease(missingFrom(previous, current))
  const added = soleRelease(missingFrom(current, previous))
  if (!removed || !added) return undefined
  const [oldHashes, newHashes] = [removed, added].map(release => values(release.torrents))
  return {
    previous: name(removed),
    next: name(added),
    torrent_changed: Boolean(oldHashes && newHashes && oldHashes !== newHashes),
  }
}

/** One group's copies on several trackers, which are listed apart when their episodes differ, stand for one release. */
function soleRelease(releases: ListedRelease[]): ListedRelease | undefined {
  const distinct = (key: 'group' | 'tracker') => new Set(releases.map(release => normalized(release[key]))).size
  if (distinct('group') !== 1 || distinct('tracker') !== releases.length) return undefined
  return releases.find(release => release.torrents.length > 0) ?? releases[0]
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
  if (old.dual_audio !== release.dual_audio) edits.push(`Dual audio: ${release.dual_audio ? 'Yes' : 'No'}`)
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
  // Rows give a part without a public release its notes only while the library holds its private one.
  const readFromHeldRow = (key: string) =>
    [previous, current].every(
      ({ saved, offers }) => !saved && offers.find(part => part.key === key)?.offer === 'private_only',
    )
  const text = (note: string | null) => note?.trim().replace(/\r\n/g, '\n')
  return [...new Set([...previous.notes.keys(), ...current.notes.keys()])].flatMap((part): ReleaseChangeDetail[] => {
    const before = previous.notes.get(part) ?? null
    const after = current.notes.get(part) ?? null
    if (text(before) === text(after)) return []
    if ((!before || !after) && readFromHeldRow(part)) return []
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
