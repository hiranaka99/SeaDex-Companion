import { episodeNumbersLabel, releaseIdentity } from '../shared/releases.js'
import { releaseForbidden, targetKey, unwantedReason, type UnwantedReason } from '../shared/download-plan.js'
import { splitSiblings, wholeRelease, wholeReleaseOf } from '../shared/split-season.js'
import { cutsListed, withCuts } from '../shared/episode-cuts.js'
import { EPISODE_MISFIT_TITLE } from '../shared/episode-order.js'
import { rowKey, seasonTag } from '../shared/ids.js'
import { isRecord } from '../shared/guards.js'
import { chosenNzbBlocked, inseparableReason, sendRouteSentence, sendRoutes } from '../shared/send-routes.js'
import type {
  DiskSpaceCheck,
  DownloadPreflight,
  DownloadProtocol,
  DownloadSelection,
  DownloadSelectionRef,
  NzbChoice,
  PreflightBlocked,
  ReviewKind,
} from '../shared/download-contracts.js'
import type { Config, Release, ResultItem } from './types.js'
import { instanceCategoryOf, instanceFinder, sourceNameOf } from '../shared/arr-instances.js'
import { currentGeneration } from './config-generation.js'
import { putPlan, type StoredPlan, type StoredPlanSelection } from './download-plans.js'
import { importsFiling, rowFiling, type Filing } from './download-filing.js'
import { readHeldDownloads, type HeldDownloads, type SendSource } from './tracked-downloads.js'
import { prowlarrHasUsenet } from './usenet-copies.js'
import {
  extraFileFields,
  type ClientPresence,
  type DownloadClients,
  type PlanIntent,
  type RowBlocks,
  type SubmissionUnit,
  type UnitPlan,
  type UnitRow,
} from './download-client-types.js'
import { HttpError } from './http-error.js'
import { searchContext } from './private-sources.js'
import { settleAll } from './concurrency.js'
import { addToList } from '../shared/maps.js'

export interface PlannedDownloads {
  review: Omit<DownloadPreflight, 'plan_id' | 'expires_in'>
  units: SubmissionUnit[]
  selections: StoredPlanSelection[]
}

export type { PlanIntent } from './download-client-types.js'

export interface PlanPass {
  kind: ReviewKind
  stage: 'review' | 'acceptance'
}

const intentOf = ({ kind, stage }: PlanPass): PlanIntent =>
  stage === 'acceptance' ? 'acceptance' : kind === 'single' ? 'single_review' : 'bulk_review'

const SINGLE_REVIEW_SIZE = 'A single review takes exactly one release'

const RELEASE_CHANGED = 'A selected release changed. Reopen the review to see the latest recommendations.'

const EXCLUDED_RELEASE_COPY = 'Your release preferences exclude this release.'

const BLOCK_COPY: Record<PreflightBlocked['code'], string> = {
  invalid: 'A selected release is unavailable.',
  not_upgradable: 'This season is not marked for an upgrade.',
  owned: 'This release group already owns the current episodes.',
  ignored: 'This part is ignored, so the upgrade plan leaves it out.',
  protocol_required: 'Choose a protocol for this release.',
  mode_conflict: 'The saved download mode does not allow this protocol.',
  no_torrent: 'This release has no supported public torrent hash.',
  private_no_match: 'Prowlarr found no copy of this private-tracker release with exactly its files.',
  private_lookup_failed: 'Could not search Prowlarr for this private-tracker release.',
  not_searched: 'This release has not been searched on Usenet yet. Open the review again, or search it in its details.',
  not_verified: 'Usenet results for this release have not been checked yet.',
  usenet_unconfigured: sendRouteSentence('sabnzbd_missing'),
  no_match: 'Not found on Usenet indexers.',
  processing: 'Not found on Usenet indexers yet; the indexer has not finished converting this source.',
  incomplete: 'Usenet is unavailable: some source torrents have no matching NZB.',
  lookup_failed: 'Could not check Usenet availability for this release.',
  conflict: 'The same source was requested through both protocols; choose one of them.',
  acceptance_unknown:
    'An earlier send of this release was never confirmed by the download client. Check the client; if the download is not there, stop tracking that entry to send it again.',
  client_unreachable:
    'Could not reach the download client to check what was already sent. Try again once it is reachable.',
  other_address:
    'This torrent was added through another qBittorrent address with only some of its files. Set that address again to add the rest.',
  other_instance:
    'qBittorrent holds a torrent once, under one category, so only one Sonarr or Radarr instance imports it.',
  torrent_failed: 'This torrent failed in qBittorrent. Recheck it there, or remove it and send this release again.',
  untracked_partial:
    'This torrent is already in qBittorrent, but SeaDex Companion did not add it and not all of these files are switched on there. Switch them on in qBittorrent.',
  untracked_unreadable:
    'This torrent is already in qBittorrent, but SeaDex Companion did not add it and cannot read yet which of its files are switched on. Try again once qBittorrent has loaded its files.',
  split_season: sendRouteSentence('split_season'),
  episode_selection: sendRouteSentence('episode_selection'),
  category_missing:
    'SABnzbd has no category with this name, so the download would never be imported. Create the category in SABnzbd or change it under Configuration → Downloads.',
}

const USENET_BESIDE: Partial<Record<PreflightBlocked['code'], true>> = {
  other_instance: true,
  torrent_failed: true,
  untracked_partial: true,
}
const USENET_INSTEAD = 'You can also download this release over Usenet.'
const ADDRESS_FIRST = 'It was added through another qBittorrent address, so set that address again first.'

class BlockedRows implements RowBlocks {
  readonly entries: PreflightBlocked[] = []
  private readonly rows = new Set<string>()

  add(row: DownloadSelectionRef, code: PreflightBlocked['code'], detail?: string | { reason: string }): void {
    if (this.has(row)) return
    this.rows.add(rowKey(row))
    this.entries.push({
      key: row.key,
      release: row.release,
      code,
      reason: typeof detail === 'object' ? detail.reason : detail ? `${BLOCK_COPY[code]} ${detail}` : BLOCK_COPY[code],
    })
  }

  has(row: DownloadSelectionRef): boolean {
    return this.rows.has(rowKey(row))
  }
}

class ClientBlocks implements RowBlocks {
  private pending: Parameters<RowBlocks['add']>[] = []
  private readonly rows = new Set<string>()

  constructor(private readonly review: BlockedRows) {}

  add(...block: Parameters<RowBlocks['add']>): void {
    if (this.has(block[0])) return
    this.rows.add(rowKey(block[0]))
    this.pending.push(block)
  }

  has(row: DownloadSelectionRef): boolean {
    return this.review.has(row) || this.rows.has(rowKey(row))
  }

  flush(): void {
    for (const block of this.pending) this.review.add(...block)
    this.pending = []
    this.rows.clear()
  }
}

async function everyClient<Client, Answer>(
  clients: Client[],
  ask: (client: Client, index: number) => Promise<Answer>,
): Promise<Answer[]> {
  return (await settleAll(clients.map((client, index) => ask(client, index)))).map(answer => answer())
}

interface ResolvedRow extends UnitRow {
  identity: string
  protocol: DownloadProtocol
  cuts?: string[]
  whole_release?: true
  links?: DownloadSelectionRef[]
}

/** A file is extra to a shared NZB only when none of its selections takes it. */
function sharedExtraFiles({ extraFiles: first }: SubmissionUnit, { extraFiles: second }: SubmissionUnit) {
  if (first === undefined || second === undefined) return {}
  return extraFileFields(first && second ? first.filter(name => second.includes(name)) : (first ?? second))
}

function mergeUnits(units: readonly SubmissionUnit[]): SubmissionUnit[] {
  const merged = new Map<string, SubmissionUnit>()
  for (const unit of units) {
    const existing = merged.get(unit.unit_id)
    if (!existing) {
      merged.set(unit.unit_id, unit)
      continue
    }
    const { known_extra_files: _files, extra_file_count: _count, ...first } = existing
    merged.set(unit.unit_id, {
      ...first,
      selections: [...new Map([...existing.selections, ...unit.selections].map(row => [rowKey(row), row])).values()],
      labels: [...new Set([...existing.labels, ...unit.labels])],
      requiresAck: existing.requiresAck || unit.requiresAck,
      scope_unknown: existing.scope_unknown && unit.scope_unknown,
      ...sharedExtraFiles(existing, unit),
    })
  }
  return [...merged.values()]
}

export function selectionLabel(
  result: ResultItem,
  listed: Release,
  { whole_release: whole, cuts: chosen = [] }: Pick<DownloadSelection, 'whole_release' | 'cuts'>,
): string {
  const release = whole ? { ...listed, episode_selection: undefined } : listed
  const episodes = episodeNumbersLabel(release.episode_selection?.wanted ?? [])
  const cuts = (release.cuts || [])
    .flatMap(each => each.cuts.filter(cut => chosen.includes(cut.file)))
    .map(cut => ` · ${cut.label}`)
    .join('')
  return `${result.title || result.key}${result.season ? ` ${seasonTag(result.season)}` : ''}${release.part ? ` · ${release.part}` : ''}${episodes ? ` · ${episodes}` : ''}${cuts} [${release.releaseGroup}]`
}

const NZB_CHOICE = /^\d+-[0-9a-f]{20}$/

function nzbChoice(raw: unknown): NzbChoice | null {
  const entries = isRecord(raw) ? Object.values(raw) : [raw]
  return entries.length && entries.every(entry => typeof entry === 'string' && NZB_CHOICE.test(entry))
    ? (raw as NzbChoice)
    : null
}

export function parseSelections(raw: unknown): DownloadSelection[] {
  if (!Array.isArray(raw) || !raw.length) throw new HttpError(400, 'No download selections provided')
  return raw.map(item => {
    const selection = isRecord(item) ? item : {}
    const key = typeof selection.key === 'string' ? selection.key.trim() : ''
    const { release, identity, protocol, whole_release: whole, cuts } = selection
    const nzb = selection.nzb === undefined ? undefined : nzbChoice(selection.nzb)
    if (!key) throw new HttpError(400, 'No key provided')
    if (whole !== undefined && typeof whole !== 'boolean')
      throw new HttpError(400, 'Whole release must be true or false')
    if (typeof release !== 'number' || !Number.isInteger(release) || release < 0)
      throw new HttpError(400, 'Release must be a non-negative integer')
    if (identity !== undefined && typeof identity !== 'string')
      throw new HttpError(400, 'Release identity must be a string')
    if (protocol !== undefined && protocol !== 'torrent' && protocol !== 'usenet')
      throw new HttpError(400, 'Protocol must be torrent or usenet')
    if (nzb === null || (nzb && protocol !== 'usenet'))
      throw new HttpError(400, 'A chosen NZB needs the Usenet protocol and a valid entry ID')
    if (cuts !== undefined && !(Array.isArray(cuts) && cuts.every(file => typeof file === 'string' && file)))
      throw new HttpError(400, 'Chosen cuts must be a list of file names')
    return {
      key,
      release,
      ...(identity ? { identity } : {}),
      ...(protocol ? { protocol } : {}),
      ...(nzb ? { nzb } : {}),
      ...(whole ? { whole_release: true } : {}),
      ...(cuts?.length ? { cuts } : {}),
    }
  })
}

function blockUnwanted(blocks: BlockedRows, row: DownloadSelectionRef, release: Release, reason: UnwantedReason): void {
  switch (reason) {
    case 'no_upgrade':
    case 'ignored':
      return blocks.add(row, 'not_upgradable')
    case 'not_offered':
      return release.excluded_by
        ? blocks.add(row, 'invalid', { reason: `${EXCLUDED_RELEASE_COPY} (${release.excluded_by})` })
        : blocks.add(row, 'invalid')
    case 'ignored_part':
      return blocks.add(row, 'ignored')
    case 'owned':
      return blocks.add(row, 'owned')
    case 'settled':
      return blocks.add(row, 'owned', {
        reason: 'The releases in your library already settle this part of the season.',
      })
  }
}

function resolveRows(
  config: Config,
  selections: DownloadSelection[],
  results: ResultItem[],
  blocks: BlockedRows,
  kind: ReviewKind,
): ResolvedRow[] {
  const bulk = kind === 'bulk'
  const resultsByKey = new Map(results.map(result => [result.key, result]))
  const seenParts = new Set<string>()
  const rows: ResolvedRow[] = []
  const sendRouteRules = sendRoutes(config)
  const siblingsOf = splitSiblings(results)
  const instanceFor = instanceFinder(config)
  for (const selection of selections) {
    const result = resultsByKey.get(selection.key)
    const release = result?.releases[selection.release]
    if (!result || !release) {
      blocks.add(selection, 'invalid')
      continue
    }
    if (selection.identity && selection.identity !== releaseIdentity(release)) throw new HttpError(409, RELEASE_CHANGED)
    // Not even a single download, by either protocol: Sonarr would import its files onto the wrong episodes.
    if (releaseForbidden(release)) {
      blocks.add(selection, 'invalid', { reason: release.excluded_by || EPISODE_MISFIT_TITLE })
      continue
    }
    if (selection.whole_release && !wholeReleaseOf(result, release)) throw new HttpError(409, RELEASE_CHANGED)
    if (selection.whole_release && bulk && release.episode_selection?.scope)
      throw new HttpError(400, 'Choose Download whole release in release details.')
    const inseparable = selection.whole_release ? null : inseparableReason(result, release)
    if (inseparable) {
      blocks.add(selection, 'invalid', { reason: sendRouteSentence(inseparable) })
      continue
    }
    if (bulk) {
      const unwanted = unwantedReason(result, selection.release)
      if (unwanted) {
        blockUnwanted(blocks, selection, release, unwanted)
        continue
      }
      const part = `${selection.key}\u0000${targetKey(release)}`
      if (seenParts.has(part))
        throw new HttpError(
          400,
          release.episode_selection
            ? 'Choose only one release for these episodes'
            : 'Choose only one best release per part',
        )
      seenParts.add(part)
    }
    const protocol = sendRouteRules.protocolFor(selection.protocol)
    if (protocol === 'mode_conflict' || protocol === 'protocol_required') {
      blocks.add(selection, protocol)
      continue
    }
    const { usenet } = sendRouteRules.send(result, release)
    const { refused } = usenet
    if (protocol === 'usenet' && usenet.reason === 'sabnzbd_missing') {
      blocks.add(selection, 'usenet_unconfigured')
      continue
    }
    if (
      protocol === 'usenet' &&
      !selection.whole_release &&
      refused &&
      refused !== 'inseparable' &&
      refused !== 'inseparable_no_whole_release'
    ) {
      blocks.add(selection, refused)
      continue
    }
    const nzbBlocked = selection.nzb ? chosenNzbBlocked(protocol) : null
    if (nzbBlocked) {
      blocks.add(selection, 'invalid', { reason: sendRouteSentence(nzbBlocked) })
      continue
    }
    const { cuts } = selection
    if (cuts && (protocol === 'usenet' || selection.whole_release))
      throw new HttpError(400, 'A cut can only be chosen for a torrent download of selected files')
    if (cuts && !cutsListed(release, cuts)) throw new HttpError(409, RELEASE_CHANGED)
    rows.push({
      key: selection.key,
      release: selection.release,
      identity: releaseIdentity(release),
      protocol,
      source: selection.whole_release ? wholeRelease(release) : withCuts(release, cuts),
      ...(selection.whole_release ? { whole_release: true as const, links: siblingsOf(result, release) } : {}),
      result,
      category: instanceCategoryOf(instanceFor(result), protocol),
      label: selectionLabel(result, release, selection),
      ...(cuts ? { cuts } : {}),
      search: searchContext(result, release),
      ...(selection.nzb ? { nzb: selection.nzb } : {}),
    })
  }
  return rows
}

function usenetOpen(config: Config, { result, release, whole_release: whole }: ResolvedRow): boolean {
  const routes = sendRoutes(config, { trackers: [], usenet: prowlarrHasUsenet(config) !== false })
  const listed = result.releases[release]
  return Boolean((whole ? routes.sendWhole(result, listed) : routes.send(result, listed))?.usenet.open)
}

interface RowSend {
  row: ResolvedRow
  protocol: DownloadProtocol
  sources: readonly SendSource[]
}

function otherInstance({ name, category }: Filing, result: ResultItem): string {
  if (name) return `This one goes to ${name}, not to ${sourceNameOf(result)}.`
  const filed = category ? `, under the category ${category}` : ''
  return `This one was sent for an instance that is no longer in the settings${filed}. Remove it from qBittorrent, then send this release again.`
}

function blockHeld(config: Config, sends: readonly RowSend[], downloads: HeldDownloads, blocks: BlockedRows): void {
  const block = (row: ResolvedRow, code: PreflightBlocked['code'], filing?: Filing, otherAddress = false) => {
    const instance = filing ? otherInstance(filing, row.result) : ''
    const address = otherAddress && !filing?.name ? ADDRESS_FIRST : ''
    const usenet = USENET_BESIDE[code] && usenetOpen(config, row) ? USENET_INSTEAD : ''
    blocks.add(row, code, [instance, address, usenet].filter(Boolean).join(' '))
  }
  const filings = new Map<string, Filing>()
  for (const { row, protocol, sources } of sends) {
    const checks = sources.map(source => ({ id: source.id, held: downloads.check(protocol, source, row.result) }))
    for (const { held } of checks) if (held.kind === 'blocked') block(row, held.code, held.filing, held.otherAddress)
    if (protocol !== 'torrent' || blocks.has(row)) continue
    const added = checks.filter(({ held }) => held.kind === 'none').map(({ id }) => id)
    const other = added.flatMap(id => filings.get(id) ?? []).find(filing => !importsFiling(config, row.result, filing))
    if (other) block(row, 'other_instance', other)
    else for (const id of added) if (!filings.has(id)) filings.set(id, rowFiling(config, row.result, protocol))
  }
}

function linkWholeReleases(units: SubmissionUnit[], rows: ResolvedRow[]): void {
  const byRow = new Map(rows.map(row => [rowKey(row), row]))
  for (const unit of units) {
    const whole = unit.selections.flatMap(selection => {
      const row = byRow.get(rowKey(selection))
      return row?.whole_release ? [row] : []
    })
    if (!whole.length) continue
    const own = new Set(unit.selections.map(rowKey))
    const links = new Map(
      whole.flatMap(row => row.links || []).flatMap(link => (own.has(rowKey(link)) ? [] : [[rowKey(link), link]])),
    )
    unit.whole_release = true
    if (links.size) unit.links = [...links.values()]
  }
}

function blockContestedSources(
  config: Config,
  units: readonly SubmissionUnit[],
  rows: readonly ResolvedRow[],
  blocks: BlockedRows,
): void {
  const resultOf = new Map(rows.map(row => [rowKey(row), row.result]))
  const resultsOf = (unit: SubmissionUnit) => unit.selections.flatMap(row => resultOf.get(rowKey(row)) ?? [])
  const bySource = new Map<string, SubmissionUnit[]>()
  for (const unit of units) if (unit.status === 'new') addToList(bySource, unit.sourceAlias ?? unit.source_hash, unit)
  // Two library instances can each get their own copy of a release, one over each protocol.
  const importedBySame = (unit: SubmissionUnit, other: SubmissionUnit) =>
    resultsOf(unit).some(result =>
      resultsOf(other).some(
        each =>
          importsFiling(config, result, rowFiling(config, each, other.protocol)) ||
          importsFiling(config, each, rowFiling(config, result, unit.protocol)),
      ),
    )
  const contested = [...bySource.values()].flatMap(group =>
    group.filter(unit => group.some(other => other.protocol !== unit.protocol && importedBySame(unit, other))),
  )
  for (const unit of contested) {
    for (const selection of unit.selections)
      blocks.add(selection, 'conflict', `(${unit.source_hash.slice(0, 12)}… via ${unit.protocol})`)
  }
}

async function collectDiskChecks(
  clients: DownloadClients,
  newUnits: SubmissionUnit[],
  presenceOf: (protocol: DownloadProtocol) => ClientPresence,
): Promise<DiskSpaceCheck[]> {
  const checks = await everyClient(Object.values(clients), async client => {
    const units = newUnits.filter(unit => unit.protocol === client.protocol)
    return units.length ? await client.diskChecks(units, presenceOf(client.protocol)) : []
  })
  return checks.flat()
}

export async function planDownloads(
  config: Config,
  selections: DownloadSelection[],
  options: PlanPass & { results: ResultItem[]; clients: DownloadClients; refresh?: boolean },
): Promise<PlannedDownloads> {
  if (options.kind === 'single' && selections.length !== 1) throw new HttpError(400, SINGLE_REVIEW_SIZE)
  const blocks = new BlockedRows()
  const rows = resolveRows(config, selections, options.results, blocks, options.kind)
  const { clients } = options
  const adapters = Object.values(clients)
  const clientBlocks = adapters.map(() => new ClientBlocks(blocks))
  const flushBlocks = () => clientBlocks.forEach(staged => staged.flush())
  const stagedReview = (index: number) => ({
    blocks: clientBlocks[index],
    intent: intentOf(options),
    ...(options.refresh ? { refresh: true } : {}),
  })
  const planned = await everyClient(adapters, (client, index) =>
    client.planUnits(
      rows.filter(row => row.protocol === client.protocol),
      stagedReview(index),
    ),
  )
  flushBlocks()
  const plans = new Map<DownloadProtocol, UnitPlan>(adapters.map((client, index) => [client.protocol, planned[index]]))
  const sends = rows
    .filter(row => !blocks.has(row))
    .map(row => ({ row, protocol: row.protocol, sources: plans.get(row.protocol)?.sources(row) ?? [] }))
  const downloads = await readHeldDownloads(config, clients, sends)
  blockHeld(config, sends, downloads, blocks)
  const sendable = (protocol: DownloadProtocol) => rows.filter(row => row.protocol === protocol && !blocks.has(row))

  // A client files a download with an unknown category under its default one, where Sonarr and Radarr never import it.
  const categoryRows = adapters.map(client => sendable(client.protocol))
  const unknownCategories = await everyClient(adapters, async (client, index) => {
    const clientRows = categoryRows[index]
    return clientRows.length ? ((await client.unknownCategories?.(clientRows.map(row => row.category))) ?? null) : null
  })
  adapters.forEach((_client, index) => {
    for (const row of categoryRows[index])
      if (unknownCategories[index]?.includes(row.category.trim()))
        blocks.add(row, 'category_missing', `(category: ${row.category})`)
  })

  const clientUnits = await everyClient(adapters, (client, index) =>
    planned[index].units({
      presence: downloads.presence(client.protocol),
      check: (source, row) => downloads.check(client.protocol, source, row.result),
    }),
  )
  flushBlocks()
  const units = clientUnits.flat()
  blockContestedSources(config, units, rows, blocks)
  const all = mergeUnits(
    units.flatMap(unit => {
      const selections = unit.selections.filter(selection => !blocks.has(selection))
      return selections.length ? [{ ...unit, selections }] : []
    }),
  )
  linkWholeReleases(all, rows)

  const newUnits = all.filter(unit => unit.status === 'new')
  const disk_space = await collectDiskChecks(clients, newUnits, downloads.presence)
  return {
    units: all,
    selections: rows.map(row => ({
      key: row.key,
      release: row.release,
      identity: row.identity,
      protocol: row.protocol,
      ...(row.nzb ? { nzb: row.nzb } : {}),
      ...(row.whole_release ? { whole_release: true } : {}),
      ...(row.cuts ? { cuts: row.cuts } : {}),
    })),
    review: {
      ok: true,
      mode: config.download_mode,
      selection_count: selections.length,
      units: all.map(
        ({
          requiresAck: _requiresAck,
          sourceAlias: _sourceAlias,
          whole_release: _whole,
          links: _links,
          extraFiles: _extraFiles,
          send: _send,
          ...unit
        }) => unit,
      ),
      new_torrents: newUnits.filter(unit => unit.protocol === 'torrent').length,
      new_nzbs: newUnits.filter(unit => unit.protocol === 'usenet').length,
      existing_units: all.length - newUnits.length,
      blocked: blocks.entries,
      requires_whole_ack: newUnits.some(unit => unit.requiresAck),
      requires_space_ack: disk_space.some(check => check.sufficient !== true),
      total_new_bytes: newUnits.reduce((sum, unit) => sum + (unit.size_bytes || 0), 0),
      unknown_bytes: newUnits.filter(unit => unit.size_bytes === null).length,
      approximate_bytes: newUnits.some(unit => unit.approximate),
      disk_space,
    },
  }
}

export async function buildDownloadPlan(
  config: Config,
  selections: DownloadSelection[],
  options: { results: ResultItem[]; clients: DownloadClients; refresh?: boolean; kind: ReviewKind },
): Promise<{ review: DownloadPreflight; plan: StoredPlan }> {
  // Settings saved while the review is worked out must make its plan invalid too.
  const generation = currentGeneration()
  const planned = await planDownloads(config, selections, { ...options, stage: 'review' })
  const plan = putPlan({
    config_generation: generation,
    kind: options.kind,
    selections: planned.selections,
    requires_whole_ack: planned.review.requires_whole_ack,
    requires_space_ack: planned.review.requires_space_ack,
  })
  return {
    plan,
    review: {
      ...planned.review,
      plan_id: plan.id,
      expires_in: Math.max(0, Math.floor((plan.expires_at - Date.now()) / 1000)),
    },
  }
}
