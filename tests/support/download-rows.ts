import type {
  DownloadJobStatus,
  DownloadProgress,
  DownloadUnitEntry,
  DownloadUnitFailure,
} from '../../shared/download-contracts.js'

export const downloadProgress = (record_id: string, changes: Partial<DownloadProgress> = {}): DownloadProgress => ({
  record_id,
  protocol: 'torrent',
  client: 'qbittorrent',
  source_hash: 'a'.repeat(40),
  native_id: record_id,
  phase: 'downloading',
  state: 'downloading',
  category: 'anime',
  labels: [],
  title: 'Show',
  season: 1,
  part: '',
  release_group: 'Group',
  size: 100,
  associations: [],
  progress: 0.5,
  downloaded: 50,
  total_size: 100,
  speed: 10,
  capabilities: { pause: true, resume: true, remove: true, remove_files: true },
  ...changes,
})

export const downloadJob = (id: string | null, changes: Partial<DownloadJobStatus> = {}): DownloadJobStatus => ({
  id,
  ok: true,
  finished: false,
  pending: [],
  added: [],
  existing: [],
  failures: [],
  targets: [],
  ...changes,
})

export const jobUnit = (name: string): DownloadUnitEntry => ({
  unit_id: `torrent:${name}`,
  protocol: 'torrent',
  source_hash: name.padEnd(40, '0'),
  label: name,
  selections: [{ key: name, release: 0 }],
})

export const jobFailure = (name: string): DownloadUnitFailure => ({
  ...jobUnit(name),
  code: 'client',
  error: `${name} timed out`,
})
