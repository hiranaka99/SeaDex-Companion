// Which client can receive a release, which protocol a send defaults to, and why neither works, decided once
// from the configuration, what Prowlarr's indexers cover and whether the release is a split season's. Card, release
// details and bulk review read these answers instead of the configuration flags, so they cannot disagree.

import type { DownloadMode, DownloadProtocol } from '../../shared/download-contracts.js'
import { SECRET_CONFIG_KEYS, type SecretConfigKey } from '../../shared/contracts.js'
import { DEFAULT_TRACKER_MODE } from '../../shared/settings.js'
import {
  HASH_INDEXER_CONFIG_KEYS,
  PROWLARR_CONNECTION_KEYS,
  type UsenetAvailabilityResult,
} from '../../shared/usenet-contracts.js'
import { releaseForbidden } from '../../shared/download-plan.js'
import { EPISODE_MISFIT_TITLE } from '../../shared/episode-order.js'
import { seasonAlone, wholeReleaseOf } from '../../shared/split-season.js'
import type { Config, Release, ResultItem } from './types.js'

type TorrentFacts = Pick<Release, 'torrent_available' | 'private_sources' | 'tracker'>

/** Prowlarr is switched on and has a URL and key; whether its indexers can find anything is asked separately. */
export const prowlarrConfigured = (config: Config | null | undefined): boolean =>
  Boolean(config?.prowlarr_enabled && config.prowlarr_url && config.prowlarr_key_configured)

/**
 * Prowlarr is set up and Release preferences include private trackers, so private-tracker releases can be found.
 * Only public-tracker mode leaves them out; the other two modes both search for them.
 */
export const prowlarrReady = (config: Config | null | undefined): boolean =>
  prowlarrConfigured(config) && (config?.tracker_mode || DEFAULT_TRACKER_MODE) !== 'public'

/**
 * A private-tracker release Prowlarr can look for: SeaDex lists its files but no public torrent, and Prowlarr
 * has an indexer for its tracker.
 */
export const findsPrivateTorrent = (release: TorrentFacts, config: Config | null | undefined): boolean =>
  !release.torrent_available &&
  Boolean(release.private_sources?.length) &&
  prowlarrReady(config) &&
  Boolean(
    config?.prowlarr_coverage?.trackers.some(
      tracker => tracker.trim().toLowerCase() === release.tracker.trim().toLowerCase(),
    ),
  )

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
 * and SABnzbd. A change makes every cached answer stale. The download mode is not part of it; the routes apply
 * the mode to whatever availability says.
 */
export const availabilityFingerprint = (config: Config | null | undefined): string =>
  JSON.stringify(AVAILABILITY_SETTINGS.map(key => publicSetting(config, key)))

export interface TorrentRoute {
  /** qBittorrent can be sent this release: the mode allows torrents and there is a magnet or a Prowlarr find. */
  sendable: boolean
  /** The torrent is a private-tracker one the server finds through Prowlarr and checks before sending. */
  viaProwlarr: boolean
}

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

export interface UsenetRoute {
  /** SABnzbd can be sent a proven copy of this release now. */
  sendable: boolean
  /**
   * SABnzbd is ready and a Prowlarr search or NZB check can still prove a copy. A pending check counts as a
   * Usenet route everywhere: the release is offered for Usenet and defaults to it when no torrent works.
   */
  pending: boolean
  /**
   * Why Usenet cannot take this send whatever its copies: a split season's own files, which an NZB cannot be narrowed
   * to. Absent when nothing but availability decides.
   */
  refused?: string
}

export interface ReleaseRoute {
  torrent: TorrentRoute
  usenet: UsenetRoute
  /** The protocol a send uses: the download mode's, else the one chosen, else the one that works. */
  protocol: DownloadProtocol
  /** Why neither route can send the release; null when one can or a pending check still may. */
  blocked: string | null
}

export interface DownloadRoutes {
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
   * Usenet can be asked about this release: SABnzbd is ready, and the release has a public hash or Prowlarr has
   * Usenet indexers to search for a private-tracker release.
   */
  usenetSearchable(release: Release): boolean
  /**
   * What one release's own files can be sent through, given its Usenet availability and any protocol the user chose.
   * A split season's files of a release with a whole release go by torrent only.
   */
  release(
    result: SplitFacts,
    release: Release,
    row: UsenetAvailabilityResult | undefined,
    chosen?: DownloadProtocol,
  ): ReleaseRoute
  /** What a split season's whole release can be sent through; null where the row offers none. */
  whole(
    result: SplitFacts,
    release: Release,
    row: UsenetAvailabilityResult | undefined,
    chosen?: DownloadProtocol,
  ): ReleaseRoute | null
}

/** What routing needs to know of the result a release belongs to. */
type SplitFacts = Pick<ResultItem, 'split_seasons'>

/** Why a split season's own files cannot go over Usenet. */
const SEASON_ALONE_REFUSED = 'Usenet cannot fetch one season alone; download the whole release on Usenet instead'

export function downloadRoutes(config: Config | null | undefined): DownloadRoutes {
  const mode: DownloadMode = config?.download_mode || 'torrent_only'
  const torrentAllowed = mode !== 'usenet_only'
  const torrent = (release: TorrentFacts): TorrentRoute => {
    const viaProwlarr = findsPrivateTorrent(release, config)
    return { sendable: torrentAllowed && (release.torrent_available || viaProwlarr), viaProwlarr }
  }
  const usenetAllowed = Boolean(config) && mode !== 'torrent_only'
  const usenetReady = usenetAllowed && Boolean(config?.sabnzbd_url && config.sabnzbd_key_configured)
  const usenet = (row: UsenetAvailabilityResult | undefined): UsenetRoute => ({
    sendable: usenetReady && row?.aggregate === 'available',
    pending: usenetReady && awaitsCheck(row),
  })
  const privateUsenet = prowlarrReady(config) && config?.prowlarr_coverage?.usenet === true
  const blockedReason = (release: Release, row: UsenetAvailabilityResult | undefined): string => {
    const tracker = release.tracker.trim() || 'its tracker'
    const reasons = [
      torrentAllowed &&
        (prowlarrReady(config) && config?.prowlarr_coverage
          ? `No public magnet, and Prowlarr has no indexer for ${tracker}`
          : `No public magnet: ${tracker} is a private tracker`),
      usenetAllowed &&
        (!usenetReady ? 'Usenet needs SABnzbd' : row ? 'No Usenet copy found' : 'Usenet not checked yet'),
    ]
    return reasons.filter(Boolean).join('; ')
  }
  /** `refused` keeps Usenet from this send whatever its availability says. */
  const route = (
    release: Release,
    row: UsenetAvailabilityResult | undefined,
    chosen: DownloadProtocol | undefined,
    refused: string | null,
  ): ReleaseRoute => {
    // A release excluded for its episode numbering has no route at all: Sonarr would misplace its files.
    if (releaseForbidden(release)) {
      const route = {
        torrent: { sendable: false, viaProwlarr: false },
        usenet: { sendable: false, pending: false },
        blocked: release.excluded_by || EPISODE_MISFIT_TITLE,
      }
      const protocol: DownloadProtocol =
        mode === 'usenet_only' || (mode === 'choose' && chosen === 'usenet') ? 'usenet' : 'torrent'
      return { ...route, protocol }
    }
    const copies = usenet(row)
    const copyWorks = copies.sendable || copies.pending
    const routes = {
      torrent: torrent(release),
      usenet: refused && usenetAllowed ? { sendable: false, pending: false, refused } : copies,
    }
    const usenetWorks = routes.usenet.sendable || routes.usenet.pending
    // When only the refusal stands in the way, it is the reason; otherwise the copies' own.
    const blocked =
      routes.torrent.sendable || usenetWorks ? null : refused && copyWorks ? refused : blockedReason(release, row)
    const answer = { ...routes, blocked }
    if (mode === 'torrent_only') return { ...answer, protocol: 'torrent' }
    if (mode === 'usenet_only') return { ...answer, protocol: 'usenet' }
    if (chosen) return { ...answer, protocol: chosen }
    return { ...answer, protocol: !routes.torrent.sendable && usenetWorks ? 'usenet' : 'torrent' }
  }
  return {
    mode,
    usenetAllowed,
    usenetReady,
    prowlarrConfigured: prowlarrConfigured(config),
    availabilityFingerprint: availabilityFingerprint(config),
    usenetSearchable: release =>
      usenetReady &&
      !releaseForbidden(release) &&
      ((release.info_hashes?.length || 0) > 0 || (privateUsenet && Boolean(release.private_sources?.length))),
    release(result, release, row, chosen) {
      return route(release, row, chosen, seasonAlone(result, release, 'usenet') ? null : SEASON_ALONE_REFUSED)
    },
    whole(result, release, row, chosen) {
      return wholeReleaseOf(result, release) ? route(release, row, chosen, null) : null
    },
  }
}
