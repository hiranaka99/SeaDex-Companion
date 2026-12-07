// The browser's adapter of the send-routes module (`shared/send-routes.ts`): a release's send route as the server
// decides it, with what the browser knows of the release's Usenet copies folded in. Card, release details and bulk
// review read these answers instead of the configuration flags, so they offer exactly the sends the server accepts.

import type { DownloadMode, DownloadProtocol } from '../../shared/download-contracts.js'
import { SECRET_CONFIG_KEYS, type SecretConfigKey } from '../../shared/contracts.js'
import {
  sendReadiness,
  sendRoutes,
  sendRouteWording,
  type SendRelease,
  type SendRoute,
  type SendRouteReason,
  type SendSeason,
  type TorrentSendRoute,
  type UsenetAvailability,
} from '../../shared/send-routes.js'
import {
  HASH_INDEXER_CONFIG_KEYS,
  PROWLARR_CONNECTION_KEYS,
  type UsenetAvailabilityResult,
} from '../../shared/usenet-contracts.js'
import type { Config, Release } from './types.js'

/** What the browser's send routes read of a release: the shared rules' fields, and why it may be excluded. */
type RoutedRelease = SendRelease & Pick<Release, 'excluded_by'>

/** Prowlarr is switched on and has a URL and key; whether its indexers can find anything is asked separately. */
export const prowlarrConfigured = (config: Config | null | undefined): boolean => sendReadiness(config).prowlarr

/** Every setting availability answers depend on, the hash indexers' and Prowlarr's as the server watches them. */
const AVAILABILITY_SETTINGS = [
  ...Object.values(HASH_INDEXER_CONFIG_KEYS).flat(),
  ...PROWLARR_CONNECTION_KEYS,
  'tracker_mode',
  'sabnzbd_url',
  'sabnzbd_key',
] as const

const SECRET_KEYS: ReadonlySet<string> = new Set(SECRET_CONFIG_KEYS)

/** A setting as the browser sees it: a secret only as whether it is configured. */
function publicSetting(config: Config | null | undefined, key: (typeof AVAILABILITY_SETTINGS)[number]): unknown {
  return SECRET_KEYS.has(key) ? config?.[`${key as SecretConfigKey}_configured`] : config?.[key]
}

/**
 * The settings Usenet availability answers depend on: the indexers asked, the private trackers searched for,
 * and SABnzbd. A change makes every cached answer stale. The download mode is not part of it; the send routes
 * apply the mode to whatever availability says.
 */
export const availabilityFingerprint = (config: Config | null | undefined): string =>
  JSON.stringify(AVAILABILITY_SETTINGS.map(key => publicSetting(config, key)))

/**
 * A file-list search through Prowlarr can still find a copy of this release: nothing is proven and nothing is
 * ruled out. A public release qualifies once its hash indexers answered that they have no NZB.
 */
export function awaitsCheck(row: UsenetAvailabilityResult | undefined): boolean {
  if (!row) return false
  if (row.aggregate === 'not_checked' || row.aggregate === 'unverified')
    return row.search === 'prowlarr' || row.fallback === 'prowlarr'
  return row.aggregate === 'no_match' && row.fallback === 'prowlarr'
}

/** What an availability row says of a release's Usenet copies, in the send routes' terms. */
function availabilityOf(row: UsenetAvailabilityResult | undefined): UsenetAvailability {
  if (!row) return 'unchecked'
  if (row.aggregate === 'available') return 'proven'
  return awaitsCheck(row) ? 'pending' : 'ruled_out'
}

/**
 * The Usenet half of a release's send route as the browser reads it. Unlike the shared `UsenetSendRoute`, whose
 * `open` includes a pending check, it says whether a proven copy can be sent now, and carries the refusal as wording.
 */
export interface BrowserUsenetSendRoute {
  /** SABnzbd can be sent a proven copy of this release now. */
  sendable: boolean
  /**
   * SABnzbd is ready and a Prowlarr search or NZB check can still prove a copy. A pending check counts as a
   * Usenet send route everywhere: the release is offered for Usenet and defaults to it when no torrent works.
   */
  pending: boolean
  /**
   * Why Usenet cannot take this send whatever its copies: a split season's own files, which an NZB cannot be narrowed
   * to. Absent when nothing but availability decides.
   */
  refused?: string
}

export interface ReleaseSendRoute {
  /** qBittorrent's half, as the shared module decides it. */
  torrent: TorrentSendRoute
  usenet: BrowserUsenetSendRoute
  /** The protocol a send uses: the download mode's, else the one chosen, else the one that works. */
  protocol: DownloadProtocol
  /** Why neither protocol can send the release; null when one can or a pending check still may. */
  blocked: string | null
}

export interface BrowserSendRoutes {
  readonly mode: DownloadMode
  /** The mode sends to SABnzbd, so Usenet availability is looked up and shown, set up or not. */
  readonly usenetAllowed: boolean
  /** The mode sends to SABnzbd and SABnzbd is set up, so Usenet can receive releases. */
  readonly usenetReady: boolean
  /** Prowlarr is switched on and has a URL and key. */
  readonly prowlarrConfigured: boolean
  /** Changes whenever cached Usenet availability no longer answers for this configuration. */
  readonly availabilityFingerprint: string
  /**
   * Usenet may be asked about this release, as the server decides it: SABnzbd is ready, and a public hash has an
   * enabled hash indexer, or a private-tracker release has Prowlarr allowed to search for it, not known to lack a
   * Usenet indexer.
   */
  usenetSearchable(release: RoutedRelease): boolean
  /**
   * What one release's own files can be sent through, given its Usenet availability and any protocol the user chose.
   * A split season's files of a release with a whole release go by torrent only.
   */
  release(
    season: SendSeason,
    release: RoutedRelease,
    row: UsenetAvailabilityResult | undefined,
    chosen?: DownloadProtocol,
  ): ReleaseSendRoute
  /** What a split season's whole release can be sent through; null where the row offers none. */
  whole(
    season: SendSeason,
    release: RoutedRelease,
    row: UsenetAvailabilityResult | undefined,
    chosen?: DownloadProtocol,
  ): ReleaseSendRoute | null
}

/** A release's send route in the shape the card, release details and bulk review read. */
function releaseSendRoute(release: RoutedRelease, { torrent, usenet, protocol }: SendRoute): ReleaseSendRoute {
  const wording = (code: SendRouteReason) =>
    code === 'episode_order' ? release.excluded_by || sendRouteWording(code) : sendRouteWording(code, release.tracker)
  // The half a download mode forbids is not a reason: the mode was chosen.
  const reasons = [
    torrent.reason !== 'usenet_only_mode' && torrent.reason,
    usenet.reason !== 'torrent_only_mode' && usenet.reason,
  ].filter(code => typeof code === 'string')
  const blocked = torrent.open || usenet.open ? null : [...new Set(reasons.map(wording))].join('; ') || null
  return {
    torrent,
    usenet: {
      sendable: usenet.open && !usenet.pending,
      pending: usenet.pending,
      ...(usenet.refused ? { refused: sendRouteWording(usenet.refused) } : {}),
    },
    protocol,
    blocked,
  }
}

export function browserSendRoutes(config: Config | null | undefined): BrowserSendRoutes {
  const sendRouteRules = sendRoutes(config, config?.prowlarr_coverage)
  const options = (row: UsenetAvailabilityResult | undefined, chosen: DownloadProtocol | undefined) => ({
    availability: availabilityOf(row),
    requested: chosen,
  })
  return {
    mode: sendRouteRules.mode,
    usenetAllowed: sendRouteRules.usenetAllowed,
    usenetReady: sendRouteRules.usenetReady,
    prowlarrConfigured: sendRouteRules.readiness.prowlarr,
    availabilityFingerprint: availabilityFingerprint(config),
    usenetSearchable: release => sendRouteRules.usenetLookupBlocked(release) === null,
    release(season, release, row, chosen) {
      return releaseSendRoute(release, sendRouteRules.send(season, release, options(row, chosen)))
    },
    whole(season, release, row, chosen) {
      const sendRoute = sendRouteRules.sendWhole(season, release, options(row, chosen))
      return sendRoute && releaseSendRoute(release, sendRoute)
    },
  }
}
