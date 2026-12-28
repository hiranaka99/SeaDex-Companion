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
  type UsenetReason,
} from '../../shared/send-routes.js'
import {
  HASH_INDEXER_CONFIG_KEYS,
  PROWLARR_CONNECTION_KEYS,
  searchExpired,
  type UsenetAvailabilityResult,
  type UsenetHashAvailability,
} from '../../shared/usenet-contracts.js'
import type { Config, Release } from './types.js'

type RoutedRelease = SendRelease & Pick<Release, 'excluded_by'>

export const prowlarrConfigured = (config: Config | null | undefined): boolean => sendReadiness(config).prowlarr

const AVAILABILITY_SETTINGS = [
  ...Object.values(HASH_INDEXER_CONFIG_KEYS).flat(),
  ...PROWLARR_CONNECTION_KEYS,
  'tracker_mode',
  'sabnzbd_url',
  'sabnzbd_key',
] as const

const SECRET_KEYS: ReadonlySet<string> = new Set(SECRET_CONFIG_KEYS)

function publicSetting(config: Config | null | undefined, key: (typeof AVAILABILITY_SETTINGS)[number]): unknown {
  return SECRET_KEYS.has(key) ? config?.[`${key as SecretConfigKey}_configured`] : config?.[key]
}

export const availabilityFingerprint = (config: Config | null | undefined): string =>
  JSON.stringify(AVAILABILITY_SETTINGS.map(key => publicSetting(config, key)))

export function awaitsCheck(row: UsenetAvailabilityResult | undefined): boolean {
  if (row?.search !== 'prowlarr' && row?.fallback !== 'prowlarr') return false
  if (row.aggregate === 'not_checked' || row.aggregate === 'unverified') return true
  const unsearched = (copy: UsenetHashAvailability) => row.fallback === 'prowlarr' && copy.state === 'no_match'
  return (
    row.aggregate !== 'available' &&
    row.hashes.every(copy => copy.state === 'available' || unsearched(copy) || searchExpired(copy))
  )
}

function availabilityOf(row: UsenetAvailabilityResult | undefined): UsenetAvailability {
  if (!row) return 'unchecked'
  if (row.aggregate === 'available') return 'proven'
  return awaitsCheck(row) ? 'pending' : 'ruled_out'
}

export interface BrowserUsenetSendRoute {
  sendable: boolean
  pending: boolean
  reason: UsenetReason | null
  refused?: string
}

export interface ReleaseSendRoute {
  torrent: TorrentSendRoute
  usenet: BrowserUsenetSendRoute
  protocol: DownloadProtocol
  blocked: string | null
}

interface MethodOption {
  checked: boolean
  disabled: boolean
  title: string
}

export interface MethodView {
  torrent: MethodOption
  usenet: MethodOption | null
}

export interface BrowserSendRoutes {
  readonly mode: DownloadMode
  readonly usenetAllowed: boolean
  readonly usenetReady: boolean
  readonly prowlarrConfigured: boolean
  readonly availabilityFingerprint: string
  usenetSearchable(release: RoutedRelease): boolean
  release(
    season: SendSeason,
    release: RoutedRelease,
    row: UsenetAvailabilityResult | undefined,
    chosen?: DownloadProtocol,
  ): ReleaseSendRoute
  whole(
    season: SendSeason,
    release: RoutedRelease,
    row: UsenetAvailabilityResult | undefined,
    chosen?: DownloadProtocol,
  ): ReleaseSendRoute | null
}

export const torrentPrivate = ({ reason }: TorrentSendRoute): boolean =>
  reason === 'private_tracker' || reason === 'tracker_uncovered'

function releaseSendRoute(release: RoutedRelease, { torrent, usenet, protocol }: SendRoute): ReleaseSendRoute {
  const wording = (code: SendRouteReason) =>
    code === 'episode_order' ? release.excluded_by || sendRouteWording(code) : sendRouteWording(code, release.tracker)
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
      reason: usenet.reason,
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
