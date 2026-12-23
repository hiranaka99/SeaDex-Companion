import { wantedFiles } from '../shared/download-coverage.js'
import { normalizeTorrentPath } from '../shared/download-plan.js'
import { rowKey } from '../shared/ids.js'
import type { PreflightBlocked } from '../shared/download-contracts.js'
import { sendRouteSentence } from '../shared/send-routes.js'
import type { UsenetHashAvailability, UsenetUnitState } from '../shared/usenet-contracts.js'
import type { Config, PrivateSource } from './types.js'
import type { OwnedDownloadRecord } from './download-store.js'
import type { SendSource } from './tracked-downloads.js'
import { resolveUsenetCopies, usenetSourceIds, type UsenetCopies } from './usenet-copies.js'
import {
  existingFields,
  type DownloadClientAdapter,
  type UnitPlan,
  type UnitReview,
  type UnitRow,
  type UsenetUnit,
} from './download-client-types.js'

const EXTRA_FILE_LIMIT = 10

const CHOSEN_NZB_COPY = 'The chosen NZB is no longer known or could not be fetched; search Prowlarr again.'

const USENET_BLOCK: Partial<Record<UsenetUnitState, PreflightBlocked['code']>> = {
  not_checked: 'not_searched',
  no_match: 'no_match',
  processing: 'processing',
  incomplete: 'incomplete',
}

const FILE_LIST_BLOCK: Partial<Record<UsenetUnitState, PreflightBlocked['code']>> = {
  not_checked: 'not_searched',
  unverified: 'not_verified',
  lookup_failed: 'lookup_failed',
}

interface UsenetRowPlan {
  available: UsenetHashAvailability[]
  listed: PrivateSource[]
  blocked?: { code: PreflightBlocked['code']; detail?: string | { reason: string } }
}

const UNCONFIGURED_WORDING: Record<UsenetCopies['by'], { reason: string }> = {
  hash: { reason: sendRouteSentence('hash_indexer_missing') },
  file_list: { reason: sendRouteSentence('prowlarr_usenet_missing') },
}

const SEARCH_PROWLARR_HINT = 'Search Prowlarr for this release in its details to look beyond the hash indexers.'

function usenetRowPlan(row: UnitRow, copies: UsenetCopies): UsenetRowPlan {
  const { hashes, fileListSources: listed } = copies
  const blocked = (code: PreflightBlocked['code'], detail?: string | { reason: string }): UsenetRowPlan => ({
    available: [],
    listed,
    blocked: { code, detail },
  })
  if (listed.length && row.nzb && !hashes.some(copy => copy.state === 'available' && copy.entry_id === row.nzb))
    return blocked('not_searched', { reason: CHOSEN_NZB_COPY })
  if (copies.by === 'file_list') {
    const miss = hashes.find(copy => copy.state !== 'available')
    if (!miss) return { available: hashes, listed }
    if (miss.state === 'not_configured') return blocked('usenet_unconfigured', UNCONFIGURED_WORDING.file_list)
    return blocked(FILE_LIST_BLOCK[miss.state] ?? 'no_match', miss.error)
  }
  const { aggregate } = copies
  if (aggregate === 'not_configured') return blocked('usenet_unconfigured', UNCONFIGURED_WORDING.hash)
  if (aggregate === 'available') return { available: hashes.filter(hash => hash.state === 'available'), listed }
  if (aggregate === 'no_match') {
    const absent = hashes.find(hash => hash.state === 'no_match' && hash.error)
    const unsearched = hashes.some(
      hash =>
        hash.state === 'no_match' && hash.provider !== 'prowlarr' && listed.some(source => source.id === hash.hash),
    )
    const detail = absent?.error ?? (unsearched ? SEARCH_PROWLARR_HINT : undefined)
    if (detail) return blocked('no_match', detail)
  }
  if (aggregate === 'unverified')
    return blocked('not_verified', hashes.find(hash => hash.state === 'unverified')?.error)
  const failed = hashes.find(hash => hash.state === 'lookup_failed')
  const unresolved = failed?.providers_failed?.length ? ` (${failed.providers_failed.join(', ')} unresolved)` : ''
  return blocked(
    USENET_BLOCK[aggregate] ?? 'lookup_failed',
    failed ? `${failed.error || 'provider unavailable'}${unresolved}` : undefined,
  )
}

export function planUsenetUnits(
  config: Config,
  client: Pick<DownloadClientAdapter, 'protocol' | 'client' | 'endpointId'>,
  rows: UnitRow[],
  { blocks, intent, refresh }: UnitReview,
): UnitPlan<UsenetUnit> {
  // An NZB always carries its whole source, so a source none of the wanted files are in still has to be sent.
  const sourcesOf = (row: UnitRow): SendSource[] =>
    usenetSourceIds(config, row.source).map(id => ({
      id,
      ...(wantedFiles(row.source, id) ?? { files: [], releases: [] }),
    }))
  return {
    sources: sourcesOf,
    async units({ check }) {
      const plans = new Map<string, UsenetRowPlan>()
      const covered = new Map<UnitRow, { id: string; download: OwnedDownloadRecord }[]>()
      const lookups: { row: UnitRow; missing: string[] }[] = []
      for (const row of rows) {
        if (blocks.has(row)) continue
        const required = sourcesOf(row).map(source => ({ id: source.id, held: check(source) }))
        if (!required.length) {
          const detail = row.source.private_sources?.length
            ? 'Private-tracker releases are found on Usenet through Prowlarr; set it up under Configuration.'
            : undefined
          plans.set(rowKey(row), { available: [], listed: [], blocked: { code: 'no_match', detail } })
          continue
        }
        const stopped = required.find(({ held }) => held.kind === 'blocked')?.held
        if (stopped?.kind === 'blocked') {
          blocks.add(row, stopped.code)
          continue
        }
        covered.set(
          row,
          required.flatMap(({ id, held }) => (held.kind === 'covered' ? [{ id, download: held.download }] : [])),
        )
        const missing = required.filter(({ held }) => held.kind !== 'covered').map(({ id }) => id)
        if (missing.length) lookups.push({ row, missing })
        else plans.set(rowKey(row), { available: [], listed: [] })
      }
      const copies = await resolveUsenetCopies(
        config,
        lookups.map(({ row, missing }) => ({
          release: row.source,
          result: row.result,
          intent,
          only: missing,
          ...(refresh ? { refresh } : {}),
          ...(row.nzb ? { nzb: row.nzb } : {}),
        })),
      )
      lookups.forEach(({ row }, index) => plans.set(rowKey(row), usenetRowPlan(row, copies[index])))
      const units: UsenetUnit[] = []
      for (const row of rows) {
        const plan = plans.get(rowKey(row))
        if (!plan || blocks.has(row)) continue
        if (plan.blocked) {
          blocks.add(row, plan.blocked.code, plan.blocked.detail)
          continue
        }
        const requested = (row.source.selected_files || []).map(normalizeTorrentPath)
        const unitFor = (hash: string) => ({
          unit_id: `usenet:${hash}:${row.category}`,
          protocol: 'usenet' as const,
          client: client.client,
          source_hash: hash,
          category: row.category,
          labels: [row.label],
          selections: [{ key: row.key, release: row.release }],
        })
        for (const { id, download } of covered.get(row) || []) {
          units.push({
            ...unitFor(id),
            status: 'existing',
            ...existingFields(download, client),
            whole_source: !download.scope?.length,
            scope_expanded: false,
            size_bytes: 0,
            approximate: false,
            scope_unknown: false,
            requiresAck: false,
            send: {},
          })
        }
        for (const availability of plan.available) {
          const filesKnown = availability.files_known === true
          const extraFiles = filesKnown
            ? (availability.file_names || []).filter(name => !requested.includes(normalizeTorrentPath(name)))
            : []
          const scopeExpanded = requested.length > 0 && (!filesKnown || extraFiles.length > 0)
          const scopeUnknown = requested.length > 0 && !filesKnown
          const listed =
            availability.provider === 'prowlarr'
              ? plan.listed.find(source => source.id === availability.hash)
              : undefined
          units.push({
            ...unitFor(availability.hash),
            status: 'new',
            whole_source: true,
            scope_expanded: scopeExpanded,
            size_bytes: availability.total_bytes ?? null,
            // Provider totals are encoded payload sizes; PAR2 and unpacking need more, so treat as a lower bound.
            approximate: true,
            scope_unknown: scopeUnknown || availability.total_bytes === undefined,
            ...(extraFiles.length
              ? { known_extra_files: extraFiles.slice(0, EXTRA_FILE_LIMIT), extra_file_count: extraFiles.length }
              : {}),
            ...(availability.provider ? { provider: availability.provider } : {}),
            ...(availability.proof ? { proof: availability.proof } : {}),
            ...(availability.title ? { nzb_name: `${availability.title}.nzb` } : {}),
            requiresAck: scopeExpanded || scopeUnknown,
            send: {
              entryId: availability.entry_id,
              ...(listed ? { sourceFiles: listed.files } : {}),
            },
          })
        }
      }
      return units
    },
  }
}
