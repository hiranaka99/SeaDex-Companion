import {
  failedJobs,
  spaceVerdict,
  unitSizing,
  type ClientPresence,
  type ClientSnapshot,
  type DownloadClientAdapter,
  type DownloadClients,
  type LiveJob,
  type SelectableFile,
  type SubmissionOwnership,
  type SubmissionUnit,
  type TorrentSend,
  type UnitPlan,
  type UnitReview,
  type UnitRow,
  type UsenetSend,
} from '../../server/download-client-types.js'
import type { Config } from '../../server/types.js'
import { DEFAULT_CONFIG } from '../../server/config.js'
import { planTorrentUnits } from '../../server/torrent-units.js'
import { planUsenetUnits } from '../../server/usenet-units.js'
import type { DiskSpaceCheck, DownloadClient, DownloadProtocol } from '../../shared/download-contracts.js'

export interface MemoryClientOptions {
  endpointId?: string
  planUnits?: (rows: UnitRow[], review: UnitReview) => Promise<UnitPlan> | UnitPlan
  jobs?: Map<string, LiveJob>
  presenceComplete?: boolean
  files?: Map<string, SelectableFile[] | null>
  readComplete?: boolean
  freeBytes?: number | null
  submit?: (unit: SubmissionUnit, ownership: SubmissionOwnership) => Promise<string> | string
  diskChecks?: (units: SubmissionUnit[]) => Promise<DiskSpaceCheck[]> | DiskSpaceCheck[]
}

export interface MemoryClientState {
  adapter: DownloadClientAdapter
  jobs: Map<string, LiveJob>
  submitted: SubmissionUnit[]
  controls: { nativeId: string; action: 'pause' | 'resume' }[]
  removed: { nativeId: string; removeFiles: boolean }[]
  freeSpaceCalls: string[][]
  forgotten: string[]
  files: Map<string, SelectableFile[] | null>
  filesRead: string[]
  presenceComplete: boolean
  readComplete: boolean
  freeBytes: number | null
}

const CLIENT_DEFAULTS: Record<
  DownloadProtocol,
  {
    client: DownloadClient
    label: string
    jobNoun: string
    endpointId: string
    nativeIdIsSourceHash: boolean
    notControllable: string
  }
> = {
  torrent: {
    client: 'qbittorrent',
    label: 'qBittorrent',
    jobNoun: 'torrent',
    endpointId: 'memory://qbittorrent',
    nativeIdIsSourceHash: true,
    notControllable: 'This torrent is no longer in qBittorrent.',
  },
  usenet: {
    client: 'sabnzbd',
    label: 'SABnzbd',
    jobNoun: 'job',
    endpointId: 'memory://sabnzbd',
    nativeIdIsSourceHash: false,
    notControllable: 'This job is not in the SABnzbd queue anymore.',
  },
}

function createMemoryClient(
  protocol: DownloadProtocol,
  config: Config,
  options: MemoryClientOptions = {},
): MemoryClientState {
  const meta = CLIENT_DEFAULTS[protocol]
  let nextId = 0
  const state: MemoryClientState = {
    adapter: undefined as unknown as DownloadClientAdapter,
    jobs: options.jobs ? new Map(options.jobs) : new Map(),
    submitted: [],
    controls: [],
    removed: [],
    freeSpaceCalls: [],
    forgotten: [],
    files: new Map(options.files),
    filesRead: [],
    presenceComplete: options.presenceComplete ?? true,
    readComplete: options.readComplete ?? true,
    freeBytes: options.freeBytes === undefined ? 500_000_000_000 : options.freeBytes,
  }

  state.adapter = {
    protocol,
    client: meta.client,
    label: meta.label,
    jobNoun: meta.jobNoun,
    endpointId: options.endpointId ?? meta.endpointId,
    nativeIdIsSourceHash: meta.nativeIdIsSourceHash,
    notControllable: meta.notControllable,
    async read(): Promise<ClientSnapshot> {
      return { jobs: new Map(state.jobs), complete: state.readComplete }
    },
    async presence(): Promise<ClientPresence> {
      return { ids: new Set(state.jobs.keys()), failed: failedJobs(state.jobs), complete: state.presenceComplete }
    },
    ...(protocol === 'torrent'
      ? {
          async fileSelection(nativeId: string) {
            state.filesRead.push(nativeId)
            return state.files.get(nativeId) ?? null
          },
        }
      : {}),
    async planUnits(rows, review) {
      if (options.planUnits) return await options.planUnits(rows, review)
      return protocol === 'torrent'
        ? await planTorrentUnits(config, state.adapter, rows, review.blocks)
        : planUsenetUnits(config, state.adapter, rows, review)
    },
    recordFields(unit) {
      if (protocol === 'torrent') {
        const send = unit.send as Partial<TorrentSend> | undefined
        return unit.whole_source || !send?.requestedPaths ? {} : { scope: send.requestedPaths }
      }
      const send = unit.send as Partial<UsenetSend> | undefined
      return send?.entryId ? { entry_id: send.entryId } : {}
    },
    async submit(unit, ownership) {
      state.submitted.push(unit)
      if (options.submit) return await options.submit(unit, ownership)
      const nativeId = protocol === 'torrent' ? unit.source_hash : `nzo-${++nextId}`
      ownership.accepted(nativeId)
      state.jobs.set(nativeId, {
        phase: 'downloading',
        state: 'downloading',
        progress: 0.1,
        downloaded: 100,
        total_size: unit.size_bytes ?? 1000,
        speed: 100,
        capabilities: { pause: true, resume: false, remove: true, remove_files: true },
        active: true,
      })
      return nativeId
    },
    ambiguity: () => null,
    async control(nativeId, action) {
      state.controls.push({ nativeId, action })
      const existing = state.jobs.get(nativeId)
      if (existing) {
        state.jobs.set(nativeId, {
          ...existing,
          phase: action === 'pause' ? 'paused' : 'downloading',
          state: action === 'pause' ? 'paused' : 'downloading',
          capabilities: { ...existing.capabilities, pause: action !== 'pause', resume: action === 'pause' },
        })
      }
    },
    async removeMany(removals) {
      return removals.map(({ nativeId, removeFiles }) => {
        state.removed.push({ nativeId, removeFiles })
        state.jobs.delete(nativeId)
        return { ok: true }
      })
    },
    async diskChecks(units) {
      if (options.diskChecks) return await options.diskChecks(units)
      const { required, uncertain, unsized } = unitSizing(units)
      return [
        {
          client: meta.client,
          path: null,
          label: `${meta.label} storage`,
          categories: [...new Set(units.map(unit => unit.category))],
          required_bytes: required,
          unknown_units: uncertain,
          free_bytes: state.freeBytes,
          sufficient: spaceVerdict(state.freeBytes, required, uncertain - unsized, unsized),
        },
      ]
    },
    async freeSpace(categories) {
      state.freeSpaceCalls.push(categories)
      return [{ client: meta.client, label: `${meta.label} storage`, free_bytes: state.freeBytes }]
    },
    unknownCategories: () => Promise.resolve([]),
    forgotten: recordId => {
      state.forgotten.push(recordId)
    },
  }

  return state
}

export function memoryDownloadClients(
  options: { config?: Config; torrent?: MemoryClientOptions; usenet?: MemoryClientOptions } = {},
): {
  clients: DownloadClients
  torrent: MemoryClientState
  usenet: MemoryClientState
} {
  const config = options.config ?? DEFAULT_CONFIG
  const torrent = createMemoryClient('torrent', config, options.torrent)
  const usenet = createMemoryClient('usenet', config, options.usenet)
  return {
    clients: { torrent: torrent.adapter, usenet: usenet.adapter },
    torrent,
    usenet,
  }
}
