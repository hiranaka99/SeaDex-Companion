import type {
  DownloadClient,
  DownloadPhase,
  DownloadProgress,
  DownloadProtocol,
} from '../../shared/download-contracts.js'
import { seasonTag } from '../../shared/ids.js'

export type DownloadEntry = Omit<DownloadProgress, 'season'> & {
  season: string
  releaseGroup: string
  unbound: boolean
}

/** The server gives a movie season 0. */
export const downloadSeason = (
  { season, part }: Pick<DownloadProgress, 'season' | 'part'>,
  tag: (season: number) => string = seasonTag,
): string => [season === 0 ? 'Movie' : season && tag(season), part].filter(Boolean).join(' · ') || 'Release'

export function toDownloadEntry(p: DownloadProgress): DownloadEntry {
  const season = downloadSeason(p, season => `S${season}`)
  return { ...p, season, releaseGroup: p.release_group || p.title, unbound: p.state === 'unbound' }
}

export const importUnsettled = (entry: Pick<DownloadEntry, 'import'>) =>
  entry.import?.state === 'pending' ||
  entry.import?.state === 'blocked' ||
  entry.import?.state === 'not_imported' ||
  entry.import?.state === 'mismatch'

const sourceOf = (entry: DownloadEntry) => entry.source_alias ?? entry.source_hash

/** A failed download whose source another download of the release fetches. */
export const replacedFailure = (entry: DownloadEntry, entries: readonly DownloadEntry[]): boolean =>
  entry.phase === 'error' && entries.some(other => other.phase !== 'error' && sourceOf(other) === sourceOf(entry))

/**
 * The downloads that stand in the way of sending their release again: none once one failed that can be sent again. A
 * failed torrent can only be sent again over Usenet, since qBittorrent holds a torrent once.
 */
export function heldDownloads(entries: readonly DownloadEntry[], usenetUsable: boolean): DownloadEntry[] {
  const held = entries.filter(entry => !replacedFailure(entry, entries))
  const failed = held.filter(entry => entry.phase === 'error')
  return failed.length && (usenetUsable || failed.every(entry => entry.protocol === 'usenet')) ? [] : held
}

export const clientName = (client: DownloadClient) => (client === 'sabnzbd' ? 'SABnzbd' : 'qBittorrent')

export const protocolClient = (protocol: DownloadProtocol): DownloadClient =>
  protocol === 'usenet' ? 'sabnzbd' : 'qbittorrent'

export const protocolClientName = (protocol: DownloadProtocol) => clientName(protocolClient(protocol))

export const protocolClientNames = (protocols: readonly DownloadProtocol[]): string =>
  [...new Set(protocols.map(protocolClientName))].join(' and ') || 'the download client'

const PHASE_LABEL: Record<DownloadPhase, string> = {
  queued: 'Queued',
  downloading: 'Downloading',
  paused: 'Paused',
  verifying: 'Verifying',
  repairing: 'Repairing',
  unpacking: 'Unpacking',
  post_processing: 'Post-processing',
  seeding: 'Seeding',
  complete: 'Complete',
  missing: 'Not in client',
  unavailable: 'Unavailable',
  acceptance_unknown: 'Awaiting confirmation',
  error: 'Error',
}

export const phaseLabel = (phase: DownloadPhase) => PHASE_LABEL[phase] || 'Downloading'
