// A release's send route, decided once for the browser and the server: which download client can take a send of it,
// by which protocol, or why neither can. It follows from the download mode, the clients and indexers set up, what
// Prowlarr covers, the release, and the season it is sent for. The browser adds what it knows of Usenet availability;
// the server learns availability later, per download unit, and reads only what the settings and season allow.

import type { AnyRelease, Config, ProwlarrCoverage, ResultItem } from './contracts.js'
import { modeAllowsProtocol, type DownloadMode, type DownloadProtocol } from './download-contracts.js'
import { releaseForbidden, requiresWholeRelease } from './download-plan.js'
import { EPISODE_MISFIT_TITLE } from './episode-order.js'
import { DEFAULT_TRACKER_MODE } from './settings.js'
import { seasonAlone, wholeReleaseOf } from './split-season.js'
import type { UsenetProvider } from './usenet-contracts.js'

/** The server's configuration, or the browser's, whose secrets are blanked and reported as `*_configured`. */
export type SendRouteSettings = Partial<
  Pick<
    Config,
    | 'download_mode'
    | 'tracker_mode'
    | 'sabnzbd_url'
    | 'sabnzbd_key'
    | 'animetosho_enabled'
    | 'animetosho_url'
    | 'amenzb_enabled'
    | 'amenzb_url'
    | 'amenzb_key'
    | 'prowlarr_enabled'
    | 'prowlarr_url'
    | 'prowlarr_key'
  >
> & {
  sabnzbd_key_configured?: boolean
  amenzb_key_configured?: boolean
  prowlarr_key_configured?: boolean
}

/** What is set up, read the same way from either settings shape. */
export interface SendReadiness {
  /** SABnzbd has an address and an API key. */
  sabnzbd: boolean
  /** Each hash indexer is switched on and complete enough to be asked. */
  hashIndexers: Record<UsenetProvider, boolean>
  /** Prowlarr is switched on and has an address and an API key; what its indexers find is asked separately. */
  prowlarr: boolean
  /** Prowlarr is set up and Release preferences include private trackers (any tracker mode but public-only). */
  privateSearch: boolean
}

const keySaved = (key: string | undefined, configured: boolean | undefined): boolean => Boolean(key || configured)

export function sendReadiness(settings: SendRouteSettings | null | undefined): SendReadiness {
  const s = settings || {}
  const prowlarr = Boolean(s.prowlarr_enabled && s.prowlarr_url && keySaved(s.prowlarr_key, s.prowlarr_key_configured))
  return {
    sabnzbd: Boolean(s.sabnzbd_url?.trim() && keySaved(s.sabnzbd_key, s.sabnzbd_key_configured)),
    hashIndexers: {
      animetosho: Boolean(s.animetosho_enabled && s.animetosho_url),
      amenzb: Boolean(s.amenzb_enabled && s.amenzb_url && keySaved(s.amenzb_key, s.amenzb_key_configured)),
    },
    prowlarr,
    privateSearch: prowlarr && (s.tracker_mode || DEFAULT_TRACKER_MODE) !== 'public',
  }
}

/** A tracker name as trackers are matched: trimmed and lower-cased. A missing name is empty. */
export const trackerKey = (tracker: string | null | undefined): string =>
  String(tracker || '')
    .trim()
    .toLowerCase()

/**
 * Whether a release's tracker is among the trackers Prowlarr covers, by the one tracker-name rule. A release
 * without a tracker name is on no tracker Prowlarr covers.
 */
export function trackerCoverage(covered: readonly string[]): (tracker: string | null | undefined) => boolean {
  const keys = new Set(covered.map(trackerKey))
  return tracker => {
    const key = trackerKey(tracker)
    return key !== '' && keys.has(key)
  }
}

/** Why a protocol cannot take a send. Each has one wording in `SEND_ROUTE_WORDING`. */
export const SEND_ROUTE_REASONS = [
  // Either protocol.
  'episode_order',
  // Torrent.
  'usenet_only_mode',
  'private_tracker',
  'tracker_uncovered',
  'chosen_nzb',
  // Usenet.
  'torrent_only_mode',
  'sabnzbd_missing',
  'hash_indexer_missing',
  'private_trackers_off',
  'prowlarr_usenet_missing',
  'no_usenet_source',
  'usenet_unchecked',
  'no_usenet_copy',
  'split_season',
  'episode_selection',
  'inseparable',
] as const
export type SendRouteReason = (typeof SEND_ROUTE_REASONS)[number]

export type TorrentReason = Extract<
  SendRouteReason,
  'episode_order' | 'inseparable' | 'usenet_only_mode' | 'private_tracker' | 'tracker_uncovered' | 'chosen_nzb'
>
export type UsenetReason = Exclude<
  SendRouteReason,
  'usenet_only_mode' | 'private_tracker' | 'tracker_uncovered' | 'chosen_nzb'
>

/**
 * The one wording of each reason, for the browser's sentences and the server's block copy. `{tracker}` stands for
 * the release's tracker name.
 */
export const SEND_ROUTE_WORDING: Record<SendRouteReason, string> = {
  episode_selection: 'Only a torrent can fetch the selected episodes. An NZB downloads the whole release',
  inseparable: 'The files cannot be separated safely. Use Download whole release to include all episodes',
  episode_order: EPISODE_MISFIT_TITLE,
  usenet_only_mode: 'The download mode sends over Usenet only',
  private_tracker: 'No public magnet: {tracker} is a private tracker',
  tracker_uncovered: 'No public magnet, and Prowlarr has no indexer for {tracker}',
  chosen_nzb: 'A chosen NZB can only be sent over Usenet',
  torrent_only_mode: 'The download mode sends torrents only',
  sabnzbd_missing: 'Usenet needs SABnzbd',
  hash_indexer_missing: 'Usenet needs a hash indexer for public releases',
  private_trackers_off: 'Release preferences leave out private trackers, so Prowlarr is not searched for this release',
  prowlarr_usenet_missing: 'Usenet needs Prowlarr with a Usenet indexer for private-tracker releases',
  no_usenet_source: 'SeaDex lists no source to look up on Usenet',
  usenet_unchecked: 'Usenet not checked yet',
  no_usenet_copy: 'No Usenet copy found',
  split_season:
    "Usenet cannot fetch one season alone: an NZB carries the whole release, and only a torrent sends this season's own files. Download the whole release on Usenet instead",
}

/** A reason as a sentence, with the release's tracker named. */
export function sendRouteWording(reason: SendRouteReason, tracker?: string | null): string {
  return SEND_ROUTE_WORDING[reason].replace('{tracker}', String(tracker || '').trim() || 'its tracker')
}

/** A reason as a sentence of the server's block copy: its wording, with a full stop. */
export const sendRouteSentence = (reason: SendRouteReason, tracker?: string | null): string =>
  `${sendRouteWording(reason, tracker)}.`

/**
 * What the browser knows of a release's Usenet copies: one proven, one a Prowlarr search or NZB check may still
 * prove, every source ruled out, or nothing checked yet. The server never passes it.
 */
export type UsenetAvailability = 'proven' | 'pending' | 'ruled_out' | 'unchecked'

export interface TorrentSendRoute {
  /** qBittorrent can take the send: the mode allows torrents and there is a magnet or a Prowlarr find. */
  open: boolean
  /** The torrent is a private-tracker one found through Prowlarr, which the server checks before sending. */
  viaProwlarr: boolean
  /** Why it cannot; null when it can. */
  reason: TorrentReason | null
}

export interface UsenetSendRoute {
  /**
   * SABnzbd can take the send: the mode, SABnzbd, the release's sources and the season allow it, and with
   * availability given, a copy is proven or still may be.
   */
  open: boolean
  /** Open only on a Prowlarr search or NZB check still to come. */
  pending: boolean
  /** Why it cannot; null when it can. A season's refusal is the reason only when nothing else stands in the way. */
  reason: UsenetReason | null
  /**
   * Set when Usenet cannot take a split season or selected episodes, which an NZB cannot be
   * narrowed to. Null when the mode sends no Usenet, for a release excluded for its numbering, and otherwise.
   */
  refused: 'split_season' | 'episode_selection' | null
}

export interface SendRoute {
  torrent: TorrentSendRoute
  usenet: UsenetSendRoute
  /**
   * The protocol a send uses: the download mode's when it allows only one, else the one requested, else torrent
   * unless only Usenet can take the send.
   */
  protocol: DownloadProtocol
}

export interface SendOptions {
  /** What is known of the release's Usenet copies; the browser passes it, the server does not. */
  availability?: UsenetAvailability
  /** The protocol the user chose; only choose mode honours it. */
  requested?: DownloadProtocol
}

/** What a send route needs to know of a release, as either results list it. */
export type SendRelease = Pick<
  AnyRelease,
  | 'tracker'
  | 'torrent_available'
  | 'private_sources'
  | 'info_hashes'
  | 'excluded_kind'
  | 'whole_release'
  | 'episode_selection'
>
/** What a send route needs to know of the season a release is sent for. */
export type SendSeason = Pick<ResultItem, 'split_seasons'>

/** The two ways Usenet is asked about a release's sources: by torrent hash, or by file list through Prowlarr. */
export type UsenetLookup = 'hash' | 'file_list'

export interface SendRoutes {
  readonly mode: DownloadMode
  readonly readiness: SendReadiness
  /** The mode sends to SABnzbd, so Usenet availability is looked up and shown, set up or not. */
  readonly usenetAllowed: boolean
  /** The mode sends to SABnzbd and SABnzbd is set up: the gate every Usenet send and background lookup shares. */
  readonly usenetReady: boolean
  /**
   * Why each way of asking Usenet about a release's sources may not be used, past the mode and SABnzbd; null when it
   * may. By hash needs an enabled hash indexer (the Prowlarr fallback runs only after one answered "no NZB"). By file
   * list needs Prowlarr allowed to search private trackers, with a Usenet indexer unless what its indexers cover is
   * not known yet.
   */
  readonly lookupBlocked: Readonly<Record<UsenetLookup, UsenetReason | null>>
  /**
   * The protocol a send that names `requested` goes by, as the server's download review decides it: a single-protocol
   * mode forces its own and refuses another, and choose mode needs one named.
   */
  protocolFor(requested: DownloadProtocol | undefined): DownloadProtocol | 'mode_conflict' | 'protocol_required'
  /**
   * Why Usenet may not be asked about this release; null when it may. Never for a release excluded for its episode
   * numbering, then the gate of `usenetReady`, then `lookupBlocked` for the way its sources are looked up: a public
   * hash by hash, a private-tracker source by file list.
   */
  usenetLookupBlocked(release: SendRelease): UsenetReason | null
  /** The send route of the selected files. A split season or partial episode selection requires a torrent. */
  send(season: SendSeason, release: SendRelease, options?: SendOptions): SendRoute
  /** The send route of an explicit whole release; null where the season offers none. */
  sendWhole(season: SendSeason, release: SendRelease, options?: SendOptions): SendRoute | null
}

/** Why a send that names a chosen NZB cannot go by `protocol`: an NZB goes only over Usenet. Null when it can. */
export const chosenNzbBlocked = (protocol: DownloadProtocol): 'chosen_nzb' | null =>
  protocol === 'usenet' ? null : 'chosen_nzb'

/**
 * The send routes the settings allow. `coverage` is what Prowlarr's indexers cover, once known: the trackers it has
 * a private torrent indexer for, and whether it has a Usenet indexer.
 */
export function sendRoutes(
  settings: SendRouteSettings | null | undefined,
  coverage?: ProwlarrCoverage | null,
): SendRoutes {
  const mode: DownloadMode = settings?.download_mode || 'torrent_only'
  const readiness = sendReadiness(settings)
  const torrentAllowed = modeAllowsProtocol(mode, 'torrent')
  const usenetAllowed = modeAllowsProtocol(mode, 'usenet')
  // The one protocol a single-protocol mode sends by; null in choose mode.
  const modeProtocol: DownloadProtocol | null = mode === 'choose' ? null : torrentAllowed ? 'torrent' : 'usenet'
  // Why Usenet can take no send and answer no lookup: the mode, or SABnzbd.
  const usenetGate: UsenetReason | null = !usenetAllowed
    ? 'torrent_only_mode'
    : !readiness.sabnzbd
      ? 'sabnzbd_missing'
      : null
  const lookupBlocked: Record<UsenetLookup, UsenetReason | null> = {
    hash: Object.values(readiness.hashIndexers).some(Boolean) ? null : 'hash_indexer_missing',
    file_list: !readiness.privateSearch
      ? readiness.prowlarr
        ? 'private_trackers_off'
        : 'prowlarr_usenet_missing'
      : coverage?.usenet === false
        ? 'prowlarr_usenet_missing'
        : null,
  }
  const covered = trackerCoverage(coverage?.trackers || [])

  const torrent = (release: SendRelease): TorrentSendRoute => {
    const viaProwlarr =
      !release.torrent_available &&
      Boolean(release.private_sources?.length) &&
      readiness.privateSearch &&
      covered(release.tracker)
    const found = release.torrent_available || viaProwlarr
    const reason: TorrentReason | null = !torrentAllowed
      ? 'usenet_only_mode'
      : found
        ? null
        : readiness.privateSearch && coverage
          ? 'tracker_uncovered'
          : 'private_tracker'
    return { open: reason === null, viaProwlarr, reason }
  }

  // Why Usenet may not be asked about the release's sources, past the gate.
  const sourcesBlocked = (release: SendRelease): UsenetReason | null =>
    release.info_hashes?.length
      ? lookupBlocked.hash
      : release.private_sources?.length
        ? lookupBlocked.file_list
        : 'no_usenet_source'

  const usenet = (release: SendRelease, refused: UsenetSendRoute['refused'], availability?: UsenetAvailability) => {
    const closed = (reason: UsenetReason): UsenetSendRoute => ({ open: false, pending: false, reason, refused })
    if (usenetGate === 'torrent_only_mode') return { ...closed(usenetGate), refused: null }
    if (usenetGate) return closed(usenetGate)
    if (refused === 'episode_selection') return closed(refused)
    // A proven or pending copy was looked up under these settings, whatever is known of Prowlarr's indexers now.
    const copies = availability === 'proven' || availability === 'pending'
    if (!copies) {
      const blocked = sourcesBlocked(release)
      if (blocked) return closed(blocked)
      if (availability === 'ruled_out') return closed('no_usenet_copy')
      if (availability === 'unchecked') return closed('usenet_unchecked')
    }
    if (refused) return closed(refused)
    return { open: true, pending: availability === 'pending', reason: null, refused }
  }

  const sendRoute = (
    release: SendRelease,
    refused: UsenetSendRoute['refused'],
    { availability, requested }: SendOptions = {},
  ): SendRoute => {
    // A release excluded for its episode numbering has no send route at all: Sonarr would misplace its files.
    const answer = releaseForbidden(release)
      ? {
          torrent: { open: false, viaProwlarr: false, reason: 'episode_order' as const },
          usenet: { open: false, pending: false, reason: 'episode_order' as const, refused: null },
        }
      : { torrent: torrent(release), usenet: usenet(release, refused, availability) }
    const protocol = modeProtocol ?? requested ?? (!answer.torrent.open && answer.usenet.open ? 'usenet' : 'torrent')
    return { ...answer, protocol }
  }

  return {
    mode,
    readiness,
    usenetAllowed,
    usenetReady: usenetGate === null,
    lookupBlocked,
    protocolFor(requested) {
      if (!modeProtocol) return requested ?? 'protocol_required'
      return requested && !modeAllowsProtocol(mode, requested) ? 'mode_conflict' : modeProtocol
    },
    usenetLookupBlocked: release =>
      releaseForbidden(release) ? 'episode_order' : (usenetGate ?? sourcesBlocked(release)),
    send(season, release, options) {
      const refusal = release.episode_selection?.scope
        ? 'episode_selection'
        : seasonAlone(season, release, 'usenet')
          ? null
          : 'split_season'
      const route = sendRoute(release, refusal, options)
      if (!releaseForbidden(release) && requiresWholeRelease(release))
        route.torrent = { open: false, viaProwlarr: false, reason: 'inseparable' }
      return route
    },
    sendWhole(season, release, options) {
      return wholeReleaseOf(season, release) ? sendRoute(release, null, options) : null
    },
  }
}
