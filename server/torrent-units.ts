import { estimatePlannedDownloads } from '../shared/download-estimate.js'
import {
  normalizeTorrentPath,
  planTorrents,
  torrentHashes,
  torrentPathNormalizer,
  type PlannedTorrent,
} from '../shared/download-plan.js'
import { plannedFiles } from '../shared/download-coverage.js'
import { namedFiles } from '../shared/file-summaries.js'
import type { Config, Release } from './types.js'
import { privateSearchSettings } from './prowlarr.js'
import { resolvePrivateTorrent } from './private-sources.js'
import {
  existingFields,
  type DownloadClientAdapter,
  type RowBlocks,
  type TorrentUnit,
  type UnitPlan,
  type UnitRow,
} from './download-client-types.js'
import type { SendSource } from './tracked-downloads.js'

interface FoundTorrent {
  file: Uint8Array
  sourceId: string
}

async function resolvePrivateTorrents(
  config: Config,
  rows: UnitRow[],
  blocks: RowBlocks,
  found: Map<string, FoundTorrent>,
): Promise<Map<UnitRow, Release>> {
  const resolved = new Map<UnitRow, Release>()
  if (!privateSearchSettings(config)) return resolved
  await Promise.all(
    rows.map(async row => {
      const sources = row.source.private_sources || []
      if (blocks.has(row) || torrentHashes(row.source).length || !sources.length) return
      const lookups = await Promise.all(sources.map(source => resolvePrivateTorrent(config, source, row.search)))
      const miss = lookups.find(lookup => lookup.kind !== 'match')
      if (miss?.kind === 'failed') return blocks.add(row, 'private_lookup_failed', `(${miss.message})`)
      if (miss?.kind === 'no_match' || miss?.kind === 'unconfigured')
        return blocks.add(row, 'private_no_match', miss.reason)
      const hashes: string[] = []
      lookups.forEach((lookup, index) => {
        if (lookup.kind !== 'match') return
        hashes.push(lookup.hash)
        found.set(lookup.hash, { file: lookup.torrent, sourceId: sources[index].id })
      })
      resolved.set(row, {
        ...row.source,
        info_hashes: hashes,
        torrent_files: hashes.map((hash, index) => ({ hash, files: sources[index].files })),
      })
    }),
  )
  return resolved
}

function listedBytes(entry: PlannedTorrent, names: readonly string[]): number | null {
  const sizes = new Map(
    entry.releases.flatMap(release =>
      (release.torrent_files || [])
        .filter(listed => listed.hash.toLowerCase() === entry.hash)
        .flatMap(listed => namedFiles(listed).map(file => [normalizeTorrentPath(file.name), file.length] as const)),
    ),
  )
  let bytes = 0
  for (const name of names) {
    const size = sizes.get(normalizeTorrentPath(name))
    if (!Number.isSafeInteger(size) || size! < 0) return null
    bytes += size!
  }
  return names.length ? bytes : null
}

export async function planTorrentUnits(
  config: Config,
  client: Pick<DownloadClientAdapter, 'protocol' | 'client' | 'endpointId'>,
  rows: UnitRow[],
  blocks: RowBlocks,
): Promise<UnitPlan<TorrentUnit>> {
  const found = new Map<string, FoundTorrent>()
  const resolved = await resolvePrivateTorrents(config, rows, blocks, found)
  const release = (row: UnitRow) => resolved.get(row) ?? row.source
  const sourceOf = (entry: PlannedTorrent): SendSource => {
    const alias = found.get(entry.hash)?.sourceId
    return { id: entry.hash, ...(alias ? { alias } : {}), ...plannedFiles(entry) }
  }
  return {
    sources: row => planTorrents([{ release: release(row), category: row.category }]).map(sourceOf),
    async units({ presence, check }) {
      for (const row of rows)
        if (!torrentHashes(release(row)).length)
          blocks.add(
            row,
            'no_torrent',
            row.source.private_sources?.length && !privateSearchSettings(config)
              ? 'Set up Prowlarr with this tracker under Configuration to download private-tracker releases.'
              : undefined,
          )
      const usable = rows.filter(row => !blocks.has(row))
      const normalize = torrentPathNormalizer()
      const planned = planTorrents(
        usable.map(row => ({ release: release(row), category: row.category, label: row.label })),
        normalize,
      )
      const sized = estimatePlannedDownloads(planned, [...presence.ids], normalize)
      const estimates = new Map(sized.torrents.map(entry => [entry.hash, entry]))
      const order = new Map(planned.map((entry, index) => [entry.hash, index]))
      const sourceByHash = new Map(planned.map(entry => [entry.hash, sourceOf(entry)]))
      const units: TorrentUnit[] = []
      for (const row of usable) {
        const sources = torrentHashes(release(row))
          .filter(hash => order.has(hash))
          .sort((left, right) => order.get(left)! - order.get(right)!)
          .map(hash => planned[order.get(hash)!])
        if (!sources.length) {
          blocks.add(row, 'no_torrent')
          continue
        }
        for (const entry of sources) {
          const held = check(sourceByHash.get(entry.hash)!, row)
          if (held.kind === 'blocked') {
            blocks.add(row, held.code)
            continue
          }
          const estimate = estimates.get(entry.hash)
          const torrent = found.get(entry.hash)
          const alias = torrent ? { sourceAlias: torrent.sourceId } : {}
          if (held.kind === 'widen') {
            const bytes = listedBytes(entry, held.files)
            units.push({
              unit_id: `torrent:${entry.hash}:${entry.category}`,
              protocol: 'torrent',
              client: client.client,
              source_hash: entry.hash,
              category: entry.category,
              status: 'new',
              widens: true,
              ...existingFields(held.download, client),
              whole_source: !entry.selectedFiles,
              scope_expanded: false,
              size_bytes: bytes,
              approximate: false,
              scope_unknown: bytes === null,
              labels: [row.label],
              selections: [{ key: row.key, release: row.release }],
              requiresAck: false,
              ...alias,
              send: {
                requestedPaths: entry.selectedFiles ? [...(held.download.scope || []), ...held.files] : [],
                widen: { addPaths: held.files },
              },
            })
            continue
          }
          const covering = held.kind === 'covered' ? held.download : undefined
          // Instances that share a torrent category can differ in SABnzbd category, so an NZB may cover only one row.
          const nzb = covering && covering.protocol !== 'torrent' ? `:${covering.id}` : ''
          units.push({
            unit_id: `torrent:${entry.hash}:${entry.category}${nzb}`,
            protocol: 'torrent',
            client: client.client,
            source_hash: entry.hash,
            category: entry.category,
            status: covering ? 'existing' : 'new',
            ...existingFields(covering, client),
            whole_source: !entry.selectedFiles,
            scope_expanded: false,
            size_bytes: estimate?.existing ? 0 : (estimate?.bytes ?? null),
            approximate: estimate?.approximate ?? true,
            scope_unknown: estimate?.bytes === null && !estimate?.existing,
            labels: [row.label],
            selections: [{ key: row.key, release: row.release }],
            requiresAck: false,
            ...alias,
            send: {
              requestedPaths: entry.selectedFiles || [],
              ...(torrent ? { torrentFile: torrent.file } : {}),
            },
          })
        }
      }
      return units
    },
  }
}
