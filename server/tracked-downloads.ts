import { downloadCovers, missingFiles, type WantedFiles } from '../shared/download-coverage.js'
import type { DownloadProtocol, PreflightBlocked } from '../shared/download-contracts.js'
import { settleAll } from './concurrency.js'
import type { ClientPresence, DownloadClients } from './download-client-types.js'
import { downloadRecords, type OwnedDownloadRecord } from './download-store.js'

export interface SendSource extends WantedFiles {
  id: string
  /** The file-list identity of a private torrent, by which its Usenet copy is known. */
  alias?: string
}

export type SendCheck =
  | { kind: 'none' }
  | { kind: 'covered'; download: OwnedDownloadRecord }
  | { kind: 'widen'; download: OwnedDownloadRecord; files: string[] }
  | { kind: 'blocked'; code: PreflightBlocked['code'] }

export interface TrackedDownloads {
  presence: (protocol: DownloadProtocol) => ClientPresence
  check: (protocol: DownloadProtocol, source: SendSource) => SendCheck
}

const NOT_READ: ClientPresence = { ids: new Set(), complete: false }

export async function readTrackedDownloads(
  clients: DownloadClients,
  sends: readonly { protocol: DownloadProtocol; sources: readonly SendSource[] }[],
): Promise<TrackedDownloads> {
  const bySource = new Map<string, OwnedDownloadRecord[]>()
  for (const record of downloadRecords())
    for (const id of new Set([record.source_hash, record.source_alias]))
      if (id) bySource.set(id, [...(bySource.get(id) || []), record])

  // A download in the other client matters only when it covers the send; one in the same client can also be widened.
  const downloadsOf = (protocol: DownloadProtocol, source: SendSource) =>
    [...new Set([source.id, source.alias].flatMap(id => (id && bySource.get(id)) || []))].filter(
      record => record.protocol === protocol || downloadCovers(record.scope, source),
    )

  const adapters = Object.values(clients)
  const tracked = [
    ...new Set(sends.flatMap(({ protocol, sources }) => sources.flatMap(source => downloadsOf(protocol, source)))),
  ]
  const reads = await settleAll(
    adapters.map(async client => {
      const sources = sends.filter(send => send.protocol === client.protocol).flatMap(send => send.sources)
      return sources.length || tracked.some(record => record.protocol === client.protocol)
        ? await client.presence(
            tracked,
            sources.map(source => source.id),
          )
        : NOT_READ
    }),
  )
  const presences = new Map(adapters.map((client, index) => [client.protocol, reads[index]()]))
  const presence = (protocol: DownloadProtocol) => presences.get(protocol) ?? NOT_READ

  const atOtherAddress = (record: OwnedDownloadRecord) =>
    !record.endpoint || record.endpoint !== clients[record.protocol].endpointId
  const unread = (record: OwnedDownloadRecord) => !atOtherAddress(record) && !presence(record.protocol).complete
  const present = (record: OwnedDownloadRecord) =>
    !atOtherAddress(record) && !unread(record) && presence(record.protocol).ids.has(record.native_id)

  return {
    presence,
    check(protocol, source) {
      const downloads = downloadsOf(protocol, source)
      if (downloads.some(record => record.state === 'acceptance_unknown' || !record.native_id))
        return { kind: 'blocked', code: 'acceptance_unknown' }
      const covering = downloads.filter(record => downloadCovers(record.scope, source))
      const download = covering.find(present) ?? covering.find(atOtherAddress)
      if (download) return { kind: 'covered', download }
      if (downloads.some(unread)) return { kind: 'blocked', code: 'client_unreachable' }
      const partial = downloads.filter(record => !covering.includes(record))
      if (partial.some(atOtherAddress)) return { kind: 'blocked', code: 'other_address' }
      const widened = partial.find(present)
      return widened
        ? { kind: 'widen', download: widened, files: missingFiles(widened.scope, source) ?? [] }
        : { kind: 'none' }
    },
  }
}
