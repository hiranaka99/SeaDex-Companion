// What a release row can do with its release, decided per card: the send verdict its download button shows,
// and the one-click send behind it. The card answers a row by season and release; the season details only lay
// the rows out.

import { downloadCategory } from '../../shared/arr-instances.js'
import { normalizeTorrentPath as normalizeFile, releaseForbidden, releaseOwned } from '../../shared/download-plan.js'
import { wholeRelease, wholeReleaseOf, wholeTransfer } from '../../shared/split-season.js'
import { estimateDownloads } from '../../shared/download-estimate.js'
import { bundledSpecialLabel, episodeRangeLabel, releaseIdentity } from '../../shared/releases.js'
import { EPISODE_MISFIT_TITLE, episodeMisfitDetail } from '../../shared/episode-order.js'
import type { UsenetAvailabilityResult } from '../../shared/usenet-contracts.js'
import { errorMessage } from '../../shared/errors.js'
import type { DiskSpaceCheck, DownloadProtocol, preflightDownload, sendDownload } from './api.js'
import { clientName, phaseLabel, protocolClientName, type DownloadEntry } from './download-entry.js'
import type { BrowserSendRoutes, ReleaseSendRoute } from './send-routes.js'
import type { Config, Release, ResultItem } from './types.js'
import { describeUsenet } from './usenet-review.js'
import { formatBytes, seasonLabel } from './utils.js'

/**
 * The release's Usenet availability, when the answer is about this very release. SeaDex can replace the release at
 * an index while an older answer is still cached, and that answer must not decide the new release's send.
 */
export const currentAvailability = (
  byRelease: Record<number, UsenetAvailabilityResult> | undefined,
  release: Release,
  index: number,
): UsenetAvailabilityResult | undefined =>
  byRelease?.[index]?.identity === releaseIdentity(release) ? byRelease[index] : undefined

/** The files a torrent send of this release covers, and how sure their size is. */
export interface ReleaseFileScope {
  /** Release preferences picked some of the release's files. */
  selected: boolean
  /** The size is known to the byte. */
  exact: boolean
  bytes: number
  /** An estimate of the whole release when its file list is incomplete. */
  approximateBytes: number | null
  files: { name: string; size: number | null }[]
}

export function releaseFileScope(rel: Release): ReleaseFileScope {
  const estimate = estimateDownloads([{ release: rel, category: '' }])
  const privateFiles = rel.torrent_available ? [] : (rel.private_sources || []).flatMap(source => source.files)
  const selected = [...new Map((rel.selected_files || []).map(name => [normalizeFile(name), name])).values()]
  // SeaDex lists a private torrent's files with exact sizes, even without its hash.
  const privateBytes = privateFiles.length
    ? (selected.length
        ? privateFiles.filter(file => selected.some(name => normalizeFile(name) === normalizeFile(file.name)))
        : privateFiles
      ).reduce((sum, file) => sum + file.length, 0)
    : null
  const exact =
    privateBytes !== null ||
    (estimate.torrents.length > 0 && estimate.unknown_torrents === 0 && estimate.approximate_torrents === 0)
  const catalogs = new Map<string, { name: string; sizes: number[] }>()
  const sources = [
    ...(rel.torrent_files || []).filter(catalog =>
      rel.info_hashes.some(hash => hash.toLowerCase() === catalog.hash.toLowerCase()),
    ),
    ...(privateFiles.length ? [{ hash: '', files: privateFiles }] : []),
  ]
  for (const catalog of sources) {
    for (const file of catalog.files) {
      const key = normalizeFile(file.name)
      const current = catalogs.get(key) || { name: file.name, sizes: [] }
      current.sizes.push(file.length)
      catalogs.set(key, current)
    }
  }
  const names = selected.length ? selected : [...catalogs.values()].map(file => file.name)
  return {
    selected: selected.length > 0,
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

/** What a release row's download button offers, decided in one place. */
export interface SendVerdict {
  /** The protocol a send uses. */
  protocol: DownloadProtocol
  label: string
  /** A send can start: nothing of this release is in a client yet and the protocol can receive it. */
  enabled: boolean
  /** Where an enabled send goes, or why the release cannot be sent. */
  reason: string
  /** The row's recommended next step: the one release its season or cour leads with (`recommendedReleases`). */
  recommended: boolean
  /** What an enabled send covers and where it goes; empty when no send is possible. */
  facts: string
}

/**
 * The category the server files a send of this result under, as the row names it. A blank category, or an instance
 * that no longer exists, sends the release without one.
 */
export function categoryPhrase(config: Config | null, result: ResultItem, protocol: DownloadProtocol): string {
  const category = config ? downloadCategory(config, result, protocol) : ''
  return category ? `(category: ${category})` : 'without a category'
}

export interface SendVerdictInput {
  result: ResultItem
  release: Release
  config: Config | null
  sendRoutes: BrowserSendRoutes
  /** The send route of the send the verdict is for: the season's files, or for `wholeReleaseVerdict` the whole release. */
  sendRoute: ReleaseSendRoute
  /** The release's Usenet availability, already checked against its identity. */
  availability?: UsenetAvailabilityResult
  transfers: DownloadEntry[]
  /** Computed by the caller when it already has it; derived from the release otherwise. */
  fileScope?: ReleaseFileScope
  /** The releases whose buttons lead, from `recommendedReleases`; derived from the result alone otherwise. */
  recommended?: ReadonlySet<number>
}

/**
 * The one release per season or cour whose download button leads: your preferred target, else SeaDex's best
 * release. When several qualify, the first one that can be sent wins, then SeaDex's own order. Owned and excluded
 * releases never lead, so a season or cour with nothing worth sending recommends nothing.
 */
export function recommendedReleases(
  result: ResultItem,
  sendable: (release: Release, index: number) => boolean = () => true,
): Set<number> {
  const leaders = new Map<string, number>()
  result.releases.forEach((rel, index) => {
    if (releaseOwned(result, rel) || rel.excluded_by) return
    const part = rel.part || ''
    const targeted = result.releases.some(other => other.target && (other.part || '') === part)
    if (targeted ? rel.target !== true : rel.kind !== 'best') return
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
export function releaseDifference(rel: Release, leader: Release): string | null {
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

export function sendVerdict({
  result: r,
  release: rel,
  config,
  sendRoutes,
  sendRoute,
  availability,
  transfers,
  fileScope = releaseFileScope(rel),
  recommended: leaders = recommendedReleases(r),
}: SendVerdictInput): SendVerdict {
  const active = transfers.filter(transfer => transfer.phase !== 'complete')
  const complete = transfers.length > 0 && active.length === 0
  const inClient = active.length > 0
  const protocol = sendRoute.protocol
  const usable = protocol === 'torrent' ? sendRoute.torrent.open : sendRoute.usenet.sendable
  const enabled = !inClient && !complete && usable
  const owned = releaseOwned(r, rel)
  const categoryNote = categoryPhrase(config, r, protocol)
  const fileCount = `${fileScope.files.length} selected file${fileScope.files.length === 1 ? '' : 's'}`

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
            ? 'Season alone not on Usenet'
            : 'Usenet unavailable'
          : 'Unavailable'
        : protocol === 'usenet'
          ? owned
            ? 'Re-download on Usenet'
            : 'Download on Usenet'
          : fileScope.selected
            ? `${owned ? 'Re-download' : 'Download'} ${fileScope.files.length} file${fileScope.files.length === 1 ? '' : 's'}`
            : owned
              ? 'Re-download'
              : 'Download release'
  // Movies have no episodes; a number in a movie's filename is a version, year or audio layout.
  const episodes = r.arr === 'Sonarr' ? episodeRangeLabel(fileScope.files.map(file => file.name)) : null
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
export function seasonsLabel(seasons: number[]): string {
  const sorted = [...new Set(seasons)].sort((left, right) => left - right)
  if (sorted.length === 1) return `Season ${sorted[0]}`
  const contiguous = sorted.every((season, index) => index === 0 || season === sorted[index - 1] + 1)
  const last = sorted[sorted.length - 1]
  if (contiguous) return `Seasons ${sorted[0]}–${last}`
  return `Seasons ${sorted.slice(0, -1).join(', ')} and ${last}`
}

/**
 * What a split season row's "Download whole release" button offers: the same release without the season narrowing,
 * every split season it covers in one torrent or one NZB. `sendRoute` is the whole release's (`BrowserSendRoutes.whole`).
 * Null where the row has no whole release to offer. Only a download of the whole release counts as sent; one of this
 * season's files alone leaves the rest to switch on.
 */
export function wholeReleaseVerdict({
  result: r,
  release: rel,
  config,
  sendRoute,
  availability,
  transfers,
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
  const covered = seasonsLabel(seasons)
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
  const scope = releaseFileScope(wholeRelease(rel))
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
            r.arr === 'Sonarr' ? episodeRangeLabel(scope.files.map(file => file.name)) : null,
            // Without the torrent's file list there is no count to claim.
            scope.files.length ? `${scope.files.length} file${scope.files.length === 1 ? '' : 's'}` : null,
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
export function exclusionNote(result: ResultItem, rel: Release): ExclusionNote | null {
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
export function bundledSpecialsNote(rel: Release): string | null {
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

/** One release of one season: the season's result key and the release's index in it. */
export interface ReleaseRef {
  key: string
  release: number
}

/** Identifies one release of one season in per-release download state. */
export const sendKey = (ref: ReleaseRef) => `${ref.key}\u0000${ref.release}`

/** Whether `held` is about the release `ref` names. */
export const sameRelease = (held: ReleaseRef | null, ref: ReleaseRef) =>
  held !== null && held.key === ref.key && held.release === ref.release

/**
 * A one-click send that stopped before submission because the fit on disk is not established: a client reported
 * too little free space (`low`), or did not report free space at all (`unknown`).
 */
export interface LowSpaceHold extends ReleaseRef {
  protocol: DownloadProtocol
  /** An unproven NZB the user chose, sent again by "Send anyway". */
  nzb?: string
  /** The held send asks for the whole release, not the season's files. */
  whole?: true
  reason: 'low' | 'unknown'
  checks: DiskSpaceCheck[]
}

/** One-click send state of a card. */
export interface ReleaseSendsState {
  /** The release whose send is running, and whether it is its whole release; every other send waits for it. */
  sending: (ReleaseRef & { whole?: true }) | null
  lowSpace: LowSpaceHold | null
  /** The last failed send per release (`sendKey`), shown in that release's row until it is retried or dismissed. */
  errors: Record<string, string>
}

/** The part of the api a one-click send uses. */
export interface SendApi {
  preflightDownload: typeof preflightDownload
  sendDownload: typeof sendDownload
}

/** Shows a toast. */
export type Notify = (message: string, tone: 'success' | 'error' | 'info') => void

export interface ReleaseSendsOptions {
  api: SendApi
  /** Refreshes download progress once a send settled. */
  reload: () => Promise<void>
  notify: Notify
  /** Details are open, so a failure belongs to the release row rather than to a notification. */
  detailsShown: () => boolean
}

/** "412 GB free" when every destination reported its free space and they all agree on one figure. */
function freeSpaceNote(checks: DiskSpaceCheck[]): string {
  const free = [...new Set(checks.map(check => check.free_bytes))]
  return free.length === 1 && free[0] !== null ? ` · ${formatBytes(free[0]) || '0 B'} free` : ''
}

/**
 * The one-click sends of one card. A send pauses only when free space is not established: a client reports less
 * free space than the release needs, or reports no free space at all. The release row then asks before sending. An
 * estimated size with known free space, and whole Usenet sources, send without asking.
 */
export function createReleaseSends({ api, reload, notify, detailsShown }: ReleaseSendsOptions) {
  let state: ReleaseSendsState = { sending: null, lowSpace: null, errors: {} }
  const listeners = new Set<() => void>()
  let aborter: AbortController | null = null
  const update = (changes: Partial<ReleaseSendsState>) => {
    state = { ...state, ...changes }
    for (const listener of [...listeners]) listener()
  }
  const setError = (ref: ReleaseRef, message: string | null) => {
    const id = sendKey(ref)
    if (message !== null) return update({ errors: { ...state.errors, [id]: message } })
    if (!(id in state.errors)) return
    const { [id]: _, ...rest } = state.errors
    update({ errors: rest })
  }

  const run = async (
    season: ResultItem,
    index: number,
    protocol: DownloadProtocol,
    anyway: boolean,
    nzb?: string,
    whole?: boolean,
  ) => {
    if (state.sending) return
    const release = season.releases[index]
    if (!release) return
    const key = season.key
    const ref: ReleaseRef = { key, release: index }
    const label = `${seasonLabel(season)} · ${release.releaseGroup || season.title}`
    const controller = new AbortController()
    aborter = controller
    update({
      sending: { ...ref, ...(whole ? { whole: true as const } : {}) },
      ...(sameRelease(state.lowSpace, ref) ? { lowSpace: null } : {}),
    })
    setError(ref, null)
    // A failure belongs to the release row while Details is open; a closed modal falls back to a notification.
    const report = (message: string) => {
      setError(ref, message)
      if (!detailsShown()) notify(`Could not send ${label}: ${message}`, 'error')
    }
    try {
      const preflight = await api.preflightDownload(
        [
          {
            key,
            release: index,
            identity: releaseIdentity(release),
            protocol,
            ...(nzb ? { nzb } : {}),
            ...(whole ? { whole_release: true } : {}),
          },
        ],
        'single',
        true,
        controller.signal,
      )
      if (controller.signal.aborted) return
      const blocked = preflight.blocked.find(row => row.key === key && row.release === index)
      if (blocked) throw new Error(blocked.reason)
      if (!preflight.units.length) throw new Error('This release is already queued in the download client')
      const low = preflight.disk_space.some(check => check.sufficient === false)
      const unknown = preflight.disk_space.some(check => check.free_bytes === null)
      if (!anyway && (low || unknown)) {
        update({
          lowSpace: {
            ...ref,
            protocol,
            ...(nzb ? { nzb } : {}),
            ...(whole ? { whole: true as const } : {}),
            reason: low ? 'low' : 'unknown',
            checks: preflight.disk_space,
          },
        })
        return
      }
      const outcome = await api.sendDownload(preflight.plan_id, protocol, { whole_source: true, disk_space: true })
      if (outcome.kind === 'rejected') report(outcome.reason)
      else if (outcome.kind === 'acceptance_unknown') {
        const where = clientName(outcome.client)
        report(
          `${outcome.reason ?? `${where} was asked to start this download but did not confirm it.`} Check ${where} before retrying.`,
        )
      } else notify(`Sent ${label} to ${clientName(outcome.client)}${freeSpaceNote(preflight.disk_space)}`, 'success')
    } catch (error) {
      if (controller.signal.aborted) return
      report(errorMessage(error))
    } finally {
      update({ sending: null })
      await reload()
    }
  }

  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    /** Sends one release with one click; `nzb` is an unproven NZB the user chose, always sent over Usenet. */
    send: (season: ResultItem, index: number, protocol: DownloadProtocol, nzb?: string) =>
      run(season, index, nzb ? 'usenet' : protocol, false, nzb),
    /** Sends the whole release of a split season's row: every split season it covers, in one torrent or NZB. */
    sendWhole: (season: ResultItem, index: number, protocol: DownloadProtocol, nzb?: string) =>
      run(season, index, nzb ? 'usenet' : protocol, false, nzb, true),
    /** Repeats the send held for low free space, the chosen NZB included, without asking again. */
    sendAnyway: async (season: ResultItem, index: number) => {
      const held = state.lowSpace
      if (held && sameRelease(held, { key: season.key, release: index }))
        await run(season, index, held.protocol, true, held.nzb, held.whole)
    },
    cancelLowSpace: () => update({ lowSpace: null }),
    dismissError: (key: string, index: number) => setError({ key, release: index }, null),
    /** Stops a running send whose card went away; nothing is reported for it. */
    abort: () => aborter?.abort(),
  }
}

export type ReleaseSends = ReturnType<typeof createReleaseSends>
