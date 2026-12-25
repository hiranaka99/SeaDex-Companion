import { downloadCovers, missingFiles, type WantedFiles } from '../shared/download-coverage.js'
import { normalizeTorrentPath, sameTrailingPath } from '../shared/download-plan.js'
import { modeAllowsProtocol, type DownloadProtocol, type PreflightBlocked } from '../shared/download-contracts.js'
import { INFO_HASH_PATTERN } from '../shared/ids.js'
import { forEachBounded, settleAll } from './concurrency.js'
import type { ClientPresence, CoveringDownload, DownloadClients, SelectableFile } from './download-client-types.js'
import { importsFiling, recordFiling, type Filing } from './download-filing.js'
import { downloadRecords, type OwnedDownloadRecord } from './download-store.js'
import type { Config, ResultItem } from './types.js'

export interface SendSource extends WantedFiles {
  id: string
  /** The file-list identity of a private torrent, by which its Usenet copy is known. */
  alias?: string
}

export type SendCheck =
  | { kind: 'none' }
  | { kind: 'covered'; download: CoveringDownload }
  | { kind: 'widen'; download: OwnedDownloadRecord; files: string[] }
  | {
      kind: 'blocked'
      code: PreflightBlocked['code']
      filing?: Filing
      /** The blocking torrent was added through another qBittorrent address. */
      otherAddress?: boolean
    }

export interface HeldDownloads {
  presence: (protocol: DownloadProtocol) => ClientPresence
  /** `result` is the season that asks, whose library instance has to import the files. */
  check: (protocol: DownloadProtocol, source: SendSource, result: ResultItem) => SendCheck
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

/** qBittorrent holds one torrent per hash, and so does the ledger. */
const sameTorrent = (protocol: DownloadProtocol, record: OwnedDownloadRecord, source: SendSource): boolean =>
  protocol === 'torrent' && record.protocol === 'torrent' && record.source_hash === source.id

export async function readHeldDownloads(
  config: Config,
  clients: DownloadClients,
  sends: readonly { protocol: DownloadProtocol; sources: readonly SendSource[]; row: { result: ResultItem } }[],
): Promise<HeldDownloads> {
  const bySource = new Map<string, OwnedDownloadRecord[]>()
  for (const record of downloadRecords())
    for (const id of new Set([record.source_hash, record.source_alias]))
      if (id) bySource.set(id, [...(bySource.get(id) || []), record])

  const importsRecord = (record: OwnedDownloadRecord, result: ResultItem) =>
    importsFiling(config, result, recordFiling(config, record, result))

  // A download in the other client matters only when it covers the send; one in the same client can also be widened.
  // One another library instance imports matters only as the torrent qBittorrent cannot hold twice.
  const downloadsOf = (protocol: DownloadProtocol, source: SendSource, result: ResultItem) =>
    [...new Set([source.id, source.alias].flatMap(id => (id && bySource.get(id)) || []))].filter(
      record =>
        (record.protocol === protocol || downloadCovers(record.scope, source)) &&
        (sameTorrent(protocol, record, source) || importsRecord(record, result)),
    )
  const atOtherAddress = (record: OwnedDownloadRecord) =>
    !record.endpoint || record.endpoint !== clients[record.protocol].endpointId

  const { torrent } = clients
  const mayBeUntracked = ({ id }: SendSource, result: ResultItem) =>
    modeAllowsProtocol(config.download_mode, 'torrent') &&
    Boolean(torrent.endpointId) &&
    INFO_HASH_PATTERN.test(id) &&
    !bySource
      .get(id)
      ?.some(record => record.protocol === 'torrent' && (!atOtherAddress(record) || !importsRecord(record, result)))

  const adapters = Object.values(clients)
  const wanted = sends.flatMap(({ protocol, sources, row: { result } }) =>
    sources.map(source => ({ protocol, source, result })),
  )
  const tracked = [...new Set(wanted.flatMap(({ protocol, source, result }) => downloadsOf(protocol, source, result)))]
  const reads = await settleAll(
    adapters.map(async client => {
      const sources = wanted.filter(
        ({ protocol, source, result }) =>
          protocol === client.protocol || (client === torrent && mayBeUntracked(source, result)),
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
  const failedElsewhere = (record: OwnedDownloadRecord) => atOtherAddress(record) && record.last_phase === 'error'

  const checkTracked = (protocol: DownloadProtocol, source: SendSource, result: ResultItem): SendCheck => {
    const downloads = downloadsOf(protocol, source, result)
    if (downloads.some(record => record.state === 'acceptance_unknown' || !record.native_id))
      return { kind: 'blocked', code: 'acceptance_unknown' }
    const covering = downloads.filter(record => downloadCovers(record.scope, source))
    const imported = covering.filter(record => importsRecord(record, result))
    const download =
      imported.find(record => present(record) && !failed(record)) ??
      imported.find(record => atOtherAddress(record) && !failedElsewhere(record))
    if (download) return { kind: 'covered', download }
    if (downloads.some(unread)) return { kind: 'blocked', code: 'client_unreachable' }
    if (covering.some(record => sameTorrent(protocol, record, source) && failed(record)))
      return { kind: 'blocked', code: 'torrent_failed' }
    const elsewhere = downloads.find(
      record => (present(record) || atOtherAddress(record)) && !importsRecord(record, result),
    )
    if (elsewhere)
      return {
        kind: 'blocked',
        code: 'other_instance',
        filing: recordFiling(config, elsewhere, result),
        otherAddress: atOtherAddress(elsewhere),
      }
    const partial = downloads.filter(record => !covering.includes(record))
    if (partial.some(atOtherAddress)) return { kind: 'blocked', code: 'other_address' }
    const widened = partial.find(present)
    return widened
      ? { kind: 'widen', download: widened, files: missingFiles(widened.scope, source) ?? [] }
      : { kind: 'none' }
  }

  const untrackedFailed = (source: SendSource) => presence('torrent').failed.has(source.id)
  const untracked = new Map<string, SelectableFile[] | null>()
  const untrackedIds = new Set(
    wanted
      .filter(
        ({ protocol, source, result }) =>
          mayBeUntracked(source, result) &&
          presence('torrent').complete &&
          presence('torrent').ids.has(source.id) &&
          !untrackedFailed(source) &&
          checkTracked(protocol, source, result).kind === 'none',
      )
      .map(({ source }) => source.id),
  )
  await forEachBounded([...untrackedIds], FILE_READS_AT_ONCE, async id => {
    const files = await torrent.fileSelection?.(id)
    untracked.set(id, files?.length ? files : null)
  })

  const checkUntracked = (protocol: DownloadProtocol, source: SendSource, result: ResultItem): SendCheck => {
    if (!mayBeUntracked(source, result)) return { kind: 'none' }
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
    check(protocol, source, result) {
      const held = checkTracked(protocol, source, result)
      if (held.kind !== 'none') return held
      const inQbittorrent = checkUntracked(protocol, source, result)
      const replacesFailed = downloadsOf(protocol, source, result).some(
        record => sameTorrent(protocol, record, source) && failedElsewhere(record),
      )
      return replacesFailed && inQbittorrent.kind !== 'covered'
        ? { kind: 'blocked', code: 'torrent_failed', otherAddress: true }
        : inQbittorrent
    },
  }
}
