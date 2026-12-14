// The release actions of one card: everything its release rows show about sending their releases, every action they
// offer, and what the card says of its seasons and of the title as a whole (`season-summary.ts`, `title-summary.ts`).
// The card creates one store, feeds it the card's seasons, configuration and whether Details is open (`sync`), and
// renders its snapshot; the views send commands and never derive a send themselves.
//
// The store reaches the outside world only through `ReleaseActionsPorts`: the single review and send, Usenet
// availability, download progress and controls, the title file manifests, and the card itself. The browser's adapter
// is in `useReleaseActions.ts`; the tests use an in-memory one.

import { downloadCategory } from '../../shared/arr-instances.js'
import {
  leadsSelection,
  requiresWholeRelease,
  normalizeTorrentPath as normalizeFile,
  releaseForbidden,
  releaseOffered,
  targetKey,
} from '../../shared/download-plan.js'
import { releaseOwned, releaseOwnership } from '../../shared/release-ownership.js'
import { wholeRelease, wholeReleaseOf, wholeTransfer } from '../../shared/split-season.js'
import { estimateDownloads } from '../../shared/download-estimate.js'
import { fileSummary, namedFiles, namesEveryFile, totalBytes, type AnyTorrent } from '../../shared/file-summaries.js'
import { bundledSpecialLabel, episodeNumbersLabel, episodeRangeLabel, releaseIdentity } from '../../shared/releases.js'
import { EPISODE_MISFIT_TITLE, episodeMisfitDetail, wrongEpisodesNote } from '../../shared/episode-order.js'
import type { UsenetAvailabilityResult, UsenetCandidate } from '../../shared/usenet-contracts.js'
import type { DownloadPhase, DownloadProgress } from '../../shared/download-contracts.js'
import { DEFAULT_TRACKER_MODE } from '../../shared/settings.js'
import { seasonParts, type SeasonPart } from '../../shared/season-parts.js'
import { errorMessage } from '../../shared/errors.js'
import type {
  DiskSpaceCheck,
  DownloadAction,
  DownloadProtocol,
  preflightDownload,
  SelectionInput,
  sendDownload,
} from './api.js'
import {
  clientName,
  importUnsettled,
  phaseLabel,
  protocolClientName,
  toDownloadEntry,
  type DownloadEntry,
} from './download-entry.js'
import { currentDownloadAssociations, type DownloadsBySeason } from './download-store.js'
import type { PreciseKind, Reading } from '../../shared/season-status.js'
import { browserSendRoutes, type BrowserSendRoutes, type ReleaseSendRoute } from './send-routes.js'
import type { Config, GroupedCard, Release, ResultItem } from './types.js'
import type { AnyRelease } from '../../shared/contracts.js'
import {
  inspectedRelease,
  LOADING,
  seasonFilesOf,
  titleKeysOf,
  type Loadable,
  type TitleFilesCache,
} from './title-files.js'
import {
  availabilityErrors,
  availabilityKey,
  type AvailabilitySnapshot,
  type observeUsenetAvailability,
} from './usenet-observation.js'
import {
  candidateChoosable,
  candidateConfirmText,
  candidateFacts,
  candidateFinding,
  candidatesIntro,
  checkBlockedReason,
  describeUsenet,
  type CandidateFinding,
  type UsenetInfo,
} from './usenet-review.js'
import { formatBytes, sameValues, seasonLabel, sizeDelta } from './utils.js'
import { seasonSummary, type PartReleases, type SeasonSummary } from './season-summary.js'
import { titleSummary, type TitleSummary } from './title-summary.js'

/**
 * A value worked out from one release alone, kept with the release object. A card's releases are never changed in
 * place: a new scan or a refreshed result brings new objects, so a kept value can never outlive what it was read from.
 */
function perRelease<T>(derive: (release: AnyRelease) => T): (release: AnyRelease) => T {
  const kept = new WeakMap<AnyRelease, { value: T }>()
  return release => {
    let found = kept.get(release)
    if (!found) kept.set(release, (found = { value: derive(release) }))
    return found.value
  }
}

/** The release's identity (`releaseIdentity`), worked out once per release. */
const identityOf = perRelease(releaseIdentity)

/**
 * The release's Usenet availability, when the answer is about this very release. SeaDex can replace the release at
 * an index while an older answer is still cached, and that answer must not decide the new release's send.
 */
const currentAvailability = (
  byRelease: Record<number, UsenetAvailabilityResult> | undefined,
  release: Release,
  index: number,
): UsenetAvailabilityResult | undefined =>
  byRelease?.[index]?.identity === identityOf(release) ? byRelease[index] : undefined

/** The files a torrent send of this release covers, and how sure their size is. */
export interface ReleaseFileScope {
  /** Release preferences picked some of the release's files. */
  selected: boolean
  /** The size is known to the byte. */
  exact: boolean
  bytes: number
  /** An estimate of the whole release when its file list is incomplete. */
  approximateBytes: number | null
  /** How many files the send covers, known even where `files` does not name each one. */
  count: number
  /** `files` names every file the send covers, not only those of the season scope the release carries. */
  allNamed: boolean
  files: { name: string; size: number | null }[]
}

/**
 * What a send of the release covers. A library release names only its season scope's files, enough for the counts and
 * sizes; the release with its title manifest's lists (`inspectedRelease`) names every file, as Release details
 * inspect them.
 */
function releaseFileScope(rel: AnyRelease): ReleaseFileScope {
  const estimate = estimateDownloads([{ release: rel, category: '' }])
  const privateSources = rel.torrent_available ? [] : rel.private_sources || []
  const selectedByKey = new Map((rel.selected_files || []).map(name => [normalizeFile(name), name]))
  const selected = [...selectedByKey.values()]
  // SeaDex lists a private torrent's files with exact sizes, even without its hash. A season scope's files are listed
  // by name; the whole torrent's size comes from its summary.
  const privateBytes = privateSources.some(source => fileSummary(source).file_count > 0)
    ? selected.length
      ? privateSources
          .flatMap(namedFiles)
          .filter(file => selectedByKey.has(normalizeFile(file.name)))
          .reduce((sum, file) => sum + file.length, 0)
      : totalBytes(privateSources)
    : null
  const exact =
    privateBytes !== null ||
    (estimate.torrents.length > 0 && estimate.unknown_torrents === 0 && estimate.approximate_torrents === 0)
  const catalogs = new Map<string, { name: string; sizes: number[] }>()
  const hashes = new Set(rel.info_hashes.map(hash => hash.toLowerCase()))
  const lists = [
    ...(rel.torrent_files || []).filter(catalog => hashes.has(catalog.hash.toLowerCase())),
    ...privateSources,
  ]
  for (const list of lists) {
    for (const file of namedFiles(list)) {
      const key = normalizeFile(file.name)
      const current = catalogs.get(key) || { name: file.name, sizes: [] }
      current.sizes.push(file.length)
      catalogs.set(key, current)
    }
  }
  const names = selected.length ? selected : [...catalogs.values()].map(file => file.name)
  // Files listed under one path count once. A library release names only its season scope's files, and then no two of
  // its lists share a path (`server/results-view.ts` names every file otherwise), so their summaries count them.
  const everyNamed = lists.every(namesEveryFile)
  return {
    selected: selected.length > 0,
    count: selected.length
      ? selected.length
      : everyNamed
        ? catalogs.size
        : lists.reduce((sum, list) => sum + fileSummary(list).file_count, 0),
    allNamed: Boolean(selected.length) || everyNamed,
    exact,
    bytes: privateBytes ?? estimate.new_bytes,
    approximateBytes:
      !selected.length && estimate.unknown_torrents === 0 && estimate.torrents.length > 0 ? estimate.new_bytes : null,
    files: names.map(name => {
      const sizes = catalogs.get(normalizeFile(name))?.sizes || []
      const size = sizes.length === 1 && Number.isSafeInteger(sizes[0]) && sizes[0] >= 0 ? sizes[0] : null
      return { name, size }
    }),
  }
}

/** The release's file scope, worked out once per release. */
const fileScopeOf = perRelease(releaseFileScope)
/** The file scope of a whole release, without the season narrowing. */
const wholeFileScopeOf = perRelease(rel => releaseFileScope(wholeRelease(rel)))
/** The episodes a torrent send of the release covers, as "Eps 13–24"; null where its files do not all name one. */
const episodesOf = perRelease(rel => episodeRangeLabel(fileScopeOf(rel).files.map(file => file.name)))
/** The same for a whole release; null for a library release, which names only its season scope's files. */
const wholeEpisodesOf = perRelease(rel => {
  const scope = wholeFileScopeOf(rel)
  return scope.allNamed ? episodeRangeLabel(scope.files.map(file => file.name)) : null
})

/**
 * The release Release details inspect: on its way with its title manifest, failed, or in. A result saved before results
 * named their library title has no manifest; its own release, which the library results name in full, is inspected.
 */
type Inspection = Loadable<{ release: AnyRelease }>

/** What a release row's download button offers, decided in one place. */
export interface SendVerdict {
  /** The protocol a send uses. */
  protocol: DownloadProtocol
  label: string
  /** A send can start: nothing of this release is in a client yet and the protocol can receive it. */
  enabled: boolean
  /** Where an enabled send goes, or why the release cannot be sent. */
  reason: string
  /** The row's recommended next step: the release leading its wanted episodes (`recommendedReleases`). */
  recommended: boolean
  /** What an enabled send covers and where it goes; empty when no send is possible. */
  facts: string
}

/**
 * The category the server files a send of this result under, as the row names it. A blank category, or an instance
 * that no longer exists, sends the release without one.
 */
function categoryPhrase(config: Config | null, result: ResultItem, protocol: DownloadProtocol): string {
  const category = config ? downloadCategory(config, result, protocol) : ''
  return category ? `(category: ${category})` : 'without a category'
}

interface SendVerdictInput {
  result: ResultItem
  release: Release
  config: Config | null
  sendRoutes: BrowserSendRoutes
  /** The send route of the send the verdict is for: the season's files, or for `wholeReleaseVerdict` the whole release. */
  sendRoute: ReleaseSendRoute
  /** The release's Usenet availability, already checked against its identity. */
  availability?: UsenetAvailabilityResult
  transfers: DownloadEntry[]
  /** The releases whose buttons lead, from `recommendedReleases`; derived from the result alone otherwise. */
  recommended?: ReadonlySet<number>
  /** The release with its title manifest's file lists, which name its episodes; null while they are not in. */
  inspected: AnyRelease | null
}

/**
 * The release per target whose download button leads: your preferred target, else SeaDex's best
 * release. When several qualify, the first one that can be sent wins, then SeaDex's own order. Owned and excluded
 * releases never lead, so a part with nothing worth sending recommends nothing.
 */
function recommendedReleases(
  result: ResultItem,
  sendable: (release: Release, index: number) => boolean = () => true,
): Set<number> {
  const leaders = new Map<string, number>()
  result.releases.forEach((rel, index) => {
    if (releaseOwned(rel) || !releaseOffered(rel)) return
    const part = targetKey(rel)
    const targeted = result.releases.some(other => leadsSelection(other) && targetKey(other) === part)
    if (targeted ? !leadsSelection(rel) : rel.kind !== 'best') return
    const current = leaders.get(part)
    if (current === undefined || (!sendable(result.releases[current], current) && sendable(rel, index)))
      leaders.set(part, index)
  })
  return new Set(leaders.values())
}

/**
 * What sets a release apart from the one recommended over it, as "Dual Audio · 2160p vs 1080p · 1.3 GB vs 200 B";
 * null when SeaDex lists nothing that tells them apart.
 */
function releaseDifference(rel: Release, leader: Release): string | null {
  const features = (release: Release) =>
    new Set(
      [...(release.dual_audio ? ['Dual Audio'] : []), ...(release.tags || [])].filter(
        tag => tag.trim().toLowerCase() !== 'best',
      ),
    )
  const own = features(rel)
  const theirs = features(leader)
  const sizes = [formatBytes(rel.size) || '0 B', formatBytes(leader.size) || '0 B']
  const parts = [
    ...[...own].filter(tag => !theirs.has(tag)),
    ...[...theirs].filter(tag => !own.has(tag)).map(tag => `no ${tag}`),
    rel.quality && leader.quality && rel.quality !== leader.quality ? `${rel.quality} vs ${leader.quality}` : null,
    rel.size > 0 && leader.size > 0 && sizes[0] !== sizes[1] ? `${sizes[0]} vs ${sizes[1]}` : null,
    rel.torrent_available !== leader.torrent_available
      ? rel.torrent_available
        ? 'public magnet'
        : 'private tracker'
      : null,
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : null
}

function sendVerdict({
  result: r,
  release: rel,
  config,
  sendRoutes,
  sendRoute,
  availability,
  transfers,
  recommended: leaders = recommendedReleases(r),
  inspected,
}: SendVerdictInput): SendVerdict {
  const fileScope = fileScopeOf(rel)
  const active = transfers.filter(transfer => transfer.phase !== 'complete')
  const complete = transfers.length > 0 && active.length === 0
  const inClient = active.length > 0
  const protocol = sendRoute.protocol
  const usable = protocol === 'torrent' ? sendRoute.torrent.open : sendRoute.usenet.sendable
  const enabled = !inClient && !complete && usable
  const owned = releaseOwned(rel)
  const categoryNote = categoryPhrase(config, r, protocol)
  const fileCount = `${fileScope.count} selected file${fileScope.count === 1 ? '' : 's'}`

  const reason = complete
    ? `Download completed in ${clientName(transfers[0].client)}`
    : inClient
      ? `${phaseLabel(active[0].phase)} in ${clientName(active[0].client)}`
      : !usable && sendRoute.blocked
        ? sendRoute.blocked
        : protocol === 'usenet' && sendRoute.usenet.refused
          ? sendRoute.usenet.refused
          : protocol === 'usenet'
            ? usable
              ? `Send this release to SABnzbd ${categoryNote}`
              : usenetDetail(rel, sendRoutes, availability) || 'Usenet is not available for this release'
            : rel.torrent_available
              ? `Send this release to qBittorrent ${categoryNote}`
              : sendRoute.torrent.viaProwlarr
                ? `Find this release on ${rel.tracker.trim() || 'its tracker'} through Prowlarr, check its files, and send it to qBittorrent ${categoryNote}`
                : 'No magnet available (private tracker)'
  const label = complete
    ? 'Download completed'
    : inClient
      ? phaseLabel(active[0].phase)
      : !usable
        ? protocol === 'usenet'
          ? sendRoute.usenet.refused
            ? rel.episode_selection?.scope
              ? 'Episodes require a torrent'
              : 'Season alone not on Usenet'
            : 'Usenet unavailable'
          : 'Unavailable'
        : protocol === 'usenet'
          ? owned
            ? 'Re-download on Usenet'
            : 'Download on Usenet'
          : fileScope.selected
            ? `${owned ? 'Re-download' : 'Download'} ${fileScope.count} file${fileScope.count === 1 ? '' : 's'}`
            : owned
              ? 'Re-download'
              : 'Download release'
  // Movies have no episodes; a number in a movie's filename is a version, year or audio layout.
  const episodes = r.arr === 'Sonarr' && inspected ? episodesOf(inspected) : null
  const facts = enabled
    ? [
        protocol === 'usenet' ? 'Whole Usenet source' : fileScope.selected ? fileCount : 'Whole release',
        protocol === 'torrent' ? episodes : null,
        protocol === 'torrent' && sendRoute.torrent.viaProwlarr ? 'found through Prowlarr' : null,
        // A Usenet source always arrives whole, so its category is the one detail left to say.
        protocol === 'usenet' ? `to SABnzbd ${categoryNote}` : `to ${protocolClientName(protocol)}`,
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  // Owned and excluded releases stay available but never look like the next step.
  const recommended = leaders.has(r.releases.indexOf(rel))
  return { protocol, label, enabled, reason, recommended, facts }
}

/** "Season 2", "Seasons 1–16", or "Seasons 1, 3 and 5" for seasons that do not follow on. */
function seasonsLabel(seasons: number[]): string {
  const sorted = [...new Set(seasons)].sort((left, right) => left - right)
  if (sorted.length === 1) return `Season ${sorted[0]}`
  const contiguous = sorted.every((season, index) => index === 0 || season === sorted[index - 1] + 1)
  const last = sorted[sorted.length - 1]
  if (contiguous) return `Seasons ${sorted[0]}–${last}`
  return `Seasons ${sorted.slice(0, -1).join(', ')} and ${last}`
}

/**
 * The whole-release button sends every file, including episodes outside the selection or split season. `sendRoute` is the whole release's (`BrowserSendRoutes.whole`).
 * Null where the row has no whole release to offer. Only a download of the whole release counts as sent; one of this
 * season's files alone leaves the rest to switch on.
 */
function wholeReleaseVerdict({
  result: r,
  release: rel,
  config,
  sendRoute,
  availability,
  transfers,
  inspected,
}: SendVerdictInput): SendVerdict | null {
  const offered = wholeReleaseOf(r, rel)
  if (!offered) return null
  const { seasons, held, everyHeld } = offered
  const whole = transfers.filter(wholeTransfer)
  const active = whole.filter(transfer => transfer.phase !== 'complete')
  const complete = whole.length > 0 && active.length === 0
  const inClient = active.length > 0
  const protocol = sendRoute.protocol
  const usable = protocol === 'torrent' ? sendRoute.torrent.open : sendRoute.usenet.sendable
  const enabled = !inClient && !complete && usable
  const covered = seasons.length ? seasonsLabel(seasons) : 'all files, including episodes outside the selection'
  const reason = complete
    ? `Download completed in ${clientName(whole[0].client)}`
    : inClient
      ? `${phaseLabel(active[0].phase)} in ${clientName(active[0].client)}`
      : !usable
        ? sendRoute.blocked ||
          (protocol === 'usenet' ? 'Usenet is not available for this release' : 'No magnet available (private tracker)')
        : `Send the whole release, ${covered}, to ${protocolClientName(protocol)} ${categoryPhrase(config, r, protocol)}`
  const redownload = everyHeld ? 'Re-download' : 'Download'
  const label = complete
    ? 'Download completed'
    : inClient
      ? phaseLabel(active[0].phase)
      : !usable
        ? protocol === 'usenet'
          ? 'Usenet unavailable'
          : 'Unavailable'
        : `${redownload} whole release${protocol === 'usenet' ? ' on Usenet' : ''}`
  // Seasons that already hold it are downloaded again; when all of them do, the label already says so.
  const heldNote =
    held.length && !everyHeld
      ? `${seasonsLabel(held)} already hold${held.length === 1 ? 's' : ''} this release and will be downloaded again`
      : null
  const scope = wholeFileScopeOf(rel)
  const usenetBytes = availability?.hashes.reduce((sum, hash) => sum + (hash.total_bytes || 0), 0) || 0
  // An NZB's files can only be counted when the indexer listed them.
  const usenetNames = availability?.hashes.every(hash => hash.files_known && hash.file_names?.length)
    ? availability.hashes.flatMap(hash => hash.file_names || [])
    : []
  const facts = enabled
    ? (protocol === 'usenet'
        ? [
            r.arr === 'Sonarr' && usenetNames.length ? episodeRangeLabel(usenetNames) : null,
            usenetBytes ? `~${formatBytes(usenetBytes)}` : 'size unknown',
          ]
        : [
            r.arr === 'Sonarr' && inspected ? wholeEpisodesOf(inspected) : null,
            // Without the torrent's file list there is no count to claim.
            scope.count ? `${scope.count} file${scope.count === 1 ? '' : 's'}` : null,
            scope.exact
              ? formatBytes(scope.bytes) || '0 B'
              : scope.approximateBytes !== null
                ? `~${formatBytes(scope.approximateBytes) || '0 B'}`
                : 'size unknown',
            sendRoute.torrent.viaProwlarr ? 'found through Prowlarr' : null,
          ]
      )
        .concat([covered, heldNote, `to ${protocolClientName(protocol)}`])
        .filter(Boolean)
        .join(' · ')
    : ''
  return { protocol, label, enabled, reason, recommended: false, facts }
}

/** What a release card says about an excluded release, and whether the release can still be downloaded on its own. */
export interface ExclusionNote {
  title: string
  detail: string
  downloadable: boolean
}

/**
 * Why a release is excluded, in the words its kind calls for. Results saved before exclusions had a kind carry a
 * preference reason or an unreachable tracker, which both read as today's preference copy.
 */
function exclusionNote(result: ResultItem, rel: Release): ExclusionNote | null {
  if (!rel.excluded_by) return null
  if (releaseForbidden(rel))
    return {
      title: EPISODE_MISFIT_TITLE,
      detail: rel.episode_misfit
        ? episodeMisfitDetail(rel.releaseGroup, result.season, rel.episode_misfit)
        : 'Sonarr would import its files onto the wrong episodes.',
      downloadable: false,
    }
  if (rel.excluded_kind === 'unreachable_tracker')
    return {
      title: `${rel.excluded_by}, so another release is your target.`,
      detail: 'Bulk download skips it.',
      downloadable: true,
    }
  return {
    title: `Excluded by your release preferences: ${rel.excluded_by}.`,
    detail: 'Bulk download skips it.',
    downloadable: true,
  }
}

/**
 * What a release card says about the bundled specials a release downloads with its season or part, by Sonarr's
 * number and title, so a download larger than its episodes reads as it is. Null for a release with none.
 */
function bundledSpecialsNote(rel: Pick<AnyRelease, 'bundled_specials'>): string | null {
  const labels = (rel.bundled_specials || []).map(bundledSpecialLabel)
  if (!labels.length) return null
  const named = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}` : labels[0]
  return `Includes the special${labels.length > 1 ? 's' : ''} ${named}, counted in the download size.`
}

const usenetDetail = (
  rel: Release,
  sendRoutes: BrowserSendRoutes,
  availability: UsenetAvailabilityResult | undefined,
) =>
  sendRoutes.usenetAllowed
    ? describeUsenet(
        availability,
        sendRoutes.usenetReady,
        Boolean(rel.private_sources?.length),
        sendRoutes.prowlarrConfigured,
      )?.detail
    : undefined

// ── The store's interface ──────────────────────────────────────────────────────────────────────────────────────

/** One release of one season: the season's result key and the release's index in it. */
export interface ReleaseRef {
  key: string
  release: number
}

/** Shows a toast. */
export type Notify = (message: string, tone: 'success' | 'error' | 'info') => void

/** The single review and send of one release (`api.ts`). */
export interface ReviewPort {
  preflightDownload: typeof preflightDownload
  sendDownload: typeof sendDownload
}

/** Usenet availability: its observation, and the revision that makes every cached answer stale. */
export interface UsenetPort {
  revision(): number
  subscribe(listener: () => void): () => void
  observe: typeof observeUsenetAvailability
}

/** Owned download progress and the pause, resume and remove controls (`download-store.ts`). */
export interface DownloadsPort {
  /**
   * Progress rows by the season key they are associated with; the same object until something changed, and a row
   * that did not change keeps its object.
   */
  bySeason(): DownloadsBySeason
  subscribe(listener: () => void): () => void
  /** Throws when the client refused. */
  control(recordId: string, action: DownloadAction, deleteFiles: boolean): Promise<void>
  /** Reads progress again now, after a send that was submitted to a client. */
  reload(): Promise<void>
}

/** The card the store belongs to. */
export interface CardHost {
  notify: Notify
  /** Opens the card's remove confirmation for a download. */
  confirmRemove(entry: DownloadEntry): void
}

/**
 * The title file manifests (`title-files.ts`): each library title's complete file lists, which Release details
 * inspect, kept for the results revision shown. Only the library moves the revision on.
 */
export type FilesPort = Omit<TitleFilesCache, 'setRevision'>

export interface ReleaseActionsPorts {
  review: ReviewPort
  usenet: UsenetPort
  downloads: DownloadsPort
  files: FilesPort
  host: CardHost
}

export interface CardInputs {
  group: GroupedCard
  config: Config | null
}

/** What a send of a release row covers: the season's files, the whole release, or an unproven NZB the person chose. */
export type SendPayload = { kind: 'season' } | { kind: 'whole' } | { kind: 'nzb'; nzb: string }

export type Command =
  /** The card's inputs, and whether Details is open. Only the binding sends it. */
  | ({ type: 'sync'; detailsOpen: boolean } & CardInputs)
  /** A season's disclosure opened or closed; an open season's Usenet availability is observed. */
  | { type: 'season'; key: string; open: boolean }
  /** The person picked the protocol of a row's sends. */
  | { type: 'pick'; ref: ReleaseRef; protocol: DownloadProtocol }
  /** The person asked for a send. It starts, or opens the card's prompt when it needs a decision first. */
  | { type: 'send'; ref: ReleaseRef; payload: SendPayload }
  /** Answers the card's prompt, named by its id; a prompt that was replaced in between is left alone. */
  | { type: 'confirm' | 'cancel'; prompt: number }
  /** Repeats a row's failed send exactly, or forgets the failure. */
  | { type: 'retry' | 'dismiss'; ref: ReleaseRef }
  /** Re-checks the season's Usenet sources, searches Prowlarr for the release, or checks its best search result. */
  | { type: 'usenet'; ref: ReleaseRef; work: 'refresh' | 'search' | 'check' }
  /** Asks again for the card's title manifests that failed. */
  | { type: 'files'; work: 'retry' }
  | { type: 'pause' | 'resume' | 'ask-remove'; entry: DownloadEntry }
  /** Removes a download the card's confirmation approved. */
  | { type: 'remove'; entry: DownloadEntry; deleteFiles: boolean }

/**
 * Sends a command. Resolves once its effects settled: true when it did something, false when its precondition was
 * gone. Never rejects, except `remove`, which rejects with the wording the card's confirmation shows.
 */
export type Dispatch = (command: Command) => Promise<boolean>

export interface CardSnapshot {
  /** The downloads still worth showing, and the one a control is running on. */
  downloads: { active: DownloadEntry[]; busy: string | null }
  /**
   * Each season's summary by result key, which its badge shows, built for a closed card too. A season whose result did
   * not change keeps its summary object, and its view in `details` carries the same one.
   */
  seasons: Record<string, SeasonSummary>
  /** The title's summary, which the card and the top of Release details show; built once for each set of seasons. */
  title: TitleSummary
  /** Null until Details first opens. Closing Details keeps the view last built, as it was but without its prompt, for
   * the way out. */
  details: { seasons: Record<string, SeasonView> } | null
}

export interface SeasonView {
  /** What the season says of itself: its status, parts, wording, ignore rules, match and links. */
  summary: SeasonSummary
  /** The last Usenet refresh of this season failed; last-known answers stay shown. */
  availabilityError: string | null
  /** Releases with a download still running, whose rows open on their own. */
  activeReleases: number[]
  /** Something in the season can be sent right now, so the free-space promise applies to it. */
  sendable: boolean
  /** An upgrade only a private tracker has, which nothing here can send: for a season of one part, and per named part. */
  manualOnly: { season: boolean; byPart: Record<string, boolean> }
  /** By release index. */
  rows: RowView[]
}

/** Why the release recommended over a row leads, and how the row differs from it. */
export interface RowLeader {
  group: string
  why: 'preferences' | 'sendable' | 'order'
  difference: string | null
}

/** A decision the card waits on before it sends; the card has at most one, held by one row. */
export type RowPrompt = { id: number } & (
  | { kind: 'redownload'; what: string; destination: string }
  | { kind: 'whole'; destination: string }
  | { kind: 'nzb'; candidate: UsenetCandidate; text: string; indexer: string; category: string }
  | { kind: 'low_space'; reason: 'low' | 'unknown'; checks: DiskSpaceCheck[]; clients: string }
)

export interface MultiTransferProgress {
  downloaded: number
  total: number
  speed: number
  unknown: number
  attention: number
  phaseSummary: string
  percent: number
  anyBar: boolean
}

export interface TransferView {
  entry: DownloadEntry
  name: { label: string; path: string } | null
}

export interface UsenetRowView {
  label: string
  tone: 'good' | 'muted' | 'warn'
  detail: { text: string; warn: boolean } | null
  /** The season's hash indexers can be asked again. */
  recheck: boolean
  /** A Prowlarr search can be started; `again` once one ran. */
  search: { again: boolean } | null
  /** Search results wait to be checked; disabled while the season refreshes. */
  check: { enabled: boolean } | null
  checked: { at: string; stale: boolean; refreshing: boolean } | null
  /** The first provider check is running. */
  firstCheck: boolean
  refreshError: { message: string; usable: boolean } | null
  candidates: {
    intro: string
    /** SABnzbd is set up. */
    ready: boolean
    /** A chosen NZB can be sent: SABnzbd is set up and nothing of this release is in a client. */
    sendable: boolean
    list: { candidate: UsenetCandidate; facts: string; finding: CandidateFinding; choosable: boolean }[]
  } | null
}

/** Everything one release row shows. The row adds markup and keyboard focus; it derives nothing. */
export interface RowView {
  ref: ReleaseRef
  identity: string
  /** How your files relate to this release, as `releaseOwnership` reads them. */
  yourFiles: ReturnType<typeof releaseOwnership>
  /** Sending it again is a deliberate re-download. */
  owned: boolean
  transfers: TransferView[]
  /** More than one transfer: their combined progress. */
  overall: MultiTransferProgress | null
  inClient: boolean
  complete: boolean
  /** "Downloading in qBittorrent" or "Download completed in SABnzbd"; null while nothing is in a client. */
  status: string | null
  send: SendVerdict
  /** An explicit whole release; null where the row has none. */
  whole: (SendVerdict & { complete: boolean; everyHeld: boolean }) | null
  /** This row's send running now. */
  sending: 'season' | 'whole' | null
  /** Some send on this card is running, so no other may start. */
  locked: boolean
  /** A pause, resume or remove is running on this card. */
  busy: boolean
  prompt: RowPrompt | null
  failure: { message: string; retryable: boolean } | null
  /** The client a send goes to. */
  destination: string
  recommended: boolean
  targeted: boolean
  episodeSummary?: string
  tags: string[]
  leader: RowLeader | null
  exclusion: ExclusionNote | null
  wrongEpisodes: string | null
  bundledSpecials: string | null
  /** Excluded for its episode numbering: never sent anywhere, only linked to its tracker page. */
  forbidden: boolean
  /** A release only its private tracker has, nothing here can send. */
  manualOnly: boolean
  publicOnly: boolean
  usenetEnabled: boolean
  manualSource: { href: string; label: string } | null
  /** The button or tracker link that ends the row's decision. */
  action: { kind: 'button' } | { kind: 'link'; href: string; label: string } | null
  /** What the decision area shows. */
  decision: 'status' | 'forbidden' | 'public_only' | 'manual' | 'usenet_only' | 'sizes'
  sizes: { download: string; libraryChange: string; note: string | null }
  method: {
    tabStop: DownloadProtocol
    torrent: { usable: boolean; title: string }
    usenet: { usable: boolean; title: string }
  } | null
  usenet: UsenetRowView | null
  /** The release's files, where the row lists them: on their way from the title manifest, failed, or in. */
  files: RowFiles | null
}

export type RowFiles = Loadable<{ fullRelease: boolean } & ReleaseFileScope>

export interface ReleaseActions {
  subscribe: (listener: () => void) => () => void
  /** The same object until something changed. */
  getSnapshot: () => CardSnapshot
  /** Stable for the store's lifetime. */
  dispatch: Dispatch
  /** The card went away: stops a running send and every observation. Safe to call more than once. */
  dispose: () => void
}

// ── Implementation ─────────────────────────────────────────────────────────────────────────────────────────────

/** Last-known availability stays visible while an open season observes refresh work. */
interface SeasonAvailability {
  signature: string
  /** When this answer arrived, by `Date.now()`. */
  observedAt: number
  loading: boolean
  error: string | null
  byRelease: Record<number, UsenetAvailabilityResult>
  sabnzbdConfigured: boolean
  configGeneration: number | null
}

type StoredPrompt = ReleaseRef & { id: number; identity: string; payload: SendPayload } & (
    | { kind: 'redownload' }
    | { kind: 'whole' }
    | { kind: 'nzb'; candidate: UsenetCandidate }
    | {
        kind: 'low_space'
        protocol: DownloadProtocol
        reason: 'low' | 'unknown'
        checks: DiskSpaceCheck[]
        /** The single review the prompt asks about; Send anyway submits it without reviewing again. */
        planId: string
      }
  )

/** A single review the person already answered: its plan, and the free space it was reviewed with. */
interface ReviewedPlan {
  planId: string
  checks: DiskSpaceCheck[]
}

const sendKey = (ref: ReleaseRef) => `${ref.key}\u0000${ref.release}`

/** "412 GB free" when every destination reported its free space and they all agree on one figure. */
function freeSpaceNote(checks: DiskSpaceCheck[]): string {
  const free = [...new Set(checks.map(check => check.free_bytes))]
  return free.length === 1 && free[0] !== null ? ` · ${formatBytes(free[0]) || '0 B'} free` : ''
}

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path
/** qBittorrent names a magnet by its hash until the metadata arrives. */
const HASH_NAME = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const ATTENTION_PHASES = new Set<DownloadPhase>(['error', 'missing', 'acceptance_unknown'])
/** How long a fresh Usenet answer Details observed stands for the single review of a send that follows it. */
const FRESH_OBSERVATION_MS = 60_000
/** Order of the per-phase counts in a multi-torrent summary: active work first. */
const PHASE_ORDER: DownloadPhase[] = [
  'downloading',
  'verifying',
  'repairing',
  'unpacking',
  'post_processing',
  'queued',
  'paused',
  'acceptance_unknown',
  'error',
  'missing',
  'unavailable',
  'seeding',
  'complete',
]

/** Names a transfer by its file when the selection, SeaDex's file list, or the client knows it. */
function transferName(
  transfer: DownloadEntry,
  torrent: AnyTorrent | undefined | typeof FILES_WAITING,
  title: string,
): TransferView['name'] {
  const scope = transfer.scope || []
  if (scope.length === 1) return { label: baseName(scope[0]), path: scope[0] }
  // A torrent of one file is named by it, which only the title's manifest can tell; until it is in, no name is shown,
  // so the name never changes when it lands.
  if (torrent === FILES_WAITING) return null
  const only = torrent && fileSummary(torrent).file_count === 1 ? namedFiles(torrent)[0] : undefined
  if (only) return { label: baseName(only.name), path: only.name }
  const live = transfer.title.trim()
  if (live && live !== title && !live.startsWith('usenet:') && !HASH_NAME.test(live)) return { label: live, path: live }
  if (scope.length > 1) return { label: `${scope.length} selected files`, path: scope.join('\n') }
  return null
}

/** A transfer's torrent while its title's manifest, which names its files, is still to come. */
const FILES_WAITING = Symbol('files waiting')

/** One season's downloads by release index. */
type SeasonDownloads = Record<number, DownloadEntry[]>
/** A season with no downloads: the one object every such season shares. */
const NO_DOWNLOADS: SeasonDownloads = Object.freeze({})

/** The same values in the same order, each the very value it was. */
/** A card's owned downloads, grouped by season and release, as of one download snapshot. */
interface CardDownloads {
  index: DownloadsBySeason
  /** The card's own progress rows, which decide whether anything it shows changed. */
  own: DownloadProgress[]
  group: GroupedCard
  /**
   * Each season's own downloads by release. A season whose result and progress rows did not change keeps its object,
   * so its view is not built again for another season's progress.
   */
  bySeason: Record<string, SeasonDownloads>
  /** The progress rows each season's downloads were read from. */
  sources: Record<string, readonly DownloadProgress[]>
  /** The downloads still worth showing on a closed card. */
  active: DownloadEntry[]
}

/** The combined progress of a release's transfers; SeaDex's file list fills in sizes the client does not know yet. */
function multiTransferProgress(
  transfers: DownloadEntry[],
  catalog: (transfer: DownloadEntry) => AnyTorrent | undefined,
): MultiTransferProgress {
  /** The bytes the transfer is expected to fetch; null when nothing says. */
  const expectedBytes = (transfer: DownloadEntry): number | null => {
    if (transfer.total_size > 0) return transfer.total_size
    const torrent = catalog(transfer)
    if (!torrent) return null
    // The whole torrent's size is its summary's; a scope's is that of the files it names. A release carrying only its
    // season scope's files cannot size a scope that also takes other seasons' files, so that one stays unknown.
    if (!transfer.scope?.length) return fileSummary(torrent).total_bytes
    const sizes = new Map(namedFiles(torrent).map(file => [normalizeFile(file.name), file.length]))
    const scope = [...new Set(transfer.scope.map(normalizeFile))]
    if (!namesEveryFile(torrent) && scope.some(name => !sizes.has(name))) return null
    return scope.reduce((sum, name) => sum + (sizes.get(name) ?? 0), 0)
  }
  let downloaded = 0
  let total = 0
  let speed = 0
  let unknown = 0
  let attention = 0
  const counts = new Map<DownloadPhase, number>()
  for (const transfer of transfers) {
    // A transfer expected to fetch nothing is sized as one nothing is known of: by what it fetched, once complete.
    const bytes = expectedBytes(transfer) || (transfer.phase === 'complete' ? transfer.downloaded : 0)
    if (bytes > 0) {
      total += bytes
      downloaded += transfer.phase === 'complete' ? bytes : Math.min(transfer.downloaded, bytes)
    } else unknown++
    if (transfer.phase === 'downloading' && transfer.client === 'qbittorrent') speed += transfer.speed
    if (ATTENTION_PHASES.has(transfer.phase) || transfer.unbound) attention++
    counts.set(transfer.phase, (counts.get(transfer.phase) || 0) + 1)
  }
  const phaseSummary = [...counts]
    .sort(([a], [b]) => PHASE_ORDER.indexOf(a) - PHASE_ORDER.indexOf(b))
    .map(([phase, count]) => `${count} ${phaseLabel(phase).toLowerCase()}`)
    .join(' · ')
  return {
    downloaded,
    total,
    speed,
    unknown,
    attention,
    phaseSummary,
    percent: total > 0 ? Math.min(100, Math.round((downloaded / total) * 1000) / 10) : 0,
    anyBar: transfers.some(transfer => transfer.phase !== 'complete'),
  }
}

/** The size of a torrent send's files: exact, estimated, or unknown. */
const scopeSize = (fileScope: ReleaseFileScope) =>
  fileScope.exact
    ? formatBytes(fileScope.bytes) || '0 B'
    : fileScope.approximateBytes !== null
      ? `~${formatBytes(fileScope.approximateBytes) || '0 B'}`
      : 'size unavailable'

/** "2 selected files · 1.0 GB" or "Whole release · ~3.1 GB". */
function scopeLabel(fileScope: ReleaseFileScope): string {
  const count = fileScope.count
  return `${fileScope.selected ? `${count} selected file${count === 1 ? '' : 's'}` : 'Whole release'} · ${scopeSize(fileScope)}`
}

/** The send a payload asks for can start now, as far as the row knows. */
function allowed(row: RowView, payload: SendPayload): boolean {
  if (payload.kind === 'season') return row.send.enabled
  if (payload.kind === 'whole') return Boolean(row.whole?.enabled)
  const candidates = row.usenet?.candidates
  return Boolean(
    candidates?.sendable && candidates.list.some(item => item.choosable && item.candidate.entry_id === payload.nzb),
  )
}

/** The protocol a payload goes over on this row now. */
const payloadProtocol = (row: RowView, payload: SendPayload): DownloadProtocol =>
  payload.kind === 'nzb' ? 'usenet' : payload.kind === 'whole' && row.whole ? row.whole.protocol : row.send.protocol

/** The prompt still asks a question that has an answer: what it would send can still be sent. */
function promptHolds(prompt: StoredPrompt, row: RowView): boolean {
  if (row.identity !== prompt.identity || !allowed(row, prompt.payload)) return false
  if (prompt.kind === 'redownload') return row.owned
  if (prompt.kind === 'whole') return Boolean(row.whole?.everyHeld)
  if (prompt.kind === 'low_space') return payloadProtocol(row, prompt.payload) === prompt.protocol
  return true
}

/** The same view with the prompt's row no longer asking; every other season and row is the very object it was. */
function withoutPrompt(details: CardSnapshot['details'], prompt: ReleaseRef): CardSnapshot['details'] {
  const season = details?.seasons[prompt.key]
  const row = season?.rows[prompt.release]
  if (!details || !season || !row?.prompt) return details
  const rows = season.rows.map(each => (each === row ? { ...row, prompt: null } : each))
  return { seasons: { ...details.seasons, [prompt.key]: { ...season, rows } } }
}

/** What a row's file inspection shows: the inspected release's files, or where its title manifest stands. */
function rowFiles(inspection: Inspection, rel: Release): RowFiles | null {
  if (inspection.state !== 'ready') return inspection
  const scope = fileScopeOf(inspection.release)
  if (!scope.files.length) return null
  return {
    state: 'ready',
    ...scope,
    // The release as SeaDex lists it, kept because only the selected files download.
    fullRelease: scope.selected && rel.size > 0 && (!scope.exact || scope.bytes !== rel.size),
  }
}

export function createReleaseActions(ports: ReleaseActionsPorts, initial: CardInputs): ReleaseActions {
  let inputs = initial
  let detailsOpen = false
  let routes: { config: Config | null; value: BrowserSendRoutes } | null = null
  let stopRevision: (() => void) | null = null
  let stopFiles: (() => void) | null = null
  /** The card's title manifests as the view last read them. */
  let filesSeen: ReturnType<FilesPort['get']>[] = []
  const openSeasons = new Set<string>()
  let availability: Record<string, SeasonAvailability> = {}
  const requests = new Map<string, { controller: AbortController; signature: string }>()
  /** The signature each season was last observed for; observing it again for the same one is a no-op. */
  const requested = new Map<string, string>()
  /** Protocols the person picked, forgotten when the release, its availability or the configuration change. */
  let picks: Record<string, DownloadProtocol> = {}
  let prompt: StoredPrompt | null = null
  let promptSeq = 0
  let sending: (ReleaseRef & { whole: boolean }) | null = null
  let sendAborter: AbortController | null = null
  const failures = new Map<string, { identity: string; message: string; payload: SendPayload }>()
  let busy: string | null = null
  const listeners = new Set<() => void>()
  let stopDownloads: (() => void) | null = null
  let snapshot: CardSnapshot | null = null
  /** The details last built while open, which closing keeps as they are for the way out. */
  let details: CardSnapshot['details'] = null
  let grouped: CardDownloads | null = null
  /** The downloads the snapshot was built from. */
  let built: CardDownloads | null = null

  const changed = () => {
    snapshot = null
    for (const listener of [...listeners]) listener()
  }
  /** Tells the card's readers only when one of its own downloads changed. */
  const downloadsChanged = () => {
    const before = grouped
    if (!before || downloads() !== before) changed()
  }

  const sendRoutes = () => {
    if (!routes || routes.config !== inputs.config)
      routes = { config: inputs.config, value: browserSendRoutes(inputs.config) }
    return routes.value
  }
  const signatureOf = (season: ResultItem) =>
    JSON.stringify([ports.usenet.revision(), sendRoutes().availabilityFingerprint, season.releases.map(identityOf)])
  const pickKey = (key: string, identity: string) =>
    `${ports.usenet.revision()}\u0000${sendRoutes().availabilityFingerprint}\u0000${key}\u0000${identity}`
  const seasonOf = (key: string) => inputs.group.seasons.find(season => season.key === key)
  const observing = () => detailsOpen && sendRoutes().usenetAllowed

  // ── Title manifests ──

  /** The library titles of the card's seasons; results saved without library keys carry their own file lists. */
  const titleKeys = () => titleKeysOf(inputs.group.seasons)
  /** The card's title manifests, as the view reads them. */
  const readFiles = () => titleKeys().map(libraryKey => ports.files.get(libraryKey))
  /** Asks for every manifest of the card that is not held, on its way, or failed. */
  const requestFiles = () => {
    for (const libraryKey of titleKeys()) ports.files.load(libraryKey)
  }
  /** Asks again for the card's manifests that failed; how many it asked for. */
  const retryFiles = () => {
    const failed = titleKeys().filter(libraryKey => ports.files.get(libraryKey)?.state === 'failed')
    for (const libraryKey of failed) ports.files.retry(libraryKey)
    return failed.length
  }
  const onFiles = () => {
    // A new results revision forgets every manifest, so the open card asks for its own again.
    requestFiles()
    const now = readFiles()
    if (sameValues(now, filesSeen)) return
    filesSeen = now
    changed()
  }
  /** The release as Release details inspect it, with the complete file lists of its title's manifest. */
  const inspectionOf = (item: ResultItem, index: number): Inspection => {
    const rel = item.releases[index]
    if (!item.library_key) return { state: 'ready', release: rel }
    const manifest = ports.files.get(item.library_key)
    if (!manifest || manifest.state === 'loading') return LOADING
    if (manifest.state === 'failed') return manifest
    // A manifest read at another revision lists the files of this very release only; others wait for their results.
    const entry = seasonFilesOf(manifest.files, item.key)?.releases[index]
    return entry?.identity === identityOf(rel) ? { state: 'ready', release: inspectedRelease(rel, entry) } : LOADING
  }

  /** The card's owned downloads by season and release, and the ones still worth showing on a closed card. */
  const downloads = () => {
    const index = ports.downloads.bySeason()
    if (grouped?.index === index && grouped.group === inputs.group) return grouped
    const seasons = inputs.group.seasons
    const own = [...new Set(seasons.flatMap(season => index.get(season.key) ?? []))]
    // Another card's download changed: this card keeps what it had, so it renders nothing.
    if (
      grouped?.group === inputs.group &&
      grouped.own.length === own.length &&
      grouped.own.every((item, at) => item === own[at])
    ) {
      grouped.index = index
      return grouped
    }
    const bySeason: Record<string, SeasonDownloads> = {}
    const active: DownloadEntry[] = []
    for (const item of own) {
      const entry = toDownloadEntry(item)
      const associations = currentDownloadAssociations(item, seasons)
      for (const ref of associations) ((bySeason[ref.key] ||= {})[ref.release] ||= []).push(entry)
      // A finished download stays on the card until Sonarr or Radarr imported it or the person dealt with it.
      if (item.phase !== 'complete' || !associations.length || importUnsettled(entry)) active.push(entry)
    }
    // A season's downloads are read from its own result and the progress rows associated with it, so a season whose
    // result and rows are the very ones they were keeps the downloads it had.
    const previous = grouped
    const sources: Record<string, readonly DownloadProgress[]> = {}
    for (const season of seasons) {
      const rows = (sources[season.key] = index.get(season.key) ?? [])
      const kept = previous?.sources[season.key]
      const same = kept && previous.group.seasons.includes(season) && sameValues(kept, rows)
      bySeason[season.key] = same ? previous.bySeason[season.key] : (bySeason[season.key] ?? NO_DOWNLOADS)
    }
    grouped = { index, own, group: inputs.group, bySeason, sources, active }
    return grouped
  }

  // ── Usenet availability ──

  /**
   * Observes a season's Usenet availability. `work.search` asks Prowlarr to search for that one release now;
   * `work.verify` asks for the best search result of that release to be fetched and checked.
   */
  const load = async (key: string, refresh = false, work: { search?: number; verify?: number } = {}) => {
    const season = seasonOf(key)
    if (!observing() || !season) return
    const signature = signatureOf(season)
    const asksForWork = work.search !== undefined || work.verify !== undefined
    if (!refresh && !asksForWork && requested.get(key) === signature) return
    requested.set(key, signature)
    requests.get(key)?.controller.abort()
    const controller = new AbortController()
    requests.set(key, { controller, signature })
    const previous = availability[key]?.signature === signature ? availability[key] : undefined
    // A release excluded for its episode numbering is never downloaded, so its Usenet availability is never asked.
    const selections: SelectionInput[] = season.releases.flatMap((release, index) =>
      releaseForbidden(release) ? [] : [{ key, release: index, identity: identityOf(release) }],
    )
    const initialSnapshot: AvailabilitySnapshot | undefined = previous && {
      rows: Object.fromEntries(Object.values(previous.byRelease).map(row => [availabilityKey(row), row])),
      configGeneration: previous.configGeneration,
      sabnzbdConfigured: previous.sabnzbdConfigured,
      loading: previous.loading,
      error: previous.error,
    }
    try {
      await ports.usenet.observe(selections, {
        refresh,
        ...(work.search !== undefined ? { search: [{ key, release: work.search }] } : {}),
        ...(work.verify !== undefined ? { verify: [{ key, release: work.verify }] } : {}),
        signal: controller.signal,
        initial: initialSnapshot,
        onSnapshot: next => {
          const current = seasonOf(key)
          if (controller.signal.aborted || !current || signatureOf(current) !== signature) return
          availability = {
            ...availability,
            [key]: {
              signature,
              observedAt: Date.now(),
              loading: next.loading,
              error: next.error,
              byRelease: Object.fromEntries(Object.values(next.rows).map(row => [row.release, row])),
              sabnzbdConfigured: next.sabnzbdConfigured,
              configGeneration: next.configGeneration,
            },
          }
          changed()
        },
      })
    } finally {
      if (requests.get(key)?.controller === controller) requests.delete(key)
    }
  }

  /** Stops observations that no longer answer, and observes every open season whose answer went stale. */
  const reconcile = (): Promise<void>[] => {
    for (const [key, request] of requests) {
      const season = seasonOf(key)
      if (!observing() || !season || request.signature !== signatureOf(season)) {
        request.controller.abort()
        requests.delete(key)
      }
    }
    if (!observing()) {
      requested.clear()
      return []
    }
    return [...openSeasons].map(key => load(key))
  }

  const onRevision = () => {
    changed()
    void Promise.all(reconcile())
  }

  // ── Views ──

  const buildRow = (
    item: ResultItem,
    index: number,
    seasonAvailability: SeasonAvailability | undefined,
    recommended: ReadonlySet<number>,
    canSend: (release: Release, index: number) => boolean,
    entries: DownloadEntry[],
    parts: ReadonlyMap<string, SeasonPart<Release>>,
  ): RowView => {
    const config = inputs.config
    const send = sendRoutes()
    const rel = item.releases[index]
    const key = item.key
    const ref = { key, release: index }
    const identity = identityOf(rel)
    const rowAvailability = currentAvailability(seasonAvailability?.byRelease, rel, index)
    const chosen = picks[pickKey(key, identity)]
    const wholeRoute = send.whole(item, rel, rowAvailability, chosen)
    // The row has one protocol for both of its sends. Only the whole release may go over Usenet, so its send route
    // decides it, and the season's own send then explains why it cannot.
    const sendRoute = send.release(item, rel, rowAvailability, chosen ?? wholeRoute?.protocol)
    const fileScope = fileScopeOf(rel)
    const inspection = inspectionOf(item, index)
    const inspected = inspection.state === 'ready' ? inspection.release : null
    const verdictInput: SendVerdictInput = {
      result: item,
      release: rel,
      config,
      sendRoutes: send,
      sendRoute,
      availability: rowAvailability,
      transfers: entries,
      recommended,
      inspected,
    }
    const verdict = sendVerdict(verdictInput)
    const wholeVerdict = wholeRoute ? wholeReleaseVerdict({ ...verdictInput, sendRoute: wholeRoute }) : null
    const wholeTransfers = entries.filter(wholeTransfer)

    const active = entries.filter(transfer => transfer.phase !== 'complete')
    const complete = entries.length > 0 && active.length === 0
    const inClient = active.length > 0
    const ownership = releaseOwnership(rel)
    const owned = releaseOwned(rel)
    const verified = ownership === 'verified'
    const isBest = rel.kind === 'best'
    const publicOnly = (config?.tracker_mode || DEFAULT_TRACKER_MODE) === 'public'
    const usenetEnabled = send.usenetAllowed
    const protocol = verdict.protocol
    const torrentUsable = sendRoute.torrent.open
    /** Usenet can take one of the row's sends: on a split season, only its whole release. */
    const usenetUsable = sendRoute.usenet.sendable || Boolean(wholeRoute?.usenet.sendable)
    const manualOnly = protocol === 'torrent' && !torrentUsable && !inClient && !complete && !usenetUsable
    const forbidden = releaseForbidden(rel) && !inClient && !complete
    const tracker = rel.tracker.trim()
    const privateTracker = !rel.torrent_available

    // A second SeaDex best release says why the other one leads and how the two differ, so the choice is informed.
    const part = rel.part || ''
    const leaderIndex = [...recommended].find(other => targetKey(item.releases[other]) === targetKey(rel))
    const leaderRelease = leaderIndex === undefined || leaderIndex === index ? null : item.releases[leaderIndex]
    const leader: RowLeader | null =
      leaderRelease && leaderIndex !== undefined && isBest && !owned && !rel.excluded_by && !inClient && !complete
        ? {
            group: leaderRelease.releaseGroup,
            why: leadsSelection(leaderRelease)
              ? 'preferences'
              : canSend(leaderRelease, leaderIndex) && !canSend(rel, index)
                ? 'sendable'
                : 'order',
            difference: releaseDifference(rel, leaderRelease),
          }
        : null
    // Naming the target only helps where several releases compete for the same episodes.
    const competing = item.releases.filter(other => (other.part || '') === part).length > 1

    // `rel.url` is the SeaDex page listing the release; only `tracker_url` leads to the tracker itself.
    const releasePart = parts.get(rel.part || '')
    const seadexPage = rel.url || releasePart?.url || item.url
    const manualSource = rel.tracker_url
      ? { href: rel.tracker_url, label: `Open on ${tracker || 'the tracker'}` }
      : seadexPage
        ? { href: seadexPage, label: 'Open on SeaDex' }
        : null

    const sizeLabel = scopeSize(fileScope)
    const usenetBytes = rowAvailability?.hashes[0]?.total_bytes || 0
    // Undefined when the size of the part's files is not known, so no size change is claimed.
    const selection = rel.episode_selection
    const localSize = selection ? selection.local_size : releasePart?.localSize

    const usenetInfo: UsenetInfo | null = usenetEnabled
      ? describeUsenet(rowAvailability, send.usenetReady, Boolean(rel.private_sources?.length), send.prowlarrConfigured)
      : null
    /** The row shows a Prowlarr result (a private-tracker release, or a public one the hash indexers lack). */
    const privateSearch = rowAvailability?.search === 'prowlarr'
    const nzbCandidates =
      privateSearch && rowAvailability.aggregate !== 'available'
        ? rowAvailability.hashes.flatMap(hash => hash.candidates || [])
        : []
    const refreshing = Boolean(seasonAvailability?.loading) || rowAvailability?.refreshing === true
    const refreshError = rowAvailability ? availabilityErrors([rowAvailability]) : null
    const usenet: UsenetRowView | null =
      usenetEnabled && !forbidden
        ? {
            label: usenetInfo
              ? usenetInfo.label
              : seasonAvailability?.loading
                ? 'Checking Usenet sources…'
                : 'Usenet: not checked',
            tone: usenetInfo
              ? usenetInfo.usable
                ? 'good'
                : rowAvailability?.aggregate === 'not_checked' || rowAvailability?.aggregate === 'unverified'
                  ? 'muted'
                  : 'warn'
              : 'muted',
            detail:
              usenetInfo && !usenetInfo.usable && rowAvailability?.aggregate !== 'not_checked'
                ? { text: usenetInfo.detail, warn: Boolean(checkBlockedReason(rowAvailability)) }
                : null,
            recheck: rel.torrent_available,
            search:
              (privateSearch && rowAvailability.aggregate !== 'not_configured') ||
              rowAvailability?.fallback === 'prowlarr'
                ? {
                    again:
                      privateSearch &&
                      rowAvailability.hashes.some(hash => hash.provider === 'prowlarr' && hash.state !== 'not_checked'),
                  }
                : null,
            check: usenetInfo?.action === 'check' ? { enabled: !refreshing } : null,
            checked: rowAvailability?.checked_at
              ? { at: rowAvailability.checked_at, stale: Boolean(rowAvailability.stale), refreshing }
              : null,
            firstCheck: refreshing && rowAvailability?.checked_at === '',
            refreshError: refreshError ? { message: refreshError, usable: usenetUsable } : null,
            candidates: nzbCandidates.length
              ? {
                  intro: candidatesIntro(nzbCandidates),
                  ready: send.usenetReady,
                  sendable: send.usenetReady && !inClient && !complete,
                  list: nzbCandidates.map(candidate => ({
                    candidate,
                    facts: candidateFacts(candidate),
                    finding: candidateFinding(candidate),
                    choosable: candidateChoosable(candidate),
                  })),
                }
              : null,
          }
        : null

    // Progress is sized from the manifest's complete lists once they are in, and until then from the release's
    // summaries, which size a whole torrent and the season scope's files. Transfer names wait for the manifest.
    const torrentOf = (release: AnyRelease) => {
      const byHash = new Map((release.torrent_files || []).map(catalog => [catalog.hash.toLowerCase(), catalog]))
      return (transfer: DownloadEntry) =>
        transfer.source_hash ? byHash.get(transfer.source_hash.toLowerCase()) : undefined
    }
    const catalog = torrentOf(inspected ?? rel)

    const row: RowView = {
      ref,
      identity,
      yourFiles: ownership,
      owned,
      transfers: entries.map(entry => ({
        entry,
        name: transferName(entry, inspected ? catalog(entry) : FILES_WAITING, item.title),
      })),
      overall: entries.length > 1 ? multiTransferProgress(entries, catalog) : null,
      inClient,
      complete,
      status: complete
        ? `Download completed in ${clientName(entries[0].client)}`
        : inClient
          ? `${phaseLabel(active[0].phase)} in ${clientName(active[0].client)}`
          : null,
      send: verdict,
      whole: wholeVerdict && {
        ...wholeVerdict,
        complete: wholeTransfers.length > 0 && wholeTransfers.every(transfer => transfer.phase === 'complete'),
        everyHeld: Boolean(wholeReleaseOf(item, rel)?.everyHeld),
      },
      sending: sending?.key === key && sending.release === index ? (sending.whole ? 'whole' : 'season') : null,
      locked: sending !== null,
      busy: busy !== null,
      prompt: null,
      failure: null,
      destination: protocolClientName(protocol),
      recommended: verdict.recommended,
      targeted: !selection && Boolean(rel.target) && competing && !verified && !complete && !inClient,
      ...(selection
        ? {
            episodeSummary: [
              `Covers ${episodeNumbersLabel(selection.covered) ?? 'unknown episodes'}`,
              selection.held.length && `Owned · ${episodeNumbersLabel(selection.held)}`,
              rel.target && `Your target · ${episodeNumbersLabel(selection.target)}`,
              requiresWholeRelease(rel)
                ? 'These episodes cannot be selected separately'
                : selection.wanted.length && `Download · ${episodeNumbersLabel(selection.wanted)}`,
            ]
              .filter(Boolean)
              .join('  /  '),
          }
        : {}),
      // The kind label already says BEST, so a SeaDex "Best" tag would repeat it.
      tags: [...new Set([...(rel.dual_audio ? ['Dual Audio'] : []), ...(rel.tags || [])])].filter(
        tag => !(isBest && tag.trim().toLowerCase() === 'best'),
      ),
      leader,
      exclusion: exclusionNote(item, rel),
      wrongEpisodes: wrongEpisodesNote(rel),
      bundledSpecials: forbidden || !inspected ? null : bundledSpecialsNote(inspected),
      forbidden,
      manualOnly,
      publicOnly,
      usenetEnabled,
      manualSource,
      action:
        forbidden || (manualOnly && !usenetEnabled)
          ? // Public-tracker mode never points to a private tracker.
            !(publicOnly && (privateTracker || !forbidden)) && manualSource
            ? { kind: 'link', ...manualSource }
            : null
          : inClient
            ? null
            : { kind: 'button' },
      decision:
        complete || inClient
          ? 'status'
          : forbidden
            ? 'forbidden'
            : manualOnly && publicOnly
              ? 'public_only'
              : manualOnly
                ? 'manual'
                : protocol === 'torrent' && !torrentUsable
                  ? 'usenet_only'
                  : 'sizes',
      sizes: {
        /** The two figures a send is decided on: what it downloads, and how the library grows if it replaces your files. */
        download:
          protocol === 'usenet'
            ? usenetBytes
              ? `~${formatBytes(usenetBytes)}`
              : 'Size unavailable'
            : sizeLabel.replace(/^s/, 'S'),
        libraryChange:
          owned || verified || !(rel.size > 0)
            ? ''
            : localSize === undefined
              ? 'Unknown'
              : localSize > 0
                ? sizeDelta(rel.size, localSize) || 'No change'
                : '',
        note:
          protocol === 'torrent' && !inClient && !complete && !forbidden && torrentUsable && !fileScope.exact
            ? fileScope.selected
              ? `Selected-file size is unavailable.${rel.size > 0 ? ` The full release is ${formatBytes(rel.size)}.` : ''}`
              : fileScope.approximateBytes !== null
                ? 'Approximate release estimate; file metadata is unavailable.'
                : 'Download size is unavailable.'
            : null,
      },
      method:
        send.mode === 'choose' && !inClient && !complete && !forbidden
          ? {
              // One stop in the tab order: the chosen method, or the first one that works when the chosen one cannot send.
              tabStop: (protocol === 'torrent' ? torrentUsable : usenetUsable)
                ? protocol
                : torrentUsable
                  ? 'torrent'
                  : 'usenet',
              torrent: {
                usable: torrentUsable,
                title: rel.torrent_available
                  ? 'Download with qBittorrent'
                  : sendRoute.torrent.viaProwlarr
                    ? 'Find on the private tracker through Prowlarr and download with qBittorrent'
                    : 'No magnet available (private tracker)',
              },
              usenet: { usable: usenetUsable, title: usenetInfo?.detail || 'Usenet availability not checked' },
            }
          : null,
      usenet,
      files: inClient || complete || protocol === 'usenet' || manualOnly ? null : rowFiles(inspection, rel),
    }
    const failure = failures.get(sendKey(ref))
    if (failure?.identity === identity)
      row.failure = { message: failure.message, retryable: allowed(row, failure.payload) }
    return row
  }

  const rowPrompt = (stored: StoredPrompt, row: RowView, item: ResultItem): RowPrompt => {
    const id = stored.id
    if (stored.kind === 'redownload')
      return {
        id,
        kind: 'redownload',
        what:
          row.send.protocol === 'usenet'
            ? 'the whole Usenet source'
            : scopeLabel(fileScopeOf(item.releases[stored.release])).replace(/^./, first => first.toLowerCase()),
        destination: row.destination,
      }
    if (stored.kind === 'whole')
      return { id, kind: 'whole', destination: protocolClientName(row.whole?.protocol ?? row.send.protocol) }
    if (stored.kind === 'nzb') {
      const rel = item.releases[stored.release]
      return {
        id,
        kind: 'nzb',
        candidate: stored.candidate,
        text: candidateConfirmText(stored.candidate, rel.releaseGroup),
        indexer: stored.candidate.indexer || 'the indexer',
        category: categoryPhrase(inputs.config, item, 'usenet'),
      }
    }
    const checks = stored.checks.filter(check =>
      stored.reason === 'low' ? check.sufficient === false : check.free_bytes === null,
    )
    return {
      id,
      kind: 'low_space',
      reason: stored.reason,
      checks,
      clients: [...new Set(checks.map(check => clientName(check.client)))].join(' and ') || 'The download client',
    }
  }

  /** The season's availability answers, while they are about its releases as they are now. */
  const currentSeasonAvailability = (item: ResultItem) => {
    const stored = availability[item.key]
    return stored?.signature === signatureOf(item) ? stored : undefined
  }

  /**
   * Whether Details observed this release's Usenet availability fresh moments ago. Its single review then reads that
   * answer as it stands; a stale, refreshing, failed, old or missing one is asked again.
   */
  const freshlyObserved = (ref: ReleaseRef) => {
    const season = seasonOf(ref.key)
    const release = season?.releases[ref.release]
    const stored = season && currentSeasonAvailability(season)
    const row = release && currentAvailability(stored?.byRelease, release, ref.release)
    return Boolean(
      stored &&
      row &&
      !stored.error &&
      row.checked_at &&
      !row.stale &&
      !row.refreshing &&
      !row.refresh_error &&
      Date.now() - stored.observedAt < FRESH_OBSERVATION_MS,
    )
  }

  /**
   * Everything a season's view is built from. A season whose inputs are all the very values they were keeps its view,
   * so a protocol pick, an availability answer or a download's progress rebuilds only the season it is about.
   */
  const seasonInputs = (item: ResultItem, entries: SeasonDownloads): unknown[] => [
    item,
    entries,
    item.library_key && ports.files.get(item.library_key),
    sendRoutes(),
    currentSeasonAvailability(item),
    sending,
    busy !== null,
    ...item.releases.flatMap((release, index) => [
      picks[pickKey(item.key, identityOf(release))],
      failures.get(sendKey({ key: item.key, release: index })),
    ]),
  ]
  /** Each season result's summary. A result is never changed once made, so its summary never needs building again. */
  const summaries = new WeakMap<ResultItem, SeasonSummary>()
  const summaryOf = (item: ResultItem): SeasonSummary => {
    let summary = summaries.get(item)
    if (!summary) summaries.set(item, (summary = seasonSummary(item)))
    return summary
  }
  /** The card's summaries by season key, for the seasons it was built from. */
  let summarized: { seasons: readonly ResultItem[]; byKey: Record<string, SeasonSummary> } | null = null
  const seasonSummaries = () => {
    const { seasons } = inputs.group
    if (summarized?.seasons !== seasons)
      summarized = { seasons, byKey: Object.fromEntries(seasons.map(item => [item.key, summaryOf(item)])) }
    return summarized.byKey
  }
  /** The title's summary, for the seasons it was built from. */
  let titled: { group: GroupedCard; seasons: readonly ResultItem[]; summary: TitleSummary } | null = null
  const titleOf = () => {
    const { group } = inputs
    if (titled?.seasons !== group.seasons || titled.group.arr !== group.arr)
      titled = { group, seasons: group.seasons, summary: titleSummary(group) }
    return titled.summary
  }
  /** Each season's view as last built, with the inputs it was built from. */
  const seasonViews = new Map<string, { inputs: unknown[]; view: SeasonView }>()
  const seasonView = (item: ResultItem, entries: SeasonDownloads): SeasonView => {
    const current = seasonInputs(item, entries)
    const kept = seasonViews.get(item.key)
    if (kept && sameValues(kept.inputs, current)) return kept.view
    const view = buildSeason(item, entries)
    seasonViews.set(item.key, { inputs: current, view })
    return view
  }
  /** The prompted season as last shown: its view without the prompt, the prompt, and the view holding it. */
  let prompted: { base: SeasonView; prompt: StoredPrompt; view: SeasonView } | null = null
  const withPrompt = (base: SeasonView, stored: StoredPrompt, item: ResultItem): SeasonView => {
    if (prompted?.base === base && prompted.prompt === stored) return prompted.view
    const row = base.rows[stored.release]
    const rows = base.rows.map(each => (each === row ? { ...row, prompt: rowPrompt(stored, row, item) } : each))
    prompted = { base, prompt: stored, view: { ...base, rows } }
    return prompted.view
  }

  const buildSeason = (item: ResultItem, entries: SeasonDownloads): SeasonView => {
    const send = sendRoutes()
    const seasonAvailability = currentSeasonAvailability(item)
    const canSend = (release: Release, index: number) => {
      const row = currentAvailability(seasonAvailability?.byRelease, release, index)
      const works = (route: ReleaseSendRoute | null) => Boolean(route && (route.torrent.open || route.usenet.sendable))
      // A split season's own files may be refused Usenet while its whole release can still go there.
      return works(send.release(item, release, row)) || works(send.whole(item, release, row))
    }
    // One leading release per target, preferring one that can actually be sent.
    const recommended = recommendedReleases(item, canSend)
    // An upgrade that only exists on a private tracker: the summary says so up front, ignored or not, since a single
    // review can still send an ignored upgrade.
    const manualOnly = (releases: PartReleases, reading: Reading<PreciseKind>) => {
      const wanted = releases.filter(({ release }) => !releaseOwned(release))
      return (
        send.mode === 'torrent_only' &&
        (reading.kind === 'upgrade' || reading.kind === 'ignored') &&
        wanted.length > 0 &&
        wanted.every(({ release }) => !send.release(item, release, undefined).torrent.open)
      )
    }
    // Worked out once for the season; every row reads its own part from them.
    const parts = seasonParts(item)
    const partsByKey = new Map(parts.map(part => [part.key, part]))
    const summary = summaryOf(item)
    return {
      summary,
      availabilityError: seasonAvailability?.error ?? null,
      activeReleases: Object.entries(entries)
        .filter(([, transfers]) => transfers.some(transfer => transfer.phase !== 'complete'))
        .map(([index]) => Number(index)),
      sendable: item.releases.some(canSend),
      manualOnly: {
        season: !summary.split && manualOnly(summary.releases, summary.reading),
        byPart: Object.fromEntries(summary.namedParts.map(part => [part.key, manualOnly(part.releases, part.reading)])),
      },
      rows: item.releases.map((_, index) =>
        buildRow(item, index, seasonAvailability, recommended, canSend, entries[index] || [], partsByKey),
      ),
    }
  }

  const buildDetails = (): NonNullable<CardSnapshot['details']> => {
    const { bySeason } = downloads()
    const seasons = Object.fromEntries(
      inputs.group.seasons.map(item => [item.key, seasonView(item, bySeason[item.key] ?? NO_DOWNLOADS)]),
    )
    // Views are kept and shared between snapshots, so the prompt goes on a copy of its season, never on the view.
    if (prompt) {
      const item = seasonOf(prompt.key)
      const base = seasons[prompt.key]
      const row = base?.rows[prompt.release]
      if (item && row && promptHolds(prompt, row)) seasons[prompt.key] = withPrompt(base, prompt, item)
      else prompt = null
    }
    return { seasons }
  }

  const getSnapshot = (): CardSnapshot => {
    const current = downloads()
    if (snapshot && built === current) return snapshot
    built = current
    const { active } = current
    snapshot = {
      downloads: { active, busy },
      seasons: seasonSummaries(),
      title: titleOf(),
      details: detailsOpen ? (details = buildDetails()) : details,
    }
    return snapshot
  }

  /** The row a command is about, as it is now; undefined while Details is closed. */
  const rowOf = (ref: ReleaseRef) =>
    detailsOpen ? getSnapshot().details?.seasons[ref.key]?.rows[ref.release] : undefined

  // ── Sends ──

  /**
   * Sends one release. It pauses only when free space is not established: a client reports less free space than the
   * release needs, or none at all. The card then asks before sending (`low_space`). An estimated size with known free
   * space, and whole Usenet sources, send without asking. `reviewed` is a plan the person chose to send anyway: it is
   * submitted without a second review, and only when the server no longer holds it is the release reviewed afresh, so
   * short space asks again. Progress is read again only once a plan was submitted.
   */
  const run = async (
    target: ReleaseRef,
    payload: SendPayload,
    protocol: DownloadProtocol,
    reviewed?: ReviewedPlan,
  ): Promise<boolean> => {
    // Only the reference: a held prompt is passed here as one, and none of its fields belong in a review.
    const ref: ReleaseRef = { key: target.key, release: target.release }
    const season = seasonOf(ref.key)
    const release = season?.releases[ref.release]
    if (sending || !season || !release) return false
    const id = sendKey(ref)
    const identity = identityOf(release)
    const label = `${seasonLabel(season)} · ${release.releaseGroup || season.title}`
    const controller = new AbortController()
    sendAborter = controller
    sending = { ...ref, whole: payload.kind === 'whole' }
    // Starting a send replaces any decision the card was waiting on.
    prompt = null
    failures.delete(id)
    changed()
    // A failure belongs to the release row while Details is open; a closed modal falls back to a notification.
    const report = (message: string) => {
      failures.set(id, { identity, message, payload })
      changed()
      if (!detailsOpen) ports.host.notify(`Could not send ${label}: ${message}`, 'error')
    }
    let submitted = false
    let expired = false
    try {
      const plan = reviewed ?? (await review(ref, identity, payload, protocol, controller.signal))
      if (!plan) return true
      submitted = true
      const outcome = await ports.review.sendDownload(plan.planId, protocol, {
        whole_source: true,
        disk_space: true,
      })
      if (outcome.kind === 'expired') {
        submitted = false
        // A plan the person had already answered is reviewed afresh; a fresh one that expired is a failure.
        if (reviewed) expired = true
        else report(outcome.reason)
      } else if (outcome.kind === 'rejected') report(outcome.reason)
      else if (outcome.kind === 'acceptance_unknown') {
        const where = clientName(outcome.client)
        report(
          `${outcome.reason ?? `${where} was asked to start this download but did not confirm it.`} Check ${where} before retrying.`,
        )
      } else ports.host.notify(`Sent ${label} to ${clientName(outcome.client)}${freeSpaceNote(plan.checks)}`, 'success')
    } catch (error) {
      if (!controller.signal.aborted) report(errorMessage(error))
    } finally {
      if (sendAborter === controller) sendAborter = null
      sending = null
      changed()
      if (submitted) await ports.downloads.reload()
    }
    return expired && !controller.signal.aborted ? run(ref, payload, protocol) : true
  }

  /**
   * The single review of a send: its plan, or null when the send ends here, held for the person's decision on free
   * space or cancelled. Throws why the release cannot be sent.
   */
  const review = async (
    ref: ReleaseRef,
    identity: string,
    payload: SendPayload,
    protocol: DownloadProtocol,
    signal: AbortSignal,
  ): Promise<ReviewedPlan | null> => {
    const preflight = await ports.review.preflightDownload(
      [
        {
          ...ref,
          identity,
          protocol,
          ...(payload.kind === 'nzb' ? { nzb: payload.nzb } : {}),
          ...(payload.kind === 'whole' ? { whole_release: true } : {}),
        },
      ],
      'single',
      !freshlyObserved(ref),
      signal,
    )
    if (signal.aborted) return null
    const blocked = preflight.blocked.find(row => row.key === ref.key && row.release === ref.release)
    if (blocked) throw new Error(blocked.reason)
    if (!preflight.units.length) throw new Error('This release is already queued in the download client')
    const low = preflight.disk_space.some(check => check.sufficient === false)
    const unknown = preflight.disk_space.some(check => check.free_bytes === null)
    if (low || unknown) {
      prompt = {
        ...ref,
        id: ++promptSeq,
        identity,
        payload,
        kind: 'low_space',
        protocol,
        reason: low ? 'low' : 'unknown',
        checks: preflight.disk_space,
        planId: preflight.plan_id,
      }
      changed()
      return null
    }
    return { planId: preflight.plan_id, checks: preflight.disk_space }
  }

  /** A send the person asked for: started now, or held for the decision it needs first. */
  const requestSend = async (ref: ReleaseRef, payload: SendPayload) => {
    const row = rowOf(ref)
    if (!row || sending || !allowed(row, payload)) return false
    const ask = (stored: StoredPrompt) => {
      prompt = stored
      changed()
      return true
    }
    const base = { ...ref, id: ++promptSeq, identity: row.identity }
    // Re-sending an owned release waits for a second answer, so a duplicate download is never one stray tap away.
    if (payload.kind === 'season' && row.owned) return ask({ ...base, payload, kind: 'redownload' })
    // The same for a whole release every split season already holds.
    if (payload.kind === 'whole' && row.whole?.everyHeld) return ask({ ...base, payload, kind: 'whole' })
    // An unproven NZB is only sent after the person confirms it is the release.
    if (payload.kind === 'nzb') {
      const candidate = row.usenet?.candidates?.list.find(item => item.candidate.entry_id === payload.nzb)?.candidate
      return candidate ? ask({ ...base, payload, kind: 'nzb', candidate }) : false
    }
    return run(ref, payload, payloadProtocol(row, payload))
  }

  const confirm = async (id: number) => {
    const held = prompt
    if (!held || held.id !== id) return false
    const row = rowOf(held)
    // Reading the row re-checks the prompt; one whose question went away is gone now.
    if (!row || prompt !== held || sending) return false
    prompt = null
    changed()
    if (held.kind === 'low_space')
      return run(held, held.payload, held.protocol, { planId: held.planId, checks: held.checks })
    return run(held, held.payload, payloadProtocol(row, held.payload))
  }

  const retry = async (ref: ReleaseRef) => {
    const row = rowOf(ref)
    const failure = failures.get(sendKey(ref))
    if (!row?.failure?.retryable || !failure || sending) return false
    return run(ref, failure.payload, payloadProtocol(row, failure.payload))
  }

  // ── Downloads ──

  const control = async (entry: DownloadEntry, action: DownloadAction, deleteFiles = false) => {
    if (busy !== null) return false
    busy = entry.record_id
    changed()
    try {
      await ports.downloads.control(entry.record_id, action, deleteFiles)
      if (action === 'remove') {
        const where = clientName(entry.client)
        ports.host.notify(
          deleteFiles ? `Download and files removed from ${where}` : `Download removed from ${where}; files were kept`,
          'success',
        )
      }
      return true
    } catch (error) {
      ports.host.notify(`Could not ${action} the download: ${errorMessage(error)}`, 'error')
      return false
    } finally {
      busy = null
      changed()
    }
  }

  // ── Lifecycle ──

  const sync = async (next: CardInputs, open: boolean) => {
    const inputsChanged = next.group !== inputs.group || next.config !== inputs.config
    const opened = open && !detailsOpen
    const closed = !open && detailsOpen
    inputs = { group: next.group, config: next.config }
    if (opened) {
      detailsOpen = true
      stopRevision = ports.usenet.subscribe(onRevision)
      stopFiles = ports.files.subscribe(onFiles)
      // Details opened again after a manifest failed ask for it again.
      retryFiles()
      requestFiles()
      filesSeen = readFiles()
    } else if (closed) {
      // Unanswered prompts end with Details; a running send settles and reports on its own.
      if (prompt) details = withoutPrompt(details, prompt)
      prompt = null
      closeDetails()
    } else if (inputsChanged && detailsOpen) {
      // The card may show another title now.
      requestFiles()
      filesSeen = readFiles()
    }
    const loads = reconcile()
    if (inputsChanged || opened || closed) changed()
    await Promise.all(loads)
    return true
  }

  const closeDetails = () => {
    detailsOpen = false
    openSeasons.clear()
    stopRevision?.()
    stopRevision = null
    stopFiles?.()
    stopFiles = null
    // Details closed, so this only stops observations; nothing new starts.
    void Promise.all(reconcile())
  }

  const dispatch: Dispatch = async command => {
    switch (command.type) {
      case 'sync':
        return sync(command, command.detailsOpen)
      case 'season':
        if (!command.open) return openSeasons.delete(command.key)
        openSeasons.add(command.key)
        await load(command.key)
        return true
      case 'pick': {
        const row = rowOf(command.ref)
        if (!row) return false
        picks = { ...picks, [pickKey(command.ref.key, row.identity)]: command.protocol }
        changed()
        return true
      }
      case 'send':
        return requestSend(command.ref, command.payload)
      case 'confirm':
        return confirm(command.prompt)
      case 'cancel':
        if (prompt?.id !== command.prompt) return false
        prompt = null
        changed()
        return true
      case 'retry':
        return retry(command.ref)
      case 'dismiss':
        if (!failures.delete(sendKey(command.ref))) return false
        changed()
        return true
      case 'usenet': {
        if (!rowOf(command.ref) || !observing()) return false
        const { key, release } = command.ref
        await (command.work === 'refresh'
          ? load(key, true)
          : load(key, false, command.work === 'search' ? { search: release } : { verify: release }))
        return true
      }
      case 'files':
        return detailsOpen && retryFiles() > 0
      case 'pause':
      case 'resume':
        return control(command.entry, command.type)
      case 'ask-remove':
        ports.host.confirmRemove(command.entry)
        return true
      case 'remove':
        if (!(await control(command.entry, 'remove', command.deleteFiles)))
          throw new Error(
            `Could not remove this download. Please retry or open ${clientName(command.entry.client)} to manage it.`,
          )
        return true
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      stopDownloads ||= ports.downloads.subscribe(downloadsChanged)
      return () => {
        listeners.delete(listener)
        if (listeners.size || !stopDownloads) return
        stopDownloads()
        stopDownloads = null
      }
    },
    getSnapshot,
    dispatch,
    dispose() {
      sendAborter?.abort()
      if (detailsOpen) closeDetails()
    },
  }
}
