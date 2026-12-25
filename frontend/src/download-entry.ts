import type {
  DownloadCapabilities,
  DownloadClient,
  DownloadImport,
  DownloadPhase,
  DownloadProgress,
  DownloadProtocol,
} from '../../shared/download-contracts.js'

export interface DownloadEntry {
  record_id: string
  protocol: DownloadProtocol
  client: DownloadProgress['client']
  phase: DownloadPhase
  capabilities: DownloadCapabilities
  progress: number
  downloaded: number
  total_size: number
  speed: number
  title: string
  season: string
  releaseGroup: string
  category: string
  size: number
  error?: string
  unbound?: boolean
  source_hash?: string
  source_alias?: string
  scope?: string[]
  import?: DownloadImport
}

export function toDownloadEntry(p: DownloadProgress): DownloadEntry {
  const season = p.season === null ? p.part || 'Release' : p.part ? `S${p.season} · ${p.part}` : `S${p.season}`
  return {
    record_id: p.record_id,
    protocol: p.protocol,
    client: p.client,
    phase: p.phase,
    capabilities: p.capabilities,
    progress: p.progress,
    downloaded: p.downloaded,
    total_size: p.total_size,
    speed: p.speed,
    title: p.title,
    season,
    releaseGroup: p.release_group || p.title,
    category: p.category,
    size: p.size,
    error: p.error,
    unbound: p.state === 'unbound',
    source_hash: p.source_hash,
    ...(p.source_alias ? { source_alias: p.source_alias } : {}),
    ...(p.scope ? { scope: p.scope } : {}),
    ...(p.import ? { import: p.import } : {}),
  }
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
