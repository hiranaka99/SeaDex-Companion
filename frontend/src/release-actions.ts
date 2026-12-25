import { downloadCategory } from '../../shared/arr-instances.js'
import {
  leadsSelection,
  requiresWholeRelease,
  normalizeTorrentPath as normalizeFile,
  releaseForbidden,
  releaseOffered,
  targetKey,
  wantedParts,
} from '../../shared/download-plan.js'
import { releaseOwned, releaseOwnership } from '../../shared/release-ownership.js'
import { wholeRelease, wholeReleaseOf, wholeTransfer } from '../../shared/split-season.js'
import { estimateDownloads } from '../../shared/download-estimate.js'
import { fileSummary, namedFiles, namesEveryFile, totalBytes, type AnyTorrent } from '../../shared/file-summaries.js'
import { bundledSpecialLabel, episodeNumbersLabel, episodeRangeLabel, releaseIdentity } from '../../shared/releases.js'
import { EPISODE_MISFIT_TITLE, episodeMisfitDetail, wrongEpisodesNote } from '../../shared/episode-order.js'
import type { UsenetAvailabilityResult, UsenetCandidate } from '../../shared/usenet-contracts.js'
import type { DownloadPhase, DownloadProgress, NzbChoice } from '../../shared/download-contracts.js'
import { DEFAULT_TRACKER_MODE } from '../../shared/settings.js'
import { seasonParts, type SeasonPart } from '../../shared/season-parts.js'
import { errorMessage } from '../../shared/errors.js'
import { lastingKey } from '../../shared/ids.js'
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
  heldDownloads,
  importUnsettled,
  phaseLabel,
  protocolClientName,
  replacedFailure,
  toDownloadEntry,
  type DownloadEntry,
} from './download-entry.js'
import { currentDownloadAssociations, type DownloadsBySeason } from './download-store.js'
import type { PreciseKind, Reading } from '../../shared/season-status.js'
import { browserSendRoutes, torrentPrivate, type BrowserSendRoutes, type ReleaseSendRoute } from './send-routes.js'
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
  candidateConfirmText,
  candidatesIntro,
  checkBlockedReason,
  describeUsenet,
  uploadCandidates,
  uploadChoice,
  usenetTotals,
  type UploadCandidates,
  type UsenetInfo,
} from './usenet-review.js'
import { cutsListed, withCuts } from '../../shared/episode-cuts.js'
import { cutsView, type CutsView } from './episode-cuts.js'
import { formatBytes, releaseTags, sameValues, seasonLabel, sizeDelta } from './utils.js'
import { seasonSummary, type PartReleases, type SeasonSummary } from './season-summary.js'
import { titleSummary, type TitleSummary } from './title-summary.js'

function perRelease<T>(derive: (release: AnyRelease) => T): (release: AnyRelease) => T {
  const kept = new WeakMap<AnyRelease, { value: T }>()
  return release => {
    let found = kept.get(release)
    if (!found) kept.set(release, (found = { value: derive(release) }))
    return found.value
  }
}

const identityOf = perRelease(releaseIdentity)

/**
 * SeaDex can replace the release at an index while an older answer is still cached, and that answer must not decide the
 * new release's send.
 */
const currentAvailability = (
  byRelease: Record<number, UsenetAvailabilityResult> | undefined,
  release: Release,
  index: number,
): UsenetAvailabilityResult | undefined =>
  byRelease?.[index]?.identity === identityOf(release) ? byRelease[index] : undefined

export interface ReleaseFileScope {
  selected: boolean
  exact: boolean
  bytes: number
  approximateBytes: number | null
  count: number
  allNamed: boolean
  files: { name: string; size: number | null }[]
}

function releaseFileScope(rel: AnyRelease): ReleaseFileScope {
  const estimate = estimateDownloads([{ release: rel, category: '' }])
  const privateSources = rel.torrent_available ? [] : rel.private_sources || []
  const selectedByKey = new Map((rel.selected_files || []).map(name => [normalizeFile(name), name]))
  const selected = [...selectedByKey.values()]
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

const fileScopeOf = perRelease(releaseFileScope)
const wholeFileScopeOf = perRelease(rel => releaseFileScope(wholeRelease(rel)))
const episodesOf = perRelease(rel => episodeRangeLabel(fileScopeOf(rel).files.map(file => file.name)))
const wholeEpisodesOf = perRelease(rel => {
  const scope = wholeFileScopeOf(rel)
  return scope.allNamed ? episodeRangeLabel(scope.files.map(file => file.name)) : null
})

type Inspection = Loadable<{ release: AnyRelease }>

export interface SendVerdict {
  protocol: DownloadProtocol
  label: string
  enabled: boolean
  reason: string
  recommended: boolean
  facts: string
}

function categoryPhrase(config: Config | null, result: ResultItem, protocol: DownloadProtocol): string {
  const category = config ? downloadCategory(config, result, protocol) : ''
  return category ? `(category: ${category})` : 'without a category'
}

interface SendVerdictInput {
  result: ResultItem
  release: Release
  config: Config | null
  sendRoutes: BrowserSendRoutes
  sendRoute: ReleaseSendRoute
  availability?: UsenetAvailabilityResult
  transfers: DownloadEntry[]
  recommended?: ReadonlySet<number>
  inspected: AnyRelease | null
}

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
        ? protocol === 'usenet' && !requiresWholeRelease(rel)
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
        protocol === 'usenet' ? `to SABnzbd ${categoryNote}` : `to ${protocolClientName(protocol)}`,
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  const recommended = leaders.has(r.releases.indexOf(rel))
  return { protocol, label, enabled, reason, recommended, facts }
}

function seasonsLabel(seasons: number[]): string {
  const sorted = [...new Set(seasons)].sort((left, right) => left - right)
  if (sorted.length === 1) return `Season ${sorted[0]}`
  const contiguous = sorted.every((season, index) => index === 0 || season === sorted[index - 1] + 1)
  const last = sorted[sorted.length - 1]
  if (contiguous) return `Seasons ${sorted[0]}–${last}`
  return `Seasons ${sorted.slice(0, -1).join(', ')} and ${last}`
}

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
  const heldNote =
    held.length && !everyHeld
      ? `${seasonsLabel(held)} already hold${held.length === 1 ? 's' : ''} this release and will be downloaded again`
      : null
  const scope = wholeFileScopeOf(rel)
  const usenetBytes = usenetTotals(availability).bytes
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

export interface ExclusionNote {
  title: string
  detail: string
  downloadable: boolean
}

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
      detail: 'The upgrade plan skips it.',
      downloadable: true,
    }
  return {
    title: `Excluded by your release preferences: ${rel.excluded_by}.`,
    detail: 'The upgrade plan skips it.',
    downloadable: true,
  }
}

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

export interface ReleaseRef {
  key: string
  release: number
}

export type Notify = (message: string, tone: 'success' | 'error' | 'info') => void

export interface ReviewPort {
  preflightDownload: typeof preflightDownload
  sendDownload: typeof sendDownload
}

export interface UsenetPort {
  revision(): number
  subscribe(listener: () => void): () => void
  observe: typeof observeUsenetAvailability
}

export interface DownloadsPort {
  bySeason(): DownloadsBySeason
  subscribe(listener: () => void): () => void
  control(recordId: string, action: DownloadAction, deleteFiles: boolean): Promise<void>
  reload(): Promise<void>
}

export interface CardHost {
  notify: Notify
  confirmRemove(entry: DownloadEntry): void
}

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

export type SendPayload = { kind: 'season' } | { kind: 'whole' } | { kind: 'nzb'; nzb: NzbChoice }

export type Command =
  | ({ type: 'sync'; detailsOpen: boolean } & CardInputs)
  | { type: 'season'; key: string; open: boolean }
  | { type: 'leave-season'; key: string }
  | { type: 'pick'; ref: ReleaseRef; protocol: DownloadProtocol }
  | { type: 'cuts'; ref: ReleaseRef; files: string[] }
  | { type: 'nzb'; ref: ReleaseRef; source: string; nzb: string }
  | { type: 'send'; ref: ReleaseRef; payload: SendPayload }
  | { type: 'confirm' | 'cancel'; prompt: number }
  | { type: 'retry' | 'dismiss'; ref: ReleaseRef }
  | { type: 'usenet'; ref: ReleaseRef; work: 'refresh' | 'search' | 'check' }
  | { type: 'files'; work: 'retry' }
  | { type: 'pause' | 'resume' | 'ask-remove'; entry: DownloadEntry }
  | { type: 'remove'; entry: DownloadEntry; deleteFiles: boolean }

export type Dispatch = (command: Command) => Promise<boolean>

export interface CardSnapshot {
  downloads: { active: DownloadEntry[]; busy: string | null }
  seasons: Record<string, SeasonSummary>
  title: TitleSummary
  details: { seasons: Record<string, SeasonView> } | null
}

export interface SeasonView {
  summary: SeasonSummary
  availabilityError: string | null
  activeReleases: number[]
  manualOnly: { season: boolean; byPart: Record<string, boolean> }
  rows: RowView[]
}

export interface RowLeader {
  group: string
  why: 'preferences' | 'sendable' | 'order'
  difference: string | null
}

export type RowPrompt = { id: number } & (
  | { kind: 'redownload'; what: string; destination: string }
  | { kind: 'whole'; destination: string }
  | { kind: 'nzb'; findings: { label: string | null; text: string }[]; indexer: string; category: string }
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
  recheck: boolean
  search: { again: boolean } | null
  check: { enabled: boolean } | null
  checked: { at: string; stale: boolean; refreshing: boolean } | null
  firstCheck: boolean
  refreshError: { message: string; usable: boolean } | null
  candidates: {
    intro: string
    ready: boolean
    sendable: boolean
    uploads: (UploadCandidates & { label: string | null })[]
    /** Set when more than one upload needs an NZB; `waits` says what is still missing. */
    choice: { nzbs: Record<string, string>; waits: string | null } | null
  } | null
}

export interface RowView {
  planEligible: boolean
  ref: ReleaseRef
  identity: string
  yourFiles: ReturnType<typeof releaseOwnership>
  owned: boolean
  transfers: TransferView[]
  overall: MultiTransferProgress | null
  inClient: boolean
  complete: boolean
  status: string | null
  send: SendVerdict
  whole: (SendVerdict & { complete: boolean; everyHeld: boolean }) | null
  sending: 'season' | 'whole' | null
  locked: boolean
  busy: boolean
  prompt: RowPrompt | null
  failure: { message: string; retryable: boolean } | null
  destination: string
  recommended: boolean
  targeted: boolean
  episodeRange: string | null
  episodeSummary?: string
  tags: string[]
  leader: RowLeader | null
  exclusion: ExclusionNote | null
  wrongEpisodes: string | null
  bundledSpecials: string | null
  forbidden: boolean
  manualOnly: boolean
  publicOnly: boolean
  usenetEnabled: boolean
  manualSource: { href: string; label: string } | null
  action: { kind: 'button' } | { kind: 'link'; href: string; label: string } | null
  decision: 'status' | 'forbidden' | 'public_only' | 'manual' | 'usenet_only' | 'sizes'
  sizes: { download: string; libraryChange: string; note: string | null }
  method: {
    tabStop: DownloadProtocol
    torrent: { usable: boolean; title: string }
    usenet: { usable: boolean; title: string }
  } | null
  cuts: CutsView | null
  usenet: UsenetRowView | null
  files: RowFiles | null
}

export type RowFiles = Loadable<{ fullRelease: boolean } & ReleaseFileScope>

export interface ReleaseActions {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => CardSnapshot
  dispatch: Dispatch
  dispose: () => void
}

interface SeasonAvailability {
  signature: string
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
    | { kind: 'nzb'; chosen: { number: number | null; candidate: UsenetCandidate }[] }
    | {
        kind: 'low_space'
        protocol: DownloadProtocol
        reason: 'low' | 'unknown'
        checks: DiskSpaceCheck[]
        planId: string
      }
  )

interface ReviewedPlan {
  planId: string
  checks: DiskSpaceCheck[]
}

const sendKey = (ref: ReleaseRef) => `${ref.key}\u0000${ref.release}`

function freeSpaceNote(checks: DiskSpaceCheck[]): string {
  const free = [...new Set(checks.map(check => check.free_bytes))]
  return free.length === 1 && free[0] !== null ? ` · ${formatBytes(free[0]) || '0 B'} free` : ''
}

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path
const HASH_NAME = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const ATTENTION_PHASES = new Set<DownloadPhase>(['error', 'missing', 'acceptance_unknown'])
const FRESH_OBSERVATION_MS = 60_000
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

function transferName(
  transfer: DownloadEntry,
  torrent: AnyTorrent | undefined | typeof FILES_WAITING,
  title: string,
): TransferView['name'] {
  const scope = transfer.scope || []
  if (scope.length === 1) return { label: baseName(scope[0]), path: scope[0] }
  if (torrent === FILES_WAITING) return null
  const only = torrent && fileSummary(torrent).file_count === 1 ? namedFiles(torrent)[0] : undefined
  if (only) return { label: baseName(only.name), path: only.name }
  const live = transfer.title.trim()
  if (live && live !== title && !live.startsWith('usenet:') && !HASH_NAME.test(live)) return { label: live, path: live }
  if (scope.length > 1) return { label: `${scope.length} selected files`, path: scope.join('\n') }
  return null
}

const FILES_WAITING = Symbol('files waiting')

type SeasonDownloads = Record<number, DownloadEntry[]>
const NO_DOWNLOADS: SeasonDownloads = Object.freeze({})

interface CardDownloads {
  index: DownloadsBySeason
  own: DownloadProgress[]
  group: GroupedCard
  bySeason: Record<string, SeasonDownloads>
  sources: Record<string, readonly DownloadProgress[]>
  active: DownloadEntry[]
}

function multiTransferProgress(
  transfers: DownloadEntry[],
  catalog: (transfer: DownloadEntry) => AnyTorrent | undefined,
): MultiTransferProgress {
  const expectedBytes = (transfer: DownloadEntry): number | null => {
    if (transfer.total_size > 0) return transfer.total_size
    const torrent = catalog(transfer)
    if (!torrent) return null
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
  for (const transfer of transfers.filter(each => !replacedFailure(each, transfers))) {
    const bytes = expectedBytes(transfer) || (transfer.phase === 'complete' ? transfer.downloaded : 0)
    if (bytes > 0) {
      total += bytes
      downloaded += transfer.phase === 'complete' ? bytes : Math.min(transfer.downloaded, bytes)
    } else unknown++
    if (transfer.phase === 'downloading') speed += transfer.speed
  }
  for (const transfer of transfers) {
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

const scopeSize = (fileScope: ReleaseFileScope) =>
  fileScope.exact
    ? formatBytes(fileScope.bytes) || '0 B'
    : fileScope.approximateBytes !== null
      ? `~${formatBytes(fileScope.approximateBytes) || '0 B'}`
      : 'size unavailable'

function scopeLabel(fileScope: ReleaseFileScope): string {
  const count = fileScope.count
  return `${fileScope.selected ? `${count} selected file${count === 1 ? '' : 's'}` : 'Whole release'} · ${scopeSize(fileScope)}`
}

function allowed(row: RowView, payload: SendPayload): boolean {
  if (payload.kind === 'season') return row.send.enabled
  if (payload.kind === 'whole') return Boolean(row.whole?.enabled)
  return Boolean(row.usenet?.candidates?.sendable && chosenCandidates(row, payload.nzb))
}

function chosenCandidates(
  row: RowView,
  nzb: NzbChoice,
): { number: number | null; candidate: UsenetCandidate }[] | null {
  const candidates = row.usenet?.candidates
  if (!candidates || Boolean(candidates.choice) !== (typeof nzb !== 'string')) return null
  const chosen = candidates.uploads.flatMap(({ source, number, list }) => {
    const entry = typeof nzb === 'string' ? nzb : nzb[source]
    const item = list.find(each => each.choosable && each.candidate.entry_id === entry)
    return item ? [{ number: candidates.choice ? number : null, candidate: item.candidate }] : []
  })
  const distinct = new Set(chosen.map(({ candidate }) => candidate.entry_id)).size
  return distinct === candidates.uploads.length ? chosen : null
}

const payloadProtocol = (row: RowView, payload: SendPayload): DownloadProtocol =>
  payload.kind === 'nzb' ? 'usenet' : payload.kind === 'whole' && row.whole ? row.whole.protocol : row.send.protocol

function promptHolds(prompt: StoredPrompt, row: RowView): boolean {
  if (row.identity !== prompt.identity || !allowed(row, prompt.payload)) return false
  if (prompt.kind === 'redownload') return row.owned
  if (prompt.kind === 'whole') return Boolean(row.whole?.everyHeld)
  if (prompt.kind === 'low_space') return payloadProtocol(row, prompt.payload) === prompt.protocol
  return true
}

function withoutPrompt(details: CardSnapshot['details'], prompt: ReleaseRef): CardSnapshot['details'] {
  const season = details?.seasons[prompt.key]
  const row = season?.rows[prompt.release]
  if (!details || !season || !row?.prompt) return details
  const rows = season.rows.map(each => (each === row ? { ...row, prompt: null } : each))
  return { seasons: { ...details.seasons, [prompt.key]: { ...season, rows } } }
}

function uploadLabel(rel: AnyRelease, { source, number }: UploadCandidates): string {
  const upload =
    rel.private_sources?.find(each => each.id === source) ??
    rel.torrent_files?.find(each => each.hash.toLowerCase() === source)
  if (!upload) return `Upload ${number}`
  const { file_count: files, total_bytes: bytes } = fileSummary(upload)
  return [
    `Upload ${number}`,
    namesEveryFile(upload) && episodeRangeLabel(namedFiles(upload).map(file => file.name)),
    `${files} file${files === 1 ? '' : 's'}`,
    bytes && formatBytes(bytes),
  ]
    .filter(Boolean)
    .join(' · ')
}

function rowFiles(inspection: Inspection, rel: Release): RowFiles | null {
  if (inspection.state !== 'ready') return inspection
  const scope = fileScopeOf(inspection.release)
  if (!scope.files.length) return null
  return {
    state: 'ready',
    ...scope,
    fullRelease: scope.selected && rel.size > 0 && (!scope.exact || scope.bytes !== rel.size),
  }
}

export function createReleaseActions(ports: ReleaseActionsPorts, initial: CardInputs): ReleaseActions {
  let inputs = initial
  let detailsOpen = false
  let routes: { config: Config | null; value: BrowserSendRoutes } | null = null
  let stopRevision: (() => void) | null = null
  let stopFiles: (() => void) | null = null
  let filesSeen: ReturnType<FilesPort['get']>[] = []
  const openSeasons = new Set<string>()
  let availability: Record<string, SeasonAvailability> = {}
  const requests = new Map<string, { controller: AbortController; signature: string }>()
  const requested = new Map<string, string>()
  let picks: Record<string, DownloadProtocol> = {}
  let cutPicks: Record<string, string[]> = {}
  let nzbPicks: Record<string, Record<string, string>> = {}
  let prompt: StoredPrompt | null = null
  let promptSeq = 0
  let sending: (ReleaseRef & { whole: boolean }) | null = null
  const leftSeasons = new Set<string>()
  const failures = new Map<string, { identity: string; message: string; payload: SendPayload }>()
  let busy: string | null = null
  const listeners = new Set<() => void>()
  let stopDownloads: (() => void) | null = null
  let snapshot: CardSnapshot | null = null
  let details: CardSnapshot['details'] = null
  let grouped: CardDownloads | null = null
  let built: CardDownloads | null = null

  const changed = () => {
    snapshot = null
    for (const listener of [...listeners]) listener()
  }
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
  const cutKey = (key: string, release: Release) => `${key}\u0000${identityOf(release)}`
  const cutsOf = (key: string, release: Release): string[] => {
    const chosen = cutPicks[cutKey(key, release)] ?? []
    return cutsListed(release, chosen) ? chosen : []
  }
  const seasonOf = (key: string) => inputs.group.seasons.find(season => season.key === key)
  const observing = () => detailsOpen && sendRoutes().usenetAllowed

  const titleKeys = () => titleKeysOf(inputs.group.seasons)
  const readFiles = () => titleKeys().map(libraryKey => ports.files.get(libraryKey))
  const requestFiles = () => {
    for (const libraryKey of titleKeys()) ports.files.load(libraryKey)
  }
  const retryFiles = () => {
    const failed = titleKeys().filter(libraryKey => ports.files.get(libraryKey)?.state === 'failed')
    for (const libraryKey of failed) ports.files.retry(libraryKey)
    return failed.length
  }
  const onFiles = () => {
    requestFiles()
    const now = readFiles()
    if (sameValues(now, filesSeen)) return
    filesSeen = now
    changed()
  }
  const inspectionOf = (item: ResultItem, index: number): Inspection => {
    const rel = item.releases[index]
    if (!item.library_key) return { state: 'ready', release: rel }
    const manifest = ports.files.get(item.library_key)
    if (!manifest || manifest.state === 'loading') return LOADING
    if (manifest.state === 'failed') return manifest
    const entry = seasonFilesOf(manifest.files, item.key)?.releases[index]
    return entry?.identity === identityOf(rel) ? { state: 'ready', release: inspectedRelease(rel, entry) } : LOADING
  }

  const downloads = () => {
    const index = ports.downloads.bySeason()
    if (grouped?.index === index && grouped.group === inputs.group) return grouped
    const seasons = inputs.group.seasons
    const own = [...new Set(seasons.flatMap(season => index.get(lastingKey(season.key)) ?? []))]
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
      if (item.phase !== 'complete' || !associations.length || importUnsettled(entry)) active.push(entry)
    }
    const previous = grouped
    const sources: Record<string, readonly DownloadProgress[]> = {}
    for (const season of seasons) {
      const rows = (sources[season.key] = index.get(lastingKey(season.key)) ?? [])
      const kept = previous?.sources[season.key]
      const same = kept && previous.group.seasons.includes(season) && sameValues(kept, rows)
      bySeason[season.key] = same ? previous.bySeason[season.key] : (bySeason[season.key] ?? NO_DOWNLOADS)
    }
    grouped = { index, own, group: inputs.group, bySeason, sources, active }
    return grouped
  }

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

  const buildRow = (
    item: ResultItem,
    index: number,
    seasonAvailability: SeasonAvailability | undefined,
    recommended: ReadonlySet<number>,
    canSend: (release: Release, index: number) => boolean,
    entries: DownloadEntry[],
    parts: ReadonlyMap<string, SeasonPart<Release>>,
    planEligible: boolean,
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
    const chosenCuts = cutsOf(key, rel)
    const sentCuts = sendRoute.protocol === 'torrent' ? chosenCuts : []
    const sent = withCuts(rel, sentCuts)
    const fileScope = fileScopeOf(sent)
    const inspection = inspectionOf(item, index)
    const inspected = inspection.state === 'ready' ? inspection.release : null
    const usenetUsable = sendRoute.usenet.sendable || Boolean(wholeRoute?.usenet.sendable)
    const held = heldDownloads(entries, usenetUsable)
    const verdictInput: SendVerdictInput = {
      result: item,
      release: rel,
      config,
      sendRoutes: send,
      sendRoute,
      availability: rowAvailability,
      transfers: held,
      recommended,
      inspected,
    }
    const verdict = sendVerdict(verdictInput)
    const wholeVerdict = wholeRoute ? wholeReleaseVerdict({ ...verdictInput, sendRoute: wholeRoute }) : null
    const wholeTransfers = held.filter(wholeTransfer)

    const active = held.filter(transfer => transfer.phase !== 'complete')
    const complete = held.length > 0 && active.length === 0
    const inClient = active.length > 0
    const ownership = releaseOwnership(rel)
    const owned = releaseOwned(rel)
    const verified = ownership === 'verified'
    const isBest = rel.kind === 'best'
    const publicOnly = (config?.tracker_mode || DEFAULT_TRACKER_MODE) === 'public'
    const usenetEnabled = send.usenetAllowed
    const protocol = verdict.protocol
    const torrentRoute = (wholeRoute ?? sendRoute).torrent
    const torrentUsable = torrentRoute.open
    const manualOnly = protocol === 'torrent' && torrentPrivate(torrentRoute) && !inClient && !complete && !usenetUsable
    const forbidden = releaseForbidden(rel) && !inClient && !complete
    const tracker = rel.tracker.trim()
    const privateTracker = !rel.torrent_available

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
    const competing = item.releases.filter(other => (other.part || '') === part).length > 1

    const releasePart = parts.get(rel.part || '')
    const seadexPage = rel.url || releasePart?.url || item.url
    const manualSource = rel.tracker_url
      ? { href: rel.tracker_url, label: `Open on ${tracker || 'the tracker'}` }
      : seadexPage
        ? { href: seadexPage, label: 'Open on SeaDex' }
        : null

    const sizeLabel = scopeSize(fileScope)
    const usenetBytes = usenetTotals(rowAvailability).bytes
    const selection = rel.episode_selection
    const localSize = selection ? selection.local_size : releasePart?.localSize

    const usenetInfo: UsenetInfo | null = usenetEnabled
      ? describeUsenet(rowAvailability, send.usenetReady, Boolean(rel.private_sources?.length), send.prowlarrConfigured)
      : null
    const privateSearch = rowAvailability?.search === 'prowlarr'
    const uploads =
      privateSearch && rowAvailability.aggregate !== 'available'
        ? uploadCandidates(rowAvailability, nzbPicks[cutKey(key, rel)] ?? {})
        : []
    const nzbCandidates = uploads.flatMap(({ list }) => list.map(item => item.candidate))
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
                  intro: candidatesIntro(nzbCandidates, uploads.length),
                  ready: send.usenetReady,
                  sendable: send.usenetReady && !inClient && !complete,
                  uploads: uploads.map(upload => ({
                    ...upload,
                    label: uploads.length > 1 ? uploadLabel(inspected ?? rel, upload) : null,
                  })),
                  choice: uploads.length > 1 ? uploadChoice(uploads) : null,
                }
              : null,
          }
        : null

    const torrentOf = (release: AnyRelease) => {
      const byHash = new Map((release.torrent_files || []).map(catalog => [catalog.hash.toLowerCase(), catalog]))
      return (transfer: DownloadEntry) =>
        transfer.source_hash ? byHash.get(transfer.source_hash.toLowerCase()) : undefined
    }
    const catalog = torrentOf(inspected ?? rel)

    const row: RowView = {
      planEligible,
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
        ? `Download completed in ${clientName(held[0].client)}`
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
      episodeRange: item.arr === 'Sonarr' && part && inspected && !rel.episode_misfit ? episodesOf(inspected) : null,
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
      tags: releaseTags(rel),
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
          ? !(publicOnly && (privateTracker || !forbidden)) && manualSource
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
                : protocol === 'torrent' && !torrentUsable && usenetUsable
                  ? 'usenet_only'
                  : 'sizes',
      sizes: {
        download:
          protocol === 'usenet'
            ? usenetBytes
              ? `~${formatBytes(usenetBytes)}`
              : 'Size unavailable'
            : sizeLabel.replace(/^s/, 'S'),
        libraryChange:
          owned || verified || !(sent.size > 0)
            ? ''
            : localSize === undefined
              ? 'Unknown'
              : localSize > 0
                ? sizeDelta(sent.size, localSize) || 'No change'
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
              tabStop: (protocol === 'torrent' ? torrentUsable : usenetUsable)
                ? protocol
                : torrentUsable
                  ? 'torrent'
                  : 'usenet',
              torrent: {
                usable: torrentUsable,
                title: rel.torrent_available
                  ? 'Download with qBittorrent'
                  : torrentRoute.viaProwlarr
                    ? 'Find on the private tracker through Prowlarr and download with qBittorrent'
                    : 'No magnet available (private tracker)',
              },
              usenet: { usable: usenetUsable, title: usenetInfo?.detail || 'Usenet availability not checked' },
            }
          : null,
      cuts:
        owned || inClient || complete || forbidden || manualOnly || requiresWholeRelease(rel)
          ? null
          : cutsView(rel, chosenCuts, sendRoute.protocol),
      usenet,
      files:
        inClient || complete || forbidden || protocol === 'usenet' || manualOnly
          ? null
          : rowFiles(
              inspection.state === 'ready'
                ? { state: 'ready', release: withCuts(inspection.release, sentCuts) }
                : inspection,
              sent,
            ),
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
      const indexers = stored.chosen.map(({ candidate }) => candidate.indexer || 'the indexer')
      return {
        id,
        kind: 'nzb',
        findings: stored.chosen.map(({ number, candidate }) => ({
          label: number === null ? null : `Upload ${number}: ${candidate.title || 'Untitled post'}`,
          text: candidateConfirmText(candidate, rel.releaseGroup),
        })),
        indexer: [...new Set(indexers)].join(' and '),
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

  const currentSeasonAvailability = (item: ResultItem) => {
    const stored = availability[item.key]
    return stored?.signature === signatureOf(item) ? stored : undefined
  }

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
      cutPicks[cutKey(item.key, release)],
      nzbPicks[cutKey(item.key, release)],
      failures.get(sendKey({ key: item.key, release: index })),
    ]),
  ]
  const summaries = new WeakMap<ResultItem, SeasonSummary>()
  const summaryOf = (item: ResultItem): SeasonSummary => {
    let summary = summaries.get(item)
    if (!summary) summaries.set(item, (summary = seasonSummary(item)))
    return summary
  }
  let summarized: { seasons: readonly ResultItem[]; byKey: Record<string, SeasonSummary> } | null = null
  const seasonSummaries = () => {
    const { seasons } = inputs.group
    if (summarized?.seasons !== seasons)
      summarized = { seasons, byKey: Object.fromEntries(seasons.map(item => [item.key, summaryOf(item)])) }
    return summarized.byKey
  }
  let titled: { group: GroupedCard; seasons: readonly ResultItem[]; summary: TitleSummary } | null = null
  const titleOf = () => {
    const { group } = inputs
    if (titled?.seasons !== group.seasons || titled.group.arr !== group.arr)
      titled = { group, seasons: group.seasons, summary: titleSummary(group) }
    return titled.summary
  }
  const seasonViews = new Map<string, { inputs: unknown[]; view: SeasonView }>()
  const seasonView = (item: ResultItem, entries: SeasonDownloads): SeasonView => {
    const current = seasonInputs(item, entries)
    const kept = seasonViews.get(item.key)
    if (kept && sameValues(kept.inputs, current)) return kept.view
    const view = buildSeason(item, entries)
    seasonViews.set(item.key, { inputs: current, view })
    return view
  }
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
      return works(send.release(item, release, row)) || works(send.whole(item, release, row))
    }
    const recommended = recommendedReleases(item, canSend)
    const manualOnly = (releases: PartReleases, reading: Reading<PreciseKind>) => {
      const wanted = releases.filter(({ release }) => !releaseOwned(release))
      return (
        send.mode === 'torrent_only' &&
        (reading.kind === 'upgrade' || reading.kind === 'ignored') &&
        wanted.length > 0 &&
        wanted.every(({ release }) =>
          torrentPrivate((send.whole(item, release, undefined) ?? send.release(item, release, undefined)).torrent),
        )
      )
    }
    const parts = seasonParts(item)
    const partsByKey = new Map(parts.map(part => [part.key, part]))
    const offered = new Set(wantedParts(item).flatMap(part => part.options.map(option => option.index)))
    const summary = summaryOf(item)
    return {
      summary,
      availabilityError: seasonAvailability?.error ?? null,
      activeReleases: Object.entries(entries)
        .filter(([, transfers]) => transfers.some(transfer => transfer.phase !== 'complete'))
        .map(([index]) => Number(index)),
      manualOnly: {
        season: !summary.split && manualOnly(summary.releases, summary.reading),
        byPart: Object.fromEntries(summary.namedParts.map(part => [part.key, manualOnly(part.releases, part.reading)])),
      },
      rows: item.releases.map((_, index) =>
        buildRow(
          item,
          index,
          seasonAvailability,
          recommended,
          canSend,
          entries[index] || [],
          partsByKey,
          offered.has(index),
        ),
      ),
    }
  }

  const buildDetails = (): NonNullable<CardSnapshot['details']> => {
    const { bySeason } = downloads()
    const seasons = Object.fromEntries(
      inputs.group.seasons.map(item => [item.key, seasonView(item, bySeason[item.key] ?? NO_DOWNLOADS)]),
    )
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

  const watched = (key: string) => detailsOpen && !leftSeasons.has(key)

  const rowOf = (ref: ReleaseRef) =>
    detailsOpen ? getSnapshot().details?.seasons[ref.key]?.rows[ref.release] : undefined

  /**
   * Pauses (`low_space`) only when free space is not established. `reviewed` is a plan the person chose to send anyway;
   * if the server no longer holds it, the release is reviewed afresh.
   */
  const run = async (
    target: ReleaseRef,
    payload: SendPayload,
    protocol: DownloadProtocol,
    reviewed?: ReviewedPlan,
  ): Promise<boolean> => {
    const ref: ReleaseRef = { key: target.key, release: target.release }
    const season = seasonOf(ref.key)
    const release = season?.releases[ref.release]
    if (sending || !season || !release) return false
    const id = sendKey(ref)
    const identity = identityOf(release)
    const label = () =>
      [!watched(ref.key) && season.title, seasonLabel(season), release.releaseGroup || season.title]
        .filter((name, index, names) => name && names.indexOf(name) === index)
        .join(' · ')
    sending = { ...ref, whole: payload.kind === 'whole' }
    prompt = null
    failures.delete(id)
    changed()
    const report = (message: string) => {
      failures.set(id, { identity, message, payload })
      changed()
      if (!watched(ref.key)) ports.host.notify(`Could not send ${label()}: ${message}`, 'error')
    }
    let submitted = false
    let expired = false
    try {
      const plan = reviewed ?? (await review(ref, identity, payload, protocol))
      if (!plan) return true
      submitted = true
      const outcome = await ports.review.sendDownload(plan.planId, protocol, {
        whole_source: true,
        disk_space: true,
      })
      if (outcome.kind === 'expired') {
        submitted = false
        if (reviewed) expired = true
        else report(outcome.reason)
      } else if (outcome.kind === 'rejected') report(outcome.reason)
      else if (outcome.kind === 'acceptance_unknown') {
        const where = clientName(outcome.client)
        report(
          `${outcome.reason ?? `${where} was asked to start this download but did not confirm it.`} Check ${where} before retrying.`,
        )
      } else if (outcome.kind === 'covered')
        ports.host.notify(`${label()} is already in ${clientName(outcome.client)}. Nothing new was sent.`, 'info')
      else ports.host.notify(`Sent ${label()} to ${clientName(outcome.client)}${freeSpaceNote(plan.checks)}`, 'success')
    } catch (error) {
      report(errorMessage(error))
    } finally {
      sending = null
      changed()
      if (submitted) await ports.downloads.reload()
    }
    return expired ? run(ref, payload, protocol) : true
  }

  const review = async (
    ref: ReleaseRef,
    identity: string,
    payload: SendPayload,
    protocol: DownloadProtocol,
  ): Promise<ReviewedPlan | null> => {
    const release = seasonOf(ref.key)?.releases[ref.release]
    const cuts = release && payload.kind === 'season' && protocol === 'torrent' ? cutsOf(ref.key, release) : []
    const preflight = await ports.review.preflightDownload(
      [
        {
          ...ref,
          identity,
          protocol,
          ...(payload.kind === 'nzb' ? { nzb: payload.nzb } : {}),
          ...(payload.kind === 'whole' ? { whole_release: true } : {}),
          ...(cuts.length ? { cuts } : {}),
        },
      ],
      'single',
      !freshlyObserved(ref),
    )
    const blocked = preflight.blocked.find(row => row.key === ref.key && row.release === ref.release)
    if (blocked) throw new Error(blocked.reason)
    if (!preflight.units.length) throw new Error('This release is already queued in the download client')
    const low = preflight.disk_space.some(check => check.sufficient === false)
    const unknown = preflight.disk_space.some(check => check.free_bytes === null)
    if (low || unknown) {
      if (!watched(ref.key))
        throw new Error(
          `${low ? 'there is not enough free space' : 'the free space could not be checked'}. Download it again to confirm.`,
        )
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

  const requestSend = async (ref: ReleaseRef, payload: SendPayload) => {
    const row = rowOf(ref)
    if (!row || sending || !allowed(row, payload)) return false
    const ask = (stored: StoredPrompt) => {
      prompt = stored
      changed()
      return true
    }
    const base = { ...ref, id: ++promptSeq, identity: row.identity }
    if (payload.kind === 'season' && row.owned) return ask({ ...base, payload, kind: 'redownload' })
    if (payload.kind === 'whole' && row.whole?.everyHeld) return ask({ ...base, payload, kind: 'whole' })
    // An unproven NZB is only sent after the person confirms it is the release.
    if (payload.kind === 'nzb') {
      const chosen = chosenCandidates(row, payload.nzb)
      return chosen ? ask({ ...base, payload, kind: 'nzb', chosen }) : false
    }
    return run(ref, payload, payloadProtocol(row, payload))
  }

  const confirm = async (id: number) => {
    const held = prompt
    if (!held || held.id !== id) return false
    const row = rowOf(held)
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

  const sync = async (next: CardInputs, open: boolean) => {
    const inputsChanged = next.group !== inputs.group || (open && next.config !== inputs.config)
    const opened = open && !detailsOpen
    const closed = !open && detailsOpen
    inputs = { group: next.group, config: next.config }
    if (opened) {
      detailsOpen = true
      stopRevision = ports.usenet.subscribe(onRevision)
      stopFiles = ports.files.subscribe(onFiles)
      retryFiles()
      requestFiles()
      filesSeen = readFiles()
    } else if (closed) {
      if (prompt) details = withoutPrompt(details, prompt)
      prompt = null
      closeDetails()
    } else if (inputsChanged && detailsOpen) {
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
    void Promise.all(reconcile())
  }

  const dispatch: Dispatch = async command => {
    switch (command.type) {
      case 'sync':
        return sync(command, command.detailsOpen)
      case 'season':
        if (!command.open) return openSeasons.delete(command.key)
        openSeasons.add(command.key)
        leftSeasons.delete(command.key)
        await load(command.key)
        return true
      case 'leave-season':
        openSeasons.delete(command.key)
        requests.get(command.key)?.controller.abort()
        requests.delete(command.key)
        requested.delete(command.key)
        leftSeasons.add(command.key)
        if (prompt?.key === command.key) {
          prompt = null
          changed()
        }
        return true
      case 'pick': {
        const row = rowOf(command.ref)
        if (!row) return false
        picks = { ...picks, [pickKey(command.ref.key, row.identity)]: command.protocol }
        changed()
        return true
      }
      case 'cuts': {
        const release = seasonOf(command.ref.key)?.releases[command.ref.release]
        if (!release || !cutsListed(release, command.files)) return false
        if (sameValues(cutsOf(command.ref.key, release), command.files)) return true
        cutPicks = { ...cutPicks, [cutKey(command.ref.key, release)]: command.files }
        changed()
        return true
      }
      case 'nzb': {
        const release = seasonOf(command.ref.key)?.releases[command.ref.release]
        const uploads = rowOf(command.ref)?.usenet?.candidates?.uploads
        const upload = uploads?.find(each => each.source === command.source)
        if (!release || !upload?.list.some(item => item.choosable && item.candidate.entry_id === command.nzb))
          return false
        const pickedKey = cutKey(command.ref.key, release)
        const others = Object.entries(nzbPicks[pickedKey] ?? {}).filter(([, nzb]) => nzb !== command.nzb)
        nzbPicks = { ...nzbPicks, [pickedKey]: { ...Object.fromEntries(others), [command.source]: command.nzb } }
        if (prompt?.kind === 'nzb' && sendKey(prompt) === sendKey(command.ref)) prompt = null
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
      if (detailsOpen) closeDetails()
    },
  }
}
