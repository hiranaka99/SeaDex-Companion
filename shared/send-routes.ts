// A release's send route, decided once for the browser and the server. The server learns Usenet availability later, per
// download unit, and reads only what the settings and season allow.

import type { AnyRelease, Config, ProwlarrCoverage, ResultItem } from './contracts.js'
import { modeAllowsProtocol, type DownloadMode, type DownloadProtocol } from './download-contracts.js'
import { releaseForbidden, requiresWholeRelease } from './download-plan.js'
import { EPISODE_MISFIT_TITLE } from './episode-order.js'
import { DEFAULT_TRACKER_MODE } from './settings.js'
import { seasonAlone, wholeReleaseOf } from './split-season.js'
import type { UsenetProvider } from './usenet-contracts.js'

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

export interface SendReadiness {
  sabnzbd: boolean
  hashIndexers: Record<UsenetProvider, boolean>
  prowlarr: boolean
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

export const trackerKey = (tracker: string | null | undefined): string =>
  String(tracker || '')
    .trim()
    .toLowerCase()

export function trackerCoverage(covered: readonly string[]): (tracker: string | null | undefined) => boolean {
  const keys = new Set(covered.map(trackerKey))
  return tracker => {
    const key = trackerKey(tracker)
    return key !== '' && keys.has(key)
  }
}

export const SEND_ROUTE_REASONS = [
  'episode_order',
  'usenet_only_mode',
  'private_tracker',
  'tracker_uncovered',
  'chosen_nzb',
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
  'inseparable_no_whole_release',
] as const
export type SendRouteReason = (typeof SEND_ROUTE_REASONS)[number]

export type TorrentReason = Extract<
  SendRouteReason,
  | 'episode_order'
  | 'inseparable'
  | 'inseparable_no_whole_release'
  | 'usenet_only_mode'
  | 'private_tracker'
  | 'tracker_uncovered'
  | 'chosen_nzb'
>
export type UsenetReason = Exclude<
  SendRouteReason,
  'usenet_only_mode' | 'private_tracker' | 'tracker_uncovered' | 'chosen_nzb'
>

export type InseparableReason = Extract<SendRouteReason, 'inseparable' | 'inseparable_no_whole_release'>

export const SEND_ROUTE_WORDING: Record<SendRouteReason, string> = {
  episode_selection: 'Only a torrent can fetch the selected episodes. An NZB downloads the whole release',
  inseparable: 'The files cannot be separated safely. Use Download whole release to include all episodes',
  inseparable_no_whole_release:
    'The files cannot be separated safely, so this release cannot be downloaded for these episodes',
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

export function sendRouteWording(reason: SendRouteReason, tracker?: string | null): string {
  return SEND_ROUTE_WORDING[reason].replace('{tracker}', String(tracker || '').trim() || 'its tracker')
}

export const sendRouteSentence = (reason: SendRouteReason, tracker?: string | null): string =>
  `${sendRouteWording(reason, tracker)}.`

export type UsenetAvailability = 'proven' | 'pending' | 'ruled_out' | 'unchecked'

export interface TorrentSendRoute {
  open: boolean
  viaProwlarr: boolean
  reason: TorrentReason | null
}

export interface UsenetSendRoute {
  open: boolean
  pending: boolean
  reason: UsenetReason | null
  refused: 'split_season' | 'episode_selection' | InseparableReason | null
}

export interface SendRoute {
  torrent: TorrentSendRoute
  usenet: UsenetSendRoute
  protocol: DownloadProtocol
}

export interface SendOptions {
  availability?: UsenetAvailability
  requested?: DownloadProtocol
}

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
export type SendSeason = Pick<ResultItem, 'split_seasons'>

export type UsenetLookup = 'hash' | 'file_list'

export interface SendRoutes {
  readonly mode: DownloadMode
  readonly readiness: SendReadiness
  readonly usenetAllowed: boolean
  readonly usenetReady: boolean
  readonly lookupBlocked: Readonly<Record<UsenetLookup, UsenetReason | null>>
  protocolFor(requested: DownloadProtocol | undefined): DownloadProtocol | 'mode_conflict' | 'protocol_required'
  usenetLookupBlocked(release: SendRelease): UsenetReason | null
  send(season: SendSeason, release: SendRelease, options?: SendOptions): SendRoute
  sendWhole(season: SendSeason, release: SendRelease, options?: SendOptions): SendRoute | null
}

export const chosenNzbBlocked = (protocol: DownloadProtocol): 'chosen_nzb' | null =>
  protocol === 'usenet' ? null : 'chosen_nzb'

export function inseparableReason(season: SendSeason, release: SendRelease): InseparableReason | null {
  if (!requiresWholeRelease(release)) return null
  return wholeReleaseOf(season, release) ? 'inseparable' : 'inseparable_no_whole_release'
}

export function sendRoutes(
  settings: SendRouteSettings | null | undefined,
  coverage?: ProwlarrCoverage | null,
): SendRoutes {
  const mode: DownloadMode = settings?.download_mode || 'torrent_only'
  const readiness = sendReadiness(settings)
  const torrentAllowed = modeAllowsProtocol(mode, 'torrent')
  const usenetAllowed = modeAllowsProtocol(mode, 'usenet')
  const modeProtocol: DownloadProtocol | null = mode === 'choose' ? null : torrentAllowed ? 'torrent' : 'usenet'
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
    if (refused && refused !== 'split_season') return closed(refused)
    const copies = availability === 'proven' || availability === 'pending'
    if (!copies) {
      const blocked = sourcesBlocked(release)
      if (blocked) return closed(blocked)
      if (availability === 'ruled_out') return closed('no_usenet_copy')
      if (availability === 'unchecked') return closed(refused ?? 'usenet_unchecked')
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
      const inseparable = inseparableReason(season, release)
      const refusal =
        inseparable ??
        (release.episode_selection?.scope
          ? 'episode_selection'
          : seasonAlone(season, release, 'usenet')
            ? null
            : 'split_season')
      const route = sendRoute(release, refusal, options)
      if (route.torrent.open && inseparable) route.torrent = { open: false, viaProwlarr: false, reason: inseparable }
      return route
    },
    sendWhole(season, release, options) {
      return wholeReleaseOf(season, release) ? sendRoute(release, null, options) : null
    },
  }
}
