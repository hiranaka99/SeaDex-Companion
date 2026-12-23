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
    ...(p.scope ? { scope: p.scope } : {}),
    ...(p.import ? { import: p.import } : {}),
  }
}

export const importUnsettled = (entry: Pick<DownloadEntry, 'import'>) =>
  entry.import?.state === 'pending' ||
  entry.import?.state === 'blocked' ||
  entry.import?.state === 'not_imported' ||
  entry.import?.state === 'mismatch'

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
