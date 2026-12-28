import type { Config, JsonObject } from './types.js'
import type { DiskSpaceCheck, DownloadCapabilities, DownloadPhase } from '../shared/download-contracts.js'
import {
  qbAddTorrent,
  qbControlUntil,
  qbEnableTorrentFiles,
  qbFinishSelection,
  qbGetDownloadStorage,
  qbReadFileSelection,
  qbReadTorrents,
  qbRemoveTorrents,
  QbittorrentAmbiguousError,
} from './qbittorrent.js'
import { qbEndpointId } from './client-identity.js'
import { log } from './logging.js'
import { errorMessage } from '../shared/errors.js'
import { INFO_HASH_PATTERN } from '../shared/ids.js'
import {
  failedJobs,
  spaceVerdict,
  unitSizing,
  type DownloadClientAdapter,
  type DownloadSpaceLocation,
  type JobRemoval,
  type LiveJob,
  type RemovalOutcome,
  type TorrentUnit,
} from './download-client-types.js'
import { planTorrentUnits } from './torrent-units.js'

const QUEUED_STATES: Record<string, true> = {
  queuedDL: true,
  queuedUP: true,
  metaDL: true,
  forcedMetaDL: true,
}
const DOWNLOADING_STATES: Record<string, true> = {
  downloading: true,
  stalledDL: true,
  allocating: true,
  forcedDL: true,
}
const PAUSED_DOWNLOAD_STATES: Record<string, true> = { pausedDL: true, stoppedDL: true }
const VERIFYING_STATES: Record<string, true> = {
  checkingDL: true,
  checkingUP: true,
  checkingResumeData: true,
  checking: true,
}
const ERROR_STATES: Record<string, true> = { error: true, missingFiles: true }
const SEEDING_STATES: Record<string, true> = { uploading: true, stalledUP: true, forcedUP: true }

function qbCapabilities(state: string, progress: number): DownloadCapabilities {
  const paused = Object.hasOwn(PAUSED_DOWNLOAD_STATES, state)
  const complete = progress >= 1
  return {
    pause:
      !paused &&
      !complete &&
      (Object.hasOwn(DOWNLOADING_STATES, state) || ['queuedDL', 'metaDL', 'forcedMetaDL'].includes(state)),
    resume: paused,
    remove: true,
    remove_files: true,
  }
}

export function qbPhase(state: string, progress: number): DownloadPhase {
  if (Object.hasOwn(ERROR_STATES, state)) return 'error'
  if (Object.hasOwn(PAUSED_DOWNLOAD_STATES, state)) return 'paused'
  if (Object.hasOwn(VERIFYING_STATES, state)) return 'verifying'
  if (progress >= 1) return Object.hasOwn(SEEDING_STATES, state) ? 'seeding' : 'complete'
  if (Object.hasOwn(QUEUED_STATES, state)) return 'queued'
  return 'downloading'
}

const torrentHash = (torrent: JsonObject): string => String(torrent.hash || '').toLowerCase()

function liveTorrent(torrent: JsonObject): LiveJob {
  const state = String(torrent.state || 'unknown')
  const progress = Number(torrent.progress || 0)
  const size = Number(torrent.size || torrent.total_size || 0)
  return {
    phase: qbPhase(state, progress),
    state,
    progress: Math.floor(progress * 10_000) / 10_000,
    downloaded: Math.trunc(size * progress),
    total_size: size,
    speed: Number(torrent.dlspeed || 0),
    capabilities: qbCapabilities(state, progress),
    active: true,
  }
}

const liveTorrents = (torrents: readonly JsonObject[]): Map<string, LiveJob> =>
  new Map(torrents.map(torrent => [torrentHash(torrent), liveTorrent(torrent)]))

async function pauseOrResume(config: Config, hash: string, action: 'pause' | 'resume'): Promise<LiveJob | void> {
  const torrent = await qbControlUntil(config, hash, action, read => !liveTorrent(read).capabilities[action])
  return torrent && liveTorrent(torrent)
}

async function removeTorrents(config: Config, removals: JobRemoval[]): Promise<RemovalOutcome[]> {
  const outcomes: RemovalOutcome[] = []
  const groups = new Map<boolean, { hashes: string[]; indexes: number[] }>()
  removals.forEach(({ nativeId, removeFiles }, index) => {
    if (!INFO_HASH_PATTERN.test(nativeId.toLowerCase())) {
      outcomes[index] = { ok: false, error: new Error(`Not a torrent info hash: ${nativeId}`) }
      return
    }
    const group = groups.get(removeFiles) || { hashes: [], indexes: [] }
    group.hashes.push(nativeId)
    group.indexes.push(index)
    groups.set(removeFiles, group)
  })
  await Promise.all(
    [...groups].map(async ([removeFiles, { hashes, indexes }]) => {
      let outcome: RemovalOutcome = { ok: true }
      try {
        await qbRemoveTorrents(config, hashes, removeFiles)
      } catch (error) {
        outcome = { ok: false, error }
      }
      for (const index of indexes) outcomes[index] = outcome
    }),
  )
  return outcomes
}

/** qBittorrent does not say which disk a folder is on, and measures each while downloads may be writing to it. */
const SAME_DISK_MARGIN = 256 * 1024 ** 2

function withSharedDisks(checks: readonly DiskSpaceCheck[], units: readonly TorrentUnit[]): DiskSpaceCheck[] {
  return checks.map(check => {
    const { free_bytes: free, categories } = check
    if (free === null || !check.sufficient) return check
    const others = checks.filter(
      other =>
        other.free_bytes !== null &&
        Math.abs(other.free_bytes - free) <= SAME_DISK_MARGIN &&
        other.categories.some(category => !categories.includes(category)),
    )
    const filed = new Set([check, ...others].flatMap(each => each.categories))
    const { required, uncertain, unsized } = unitSizing(units.filter(unit => filed.has(unit.category)))
    if (spaceVerdict(free, required, uncertain - unsized, unsized)) return check
    return {
      ...check,
      sufficient: null,
      reason: `Probably on one disk with ${others.map(other => other.path).join(' and ')}, as the free space is the same. The downloads for these folders may not fit there together.`,
    }
  })
}

async function torrentDiskChecks(config: Config, units: TorrentUnit[]): Promise<DiskSpaceCheck[]> {
  const categories = [...new Set(units.map(unit => unit.category))]
  const grouped = new Map<string, { check: DiskSpaceCheck; unsized: number }>()
  for (const location of await qbGetDownloadStorage(config, categories)) {
    const key = location.path || `unknown:${location.category}`
    const entry = grouped.get(key) || {
      check: {
        client: 'qbittorrent' as const,
        path: location.path,
        categories: [],
        required_bytes: 0,
        unknown_units: 0,
        free_bytes: location.free_bytes,
        sufficient: null,
        ...(location.reason ? { reason: location.reason } : {}),
      },
      unsized: 0,
    }
    if (!entry.check.categories.includes(location.category)) {
      const sizing = unitSizing(units.filter(unit => unit.category === location.category))
      entry.check.categories.push(location.category)
      entry.check.required_bytes += sizing.required
      entry.check.unknown_units += sizing.uncertain
      entry.unsized += sizing.unsized
    }
    grouped.set(key, entry)
  }
  const checks = [...grouped.values()].map(({ check, unsized }) => ({
    ...check,
    sufficient: spaceVerdict(check.free_bytes, check.required_bytes, check.unknown_units - unsized, unsized),
  }))
  return withSharedDisks(checks, units)
}

async function torrentFreeSpace(
  config: Config,
  endpointId: string,
  categories: string[],
): Promise<DownloadSpaceLocation[]> {
  if (!endpointId) return []
  try {
    const locations: DownloadSpaceLocation[] = []
    const seen = new Set<string>()
    for (const location of await qbGetDownloadStorage(config, categories)) {
      const label = location.path || `qBittorrent category ${location.category || '(none)'}`
      if (seen.has(label)) continue
      seen.add(label)
      locations.push({
        client: 'qbittorrent',
        label,
        free_bytes: location.free_bytes,
        ...(location.reason ? { reason: location.reason } : {}),
      })
    }
    return locations
  } catch (error) {
    return [
      {
        client: 'qbittorrent',
        label: 'qBittorrent',
        free_bytes: null,
        reason: `Could not read qBittorrent storage: ${errorMessage(error).slice(0, 120)}`,
      },
    ]
  }
}

export function qbittorrentAdapter(config: Config): DownloadClientAdapter<TorrentUnit> {
  const endpointId = qbEndpointId(config)
  const identity = { protocol: 'torrent', client: 'qbittorrent', endpointId } as const
  return {
    protocol: 'torrent',
    client: 'qbittorrent',
    label: 'qBittorrent',
    jobNoun: 'torrent',
    endpointId,
    nativeIdIsSourceHash: true,
    notControllable: 'This torrent is no longer in qBittorrent.',
    async read(records) {
      const torrents = await qbReadTorrents(
        config,
        records.map(record => record.native_id || record.source_hash),
      )
      return { jobs: liveTorrents(torrents), complete: true }
    },
    async presence(records, sources) {
      const wanted = [
        ...sources,
        ...records.filter(record => record.protocol === 'torrent' && record.native_id).map(record => record.native_id),
      ]
      try {
        const jobs = liveTorrents(await qbReadTorrents(config, wanted))
        return { ids: new Set(jobs.keys()), failed: failedJobs(jobs), complete: true }
      } catch (error) {
        log('WARNING', `qBittorrent existing-torrent check failed during preflight: ${errorMessage(error)}`)
        return { ids: new Set(), failed: new Set(), complete: false }
      }
    },
    async fileSelection(nativeId) {
      try {
        return await qbReadFileSelection(config, nativeId)
      } catch (error) {
        log('WARNING', `Could not read which files of a torrent are switched on in qBittorrent: ${errorMessage(error)}`)
        return null
      }
    },
    planUnits: (rows, review) => planTorrentUnits(config, identity, rows, review.blocks),
    recordFields: unit => (unit.whole_source ? {} : { scope: unit.send.requestedPaths, selecting: true }),
    async submit(unit, ownership) {
      if (unit.send.widen) {
        await qbEnableTorrentFiles(config, unit.source_hash, unit.send.widen.addPaths, () =>
          ownership.accepted(unit.source_hash),
        )
        return unit.source_hash
      }
      await qbAddTorrent(
        config,
        { hash: unit.source_hash, file: unit.send.torrentFile },
        unit.category,
        unit.send.requestedPaths,
        undefined,
        {
          record: () => ownership.accepted(unit.source_hash),
          selected: () => ownership.selected(),
          forget: () => ownership.forgotten(),
        },
      )
      return unit.source_hash
    },
    ambiguity: error =>
      error instanceof QbittorrentAmbiguousError
        ? `Submission status unknown. Check qBittorrent before retrying. ${errorMessage(error)}`
        : null,
    finishSelection: (nativeId, pending, selected) => qbFinishSelection(config, nativeId, pending, selected),
    control: (nativeId, action) => pauseOrResume(config, nativeId, action),
    removeMany: removals => removeTorrents(config, removals),
    diskChecks: units => torrentDiskChecks(config, units),
    freeSpace: categories => torrentFreeSpace(config, endpointId, categories),
  }
}
