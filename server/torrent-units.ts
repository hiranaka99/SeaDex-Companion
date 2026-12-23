import { estimatePlannedDownloads } from '../shared/download-estimate.js'
import {
  normalizeTorrentPath,
  planTorrents,
  torrentHashes,
  torrentPathNormalizer,
  type PlannedTorrent,
} from '../shared/download-plan.js'
import { cutInScope } from '../shared/episode-cuts.js'
import { namedFiles } from '../shared/file-summaries.js'
import type { OwnedDownloadRecord } from './download-store.js'
import type { Config, Release } from './types.js'
import { privateSearchSettings } from './prowlarr.js'
import { resolvePrivateTorrent } from './private-sources.js'
import {
  existingFields,
  unresolvedCode,
  type DownloadClientAdapter,
  type RowBlocks,
  type TorrentUnit,
  type UnitPlan,
  type UnitRow,
} from './download-client-types.js'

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

interface Widening {
  addPaths: string[]
  scope?: string[]
  bytes: number | null
}

function widening(
  entry: PlannedTorrent,
  owned: OwnedDownloadRecord | undefined,
  client: Pick<DownloadClientAdapter, 'protocol' | 'endpointId'>,
  present: boolean,
): Widening | null {
  if (!owned || !present || owned.protocol !== client.protocol || owned.endpoint !== client.endpointId) return null
  if (!owned.scope?.length) return null
  const scope = new Set(owned.scope.map(normalizeTorrentPath))
  const catalog = new Map<string, { name: string; length: number }>()
  for (const release of entry.releases)
    for (const listed of release.torrent_files || [])
      if (listed.hash.toLowerCase() === entry.hash)
        for (const file of namedFiles(listed)) catalog.set(normalizeTorrentPath(file.name), file)
  const wanted = entry.selectedFiles || [...catalog.values()].map(file => file.name)
  const held = cutInScope(entry.selectedFiles ? entry.releases : [], scope)
  const addPaths = [...new Map(wanted.map(name => [normalizeTorrentPath(name), name])).values()].filter(
    name => !held(name),
  )
  if (!addPaths.length && (entry.selectedFiles || catalog.size)) return null
  const sizes = addPaths.map(name => catalog.get(normalizeTorrentPath(name))?.length)
  return {
    addPaths,
    ...(entry.selectedFiles ? { scope: [...owned.scope, ...addPaths] } : {}),
    bytes:
      addPaths.length && sizes.every(size => Number.isSafeInteger(size) && size! >= 0)
        ? sizes.reduce((sum, size) => sum! + size!, 0)!
        : null,
  }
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
  return {
    sources: row => torrentHashes(release(row)),
    async units({ presence, ownership }) {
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
          const { record: owned, unresolved, unreachable } = ownership(entry.hash)
          if (unresolved) {
            blocks.add(row, unresolvedCode(unreachable))
            continue
          }
          const estimate = estimates.get(entry.hash)
          const torrent = found.get(entry.hash)
          const widen = widening(entry, owned, client, presence.ids.has(entry.hash))
          if (widen) {
            units.push({
              unit_id: `torrent:${entry.hash}:${entry.category}`,
              protocol: 'torrent',
              client: client.client,
              source_hash: entry.hash,
              category: entry.category,
              status: 'new',
              widens: true,
              ...existingFields(owned, client),
              whole_source: !widen.scope,
              scope_expanded: false,
              size_bytes: widen.bytes,
              approximate: false,
              scope_unknown: widen.bytes === null,
              labels: [row.label],
              selections: [{ key: row.key, release: row.release }],
              requiresAck: false,
              send: { requestedPaths: widen.scope || [], widen: { addPaths: widen.addPaths } },
            })
            continue
          }
          units.push({
            unit_id: `torrent:${entry.hash}:${entry.category}`,
            protocol: 'torrent',
            client: client.client,
            source_hash: entry.hash,
            category: entry.category,
            status: owned || presence.ids.has(entry.hash) ? 'existing' : 'new',
            ...existingFields(owned, client),
            whole_source: !entry.selectedFiles,
            scope_expanded: false,
            size_bytes: estimate?.existing ? 0 : (estimate?.bytes ?? null),
            approximate: estimate?.approximate ?? true,
            scope_unknown: estimate?.bytes === null && !estimate?.existing,
            labels: [row.label],
            selections: [{ key: row.key, release: row.release }],
            requiresAck: false,
            ...(torrent ? { sourceAlias: torrent.sourceId } : {}),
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
