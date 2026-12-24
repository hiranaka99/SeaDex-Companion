import { downloadCovers, missingFiles, type WantedFiles } from '../shared/download-coverage.js'
import { normalizeTorrentPath, sameTrailingPath } from '../shared/download-plan.js'
import {
  modeAllowsProtocol,
  type DownloadMode,
  type DownloadProtocol,
  type PreflightBlocked,
} from '../shared/download-contracts.js'
import { INFO_HASH_PATTERN } from '../shared/ids.js'
import { forEachBounded, settleAll } from './concurrency.js'
import type { ClientPresence, CoveringDownload, DownloadClients, SelectableFile } from './download-client-types.js'
import { downloadRecords, type OwnedDownloadRecord } from './download-store.js'

export interface SendSource extends WantedFiles {
  id: string
  /** The file-list identity of a private torrent, by which its Usenet copy is known. */
  alias?: string
}

export type SendCheck =
  | { kind: 'none' }
  | { kind: 'covered'; download: CoveringDownload }
  | { kind: 'widen'; download: OwnedDownloadRecord; files: string[] }
  | { kind: 'blocked'; code: PreflightBlocked['code'] }

export interface HeldDownloads {
  presence: (protocol: DownloadProtocol) => ClientPresence
  check: (protocol: DownloadProtocol, source: SendSource) => SendCheck
}

const NOT_READ: ClientPresence = { ids: new Set(), failed: new Set(), complete: false }

const FILE_READS_AT_ONCE = 4

function namesSwitchedOn(files: readonly SelectableFile[], wanted: WantedFiles): string[] {
  const states = new Map(files.map(file => [normalizeTorrentPath(file.name), file.on]))
  const isOn = (name: string) => {
    const path = normalizeTorrentPath(name)
    const exact = states.get(path)
    if (exact !== undefined) return exact
    const matches = [...states].filter(([held]) => sameTrailingPath(held, path))
    return matches.length > 0 && matches.every(([, on]) => on)
  }
  const cuts = wanted.releases.flatMap(release => (release.cuts || []).flatMap(episode => episode.cuts))
  return [...(wanted.files ?? wanted.listed ?? []), ...cuts.map(cut => cut.file)].filter(isOn)
}

function untrackedCoverage(files: readonly SelectableFile[], wanted: WantedFiles): { scope?: string[] } | null {
  if (files.every(file => file.on)) return {}
  const scope = namesSwitchedOn(files, wanted)
  // Coverage reads an empty scope as every file, so a torrent with none of these files on must not reach it.
  return scope.length && downloadCovers(scope, wanted) ? { scope } : null
}

export async function readHeldDownloads(
  clients: DownloadClients,
  sends: readonly { protocol: DownloadProtocol; sources: readonly SendSource[] }[],
  mode: DownloadMode,
): Promise<HeldDownloads> {
  const bySource = new Map<string, OwnedDownloadRecord[]>()
  for (const record of downloadRecords())
    for (const id of new Set([record.source_hash, record.source_alias]))
      if (id) bySource.set(id, [...(bySource.get(id) || []), record])

  // A download in the other client matters only when it covers the send; one in the same client can also be widened.
  const downloadsOf = (protocol: DownloadProtocol, source: SendSource) =>
    [...new Set([source.id, source.alias].flatMap(id => (id && bySource.get(id)) || []))].filter(
      record => record.protocol === protocol || downloadCovers(record.scope, source),
    )
  const atOtherAddress = (record: OwnedDownloadRecord) =>
    !record.endpoint || record.endpoint !== clients[record.protocol].endpointId

  const { torrent } = clients
  const mayBeUntracked = ({ id }: SendSource) =>
    modeAllowsProtocol(mode, 'torrent') &&
    Boolean(torrent.endpointId) &&
    INFO_HASH_PATTERN.test(id) &&
    !bySource.get(id)?.some(record => record.protocol === 'torrent' && !atOtherAddress(record))

  const adapters = Object.values(clients)
  const wanted = sends.flatMap(({ protocol, sources }) => sources.map(source => ({ protocol, source })))
  const tracked = [...new Set(wanted.flatMap(({ protocol, source }) => downloadsOf(protocol, source)))]
  const reads = await settleAll(
    adapters.map(async client => {
      const sources = wanted.filter(
        ({ protocol, source }) => protocol === client.protocol || (client === torrent && mayBeUntracked(source)),
      )
      return sources.length || tracked.some(record => record.protocol === client.protocol)
        ? await client.presence(
            tracked,
            sources.map(({ source }) => source.id),
          )
        : NOT_READ
    }),
  )
  const presences = new Map(adapters.map((client, index) => [client.protocol, reads[index]()]))
  const presence = (protocol: DownloadProtocol) => presences.get(protocol) ?? NOT_READ

  const unread = (record: OwnedDownloadRecord) => !atOtherAddress(record) && !presence(record.protocol).complete
  const present = (record: OwnedDownloadRecord) =>
    !atOtherAddress(record) && !unread(record) && presence(record.protocol).ids.has(record.native_id)

  const failed = (record: OwnedDownloadRecord) =>
    present(record) && presence(record.protocol).failed.has(record.native_id)

  const checkTracked = (protocol: DownloadProtocol, source: SendSource): SendCheck => {
    const downloads = downloadsOf(protocol, source)
    if (downloads.some(record => record.state === 'acceptance_unknown' || !record.native_id))
      return { kind: 'blocked', code: 'acceptance_unknown' }
    const covering = downloads.filter(record => downloadCovers(record.scope, source))
    const download = covering.find(record => present(record) && !failed(record)) ?? covering.find(atOtherAddress)
    if (download) return { kind: 'covered', download }
    if (downloads.some(unread)) return { kind: 'blocked', code: 'client_unreachable' }
    const partial = downloads.filter(record => !covering.includes(record))
    if (partial.some(atOtherAddress)) return { kind: 'blocked', code: 'other_address' }
    if (covering.some(record => protocol === 'torrent' && record.native_id === source.id && failed(record)))
      return { kind: 'blocked', code: 'torrent_failed' }
    const widened = partial.find(present)
    return widened
      ? { kind: 'widen', download: widened, files: missingFiles(widened.scope, source) ?? [] }
      : { kind: 'none' }
  }

  const untrackedFailed = (source: SendSource) => mayBeUntracked(source) && presence('torrent').failed.has(source.id)
  const untracked = new Map<string, SelectableFile[] | null>()
  const untrackedIds = new Set(
    wanted
      .filter(
        ({ protocol, source }) =>
          mayBeUntracked(source) &&
          presence('torrent').complete &&
          presence('torrent').ids.has(source.id) &&
          !untrackedFailed(source) &&
          checkTracked(protocol, source).kind === 'none',
      )
      .map(({ source }) => source.id),
  )
  await forEachBounded([...untrackedIds], FILE_READS_AT_ONCE, async id => {
    const files = await torrent.fileSelection?.(id)
    untracked.set(id, files?.length ? files : null)
  })

  const checkUntracked = (protocol: DownloadProtocol, source: SendSource): SendCheck => {
    if (protocol === 'torrent' && untrackedFailed(source)) return { kind: 'blocked', code: 'torrent_failed' }
    if (!untracked.has(source.id)) return { kind: 'none' }
    const files = untracked.get(source.id)
    const coverage = files && untrackedCoverage(files, source)
    if (coverage)
      return {
        kind: 'covered',
        download: { protocol: 'torrent', native_id: source.id, endpoint: torrent.endpointId, ...coverage },
      }
    if (protocol !== 'torrent') return { kind: 'none' }
    return { kind: 'blocked', code: files ? 'untracked_partial' : 'untracked_unreadable' }
  }

  return {
    presence,
    check(protocol, source) {
      const held = checkTracked(protocol, source)
      return held.kind === 'none' ? checkUntracked(protocol, source) : held
    },
  }
}
