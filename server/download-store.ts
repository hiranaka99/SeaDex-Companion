import { FILES_SOURCE_PATTERN, normalizeInfoHash, normalizeSourceId, rowKey } from '../shared/ids.js'
import { isRecord } from '../shared/guards.js'
import { lastingPart, samePart } from '../shared/season-parts.js'
import { keyInstance } from '../shared/arr-instances.js'
import { randomUUID } from 'node:crypto'
import { runRevision } from './run-revision.js'
import { join } from 'node:path'
import { DATA_DIR, DOWNLOAD_RECORDS_FILE, OWNED_TORRENTS_FILE } from './paths.js'
import { readJson, writeJsonAtomic } from './persistence.js'
import { log } from './logging.js'
import type { DownloadClient, DownloadPhase, DownloadProtocol, ImportState } from '../shared/download-contracts.js'
import type { UsenetProof, UsenetSource } from '../shared/usenet-contracts.js'

const OWNED_DOWNLOADS_FILE = join(DATA_DIR, 'owned_downloads.json')

const PROOFS: Record<UsenetProof, true> = {
  exact: true,
  near_exact: true,
  probable: true,
  size_only: true,
  unverified: true,
}
const decodeProof = (value: unknown): UsenetProof | undefined =>
  typeof value === 'string' && Object.hasOwn(PROOFS, value) ? (value as UsenetProof) : undefined

const safeText = (value: unknown, max = 300): string =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
const nullableInteger = (value: unknown): number | null =>
  Number.isInteger(value) && (value as number) >= 0 ? (value as number) : null
const nonNegativeNumber = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0

export interface OwnedDownloadRecord {
  id: string
  protocol: DownloadProtocol
  client: DownloadClient
  endpoint: string
  native_id: string
  state: 'accepted' | 'acceptance_unknown'
  source_hash: string
  source_alias?: string
  category: string
  scope?: string[]
  provider?: UsenetSource
  proof?: UsenetProof
  entry_id?: string
  nzb_name?: string
  added_at: string
  updated_at: string
  removed_at?: string
  last_phase?: DownloadPhase
  card?: { title: string; season: number | null; part: string; release_group: string; tracker: string; size: number }
  labels: string[]
  library?: LibraryTarget[]
  import?: ImportTracking
  /** By instance ID, for instances other than that of the first target. */
  other_imports?: Record<string, ImportTracking>
}

export interface LibraryTarget {
  key: string
  season: number | null
  part: string
  group: string
  episodes?: number[]
  local_size?: number
  mismatched_sizes?: Record<string, number>
}

export interface ImportTracking {
  state: ImportState
  since: string
  completed_at?: string
  rescans?: number
  rescan_at?: string
  message?: string
  notified?: boolean
}

/** One library instance's import of a download. */
export interface ImportTrack {
  record: OwnedDownloadRecord
  /** Undefined for the instance the download was sent for. */
  instanceId?: string
  library: readonly LibraryTarget[]
  tracking: ImportTracking
}

const targetInstance = (target: LibraryTarget): string => keyInstance(target.key)?.instanceId ?? ''

export function importTracks(record: OwnedDownloadRecord): ImportTrack[] {
  const { import: tracking, other_imports: others, library = [] } = record
  if (!tracking) return []
  if (!others) return [{ record, library, tracking }]
  return [
    { record, library: library.filter(target => !Object.hasOwn(others, targetInstance(target))), tracking },
    ...Object.entries(others).map(([instanceId, tracking]) => ({
      record,
      instanceId,
      library: library.filter(target => targetInstance(target) === instanceId),
      tracking,
    })),
  ]
}

function startImports(
  library: readonly LibraryTarget[],
  since: string,
): Pick<OwnedDownloadRecord, 'import' | 'other_imports'> {
  const [home, ...others] = new Set(library.map(targetInstance))
  if (home === undefined) return {}
  const waiting = (): ImportTracking => ({ state: 'waiting', since })
  return {
    import: waiting(),
    ...(others.length ? { other_imports: Object.fromEntries(others.map(id => [id, waiting()])) } : {}),
  }
}

interface CardSnapshot {
  title: string
  season: number | null
  part: string
  release_group: string
  tracker: string
  size: number
}
interface AssociationRow {
  key: string
  release: number
}
interface LegacyTorrentAssociation extends AssociationRow {
  library_key?: string
  season: number | null
}
interface LegacyTorrentCard extends CardSnapshot {
  key: string
  release: number
  associations?: LegacyTorrentAssociation[]
}

interface RecordFile {
  version: 2
  records: readonly OwnedDownloadRecord[]
  rows: Readonly<Record<string, readonly AssociationRow[]>>
}

interface Ledger {
  file: RecordFile
  byId: ReadonlyMap<string, OwnedDownloadRecord>
  active?: readonly OwnedDownloadRecord[]
}

let ledger: Ledger | null = null
let unsavedMigration: RecordFile | null = null
const publications = runRevision()
const finishes = runRevision()

const now = () => new Date().toISOString()

function decodeCard(value: unknown): CardSnapshot | undefined {
  if (!isRecord(value)) return undefined
  const card = value
  if (typeof card.title !== 'string' || !card.title) return undefined
  return {
    title: card.title,
    season: nullableInteger(card.season),
    part: safeText(card.part, 80),
    release_group: safeText(card.release_group, 120),
    tracker: safeText(card.tracker, 120),
    size: nonNegativeNumber(card.size),
  }
}

function decodeRecord(value: unknown): OwnedDownloadRecord | null {
  if (!isRecord(value)) return null
  const raw = value
  if (typeof raw.id !== 'string' || !raw.id) return null
  if (raw.protocol !== 'torrent' && raw.protocol !== 'usenet') return null
  if (raw.client !== 'qbittorrent' && raw.client !== 'sabnzbd') return null
  if (raw.state !== 'accepted' && raw.state !== 'acceptance_unknown') return null
  const sourceHash =
    raw.protocol === 'torrent' ? normalizeInfoHash(raw.source_hash) : normalizeSourceId(raw.source_hash)
  if (!sourceHash) return null
  const nativeId = typeof raw.native_id === 'string' ? raw.native_id.trim() : ''
  if (raw.state === 'accepted' && !nativeId) return null
  const addedAt = typeof raw.added_at === 'string' ? raw.added_at : now()
  const proof = decodeProof(raw.proof)
  const card = decodeCard(raw.card)
  const library = decodeLibrary(raw.library)
  const importTracking = decodeImport(raw.import)
  const otherImports = Object.entries(isRecord(raw.other_imports) ? raw.other_imports : {}).flatMap(([id, value]) => {
    const tracking = decodeImport(value)
    return tracking && library.some(target => targetInstance(target) === id) ? [[id, tracking] as const] : []
  })
  return {
    id: raw.id,
    protocol: raw.protocol,
    client: raw.client,
    endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : '',
    native_id: raw.protocol === 'torrent' ? normalizeInfoHash(nativeId) || sourceHash : nativeId,
    state: raw.state,
    source_hash: sourceHash,
    ...(raw.protocol === 'torrent' && FILES_SOURCE_PATTERN.test(String(raw.source_alias))
      ? { source_alias: String(raw.source_alias) }
      : {}),
    category: safeText(raw.category, 80),
    ...(Array.isArray(raw.scope)
      ? { scope: raw.scope.filter((path): path is string => typeof path === 'string' && Boolean(path)) }
      : {}),
    ...(raw.provider === 'animetosho' || raw.provider === 'amenzb' || raw.provider === 'prowlarr'
      ? { provider: raw.provider }
      : {}),
    ...(proof ? { proof } : {}),
    ...(typeof raw.entry_id === 'string' && raw.entry_id ? { entry_id: raw.entry_id.slice(0, 80) } : {}),
    ...(typeof raw.nzb_name === 'string' && raw.nzb_name ? { nzb_name: safeText(raw.nzb_name, 200) } : {}),
    added_at: addedAt,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : addedAt,
    ...(typeof raw.removed_at === 'string' ? { removed_at: raw.removed_at } : {}),
    ...(decodePhase(raw.last_phase) ? { last_phase: raw.last_phase } : {}),
    ...(card ? { card } : {}),
    labels: Array.isArray(raw.labels)
      ? raw.labels
          .filter((label): label is string => typeof label === 'string' && Boolean(label))
          .slice(0, 16)
          .map(label => safeText(label, 200))
      : [],
    ...(library.length ? { library } : {}),
    ...(importTracking ? { import: importTracking } : {}),
    ...(importTracking && otherImports.length ? { other_imports: Object.fromEntries(otherImports) } : {}),
  }
}

const IMPORT_STATES: Record<string, true> = {
  waiting: true,
  pending: true,
  blocked: true,
  imported: true,
  not_imported: true,
  mismatch: true,
}

function decodeLibrary(value: unknown): LibraryTarget[] {
  if (!Array.isArray(value)) return []
  return value
    .flatMap(raw => {
      if (!raw || typeof raw !== 'object') return []
      const target = raw as Record<string, unknown>
      return typeof target.key === 'string' && target.key
        ? [
            {
              key: target.key.slice(0, 120),
              season: nullableInteger(target.season),
              part: safeText(target.part, 80),
              group: safeText(target.group, 120),
              ...(Array.isArray(target.episodes) &&
              target.episodes.length &&
              target.episodes.every(n => Number.isSafeInteger(n) && n > 0)
                ? { episodes: [...new Set<number>(target.episodes)] }
                : {}),
              ...(typeof target.local_size === 'number' && Number.isFinite(target.local_size) && target.local_size >= 0
                ? { local_size: target.local_size }
                : {}),
              ...(isRecord(target.mismatched_sizes)
                ? {
                    mismatched_sizes: Object.fromEntries(
                      Object.entries(target.mismatched_sizes).filter(
                        (entry): entry is [string, number] => typeof entry[1] === 'number',
                      ),
                    ),
                  }
                : {}),
            },
          ]
        : []
    })
    .slice(0, 32)
}

function decodeImport(value: unknown): ImportTracking | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.state !== 'string' || !IMPORT_STATES[raw.state]) return undefined
  return {
    state: raw.state as ImportState,
    since: typeof raw.since === 'string' ? raw.since : now(),
    ...(typeof raw.completed_at === 'string' ? { completed_at: raw.completed_at } : {}),
    ...(Number.isInteger(raw.rescans) ? { rescans: raw.rescans as number } : {}),
    ...(typeof raw.rescan_at === 'string' ? { rescan_at: raw.rescan_at } : {}),
    ...(typeof raw.message === 'string' && raw.message ? { message: safeText(raw.message, 600) } : {}),
    ...(raw.notified === true ? { notified: true } : {}),
  }
}

const PHASES: Record<string, true> = {
  acceptance_unknown: true,
  queued: true,
  downloading: true,
  paused: true,
  verifying: true,
  repairing: true,
  unpacking: true,
  post_processing: true,
  seeding: true,
  complete: true,
  error: true,
  missing: true,
  unavailable: true,
}
function decodePhase(value: unknown): value is DownloadPhase {
  return typeof value === 'string' && Boolean(PHASES[value])
}

function decodeRows(value: unknown): Record<string, AssociationRow[]> {
  if (!isRecord(value)) return {}
  const rows: Record<string, AssociationRow[]> = {}
  for (const [recordId, raw] of Object.entries(value)) {
    if (!Array.isArray(raw)) continue
    const list = raw.flatMap(row => {
      if (!row || typeof row !== 'object') return []
      const candidate = row as Record<string, unknown>
      return typeof candidate.key === 'string' &&
        candidate.key &&
        Number.isInteger(candidate.release) &&
        (candidate.release as number) >= 0
        ? [{ key: candidate.key, release: candidate.release as number }]
        : []
    })
    if (list.length) rows[recordId] = list
  }
  return rows
}

function decodeFile(value: unknown): RecordFile | null {
  if (!isRecord(value)) return null
  const file = value
  if (file.version !== 2 || !Array.isArray(file.records)) return null
  const records = file.records.map(decodeRecord).filter((record): record is OwnedDownloadRecord => Boolean(record))
  return { version: 2, records, rows: decodeRows(file.rows) }
}

function legacyCardFrom(raw: unknown, hash: string): LegacyTorrentCard {
  if (!isRecord(raw))
    return {
      title: '',
      season: null,
      part: '',
      release_group: '',
      tracker: '',
      size: 0,
      key: `torrent:${hash}`,
      release: 0,
    }
  const info = raw
  const title = typeof info.title === 'string' ? info.title : ''
  return {
    title,
    season: nullableInteger(info.season),
    part: safeText(info.part, 80),
    release_group: safeText(info.releaseGroup, 120),
    tracker: safeText(info.tracker, 120),
    size: nonNegativeNumber(info.size),
    key: typeof info.key === 'string' && info.key ? info.key : `torrent:${hash}`,
    release: Number.isInteger(info.release) && (info.release as number) >= 0 ? (info.release as number) : 0,
    ...(Array.isArray(info.associations)
      ? {
          associations: (info.associations as unknown[]).flatMap(association => {
            if (!association || typeof association !== 'object') return []
            const row = association as Record<string, unknown>
            return typeof row.key === 'string' && row.key
              ? [
                  {
                    key: row.key,
                    release: 0,
                    season: row.season === null ? null : nullableInteger(row.season),
                    ...(typeof row.library_key === 'string' && row.library_key ? { library_key: row.library_key } : {}),
                  },
                ]
              : []
          }),
        }
      : {}),
  }
}

function legacyFile(): { cards: Map<string, LegacyTorrentCard>; hashes: string[] } | null {
  const owned = readJson<unknown>(OWNED_TORRENTS_FILE, undefined)
  if (owned === undefined) return null
  const details = readJson<unknown>(DOWNLOAD_RECORDS_FILE, {}, 'Could not read legacy download details')
  const cards = new Map<string, LegacyTorrentCard>()
  const hashes: string[] = []
  if (Array.isArray(owned)) {
    const detailMap = isRecord(details) ? details : {}
    for (const value of owned) {
      const hash = normalizeInfoHash(value)
      if (!hash) continue
      hashes.push(hash)
      cards.set(hash, legacyCardFrom(detailMap[hash], hash))
    }
  } else if (
    owned &&
    typeof owned === 'object' &&
    'version' in owned &&
    (owned as Record<string, unknown>).version === 1 &&
    'torrents' in owned
  ) {
    const torrents = (owned as Record<string, unknown>).torrents
    if (isRecord(torrents))
      for (const [value, raw] of Object.entries(torrents)) {
        const hash = normalizeInfoHash(value)
        if (!hash) continue
        hashes.push(hash)
        cards.set(hash, legacyCardFrom(raw, hash))
      }
  } else {
    return null
  }
  return { cards, hashes: [...new Set(hashes)] }
}

/**
 * Idempotent. The legacy files stay, so the ledger can be derived again until the new file exists. A migration that
 * could not be written is kept for the next save: once that creates the new file, the legacy ones are not read again.
 */
export function migrateOwnedDownloads(qbEndpoint: string): void {
  if (ledger) return
  const existing = decodeFile(readJson<unknown>(OWNED_DOWNLOADS_FILE, null))
  if (existing) {
    ledger = publish(existing)
    return
  }
  const legacy = legacyFile()
  if (!legacy) {
    ledger = publish({ version: 2, records: [], rows: {} })
    return
  }
  const records: OwnedDownloadRecord[] = []
  const rows: Record<string, AssociationRow[]> = {}
  for (const hash of legacy.hashes) {
    const card = legacy.cards.get(hash)!
    const id = `t:${hash}`
    const createdAt = now()
    records.push({
      id,
      protocol: 'torrent',
      client: 'qbittorrent',
      endpoint: qbEndpoint,
      native_id: hash,
      state: 'accepted',
      source_hash: hash,
      category: '',
      added_at: createdAt,
      updated_at: createdAt,
      ...(card.title
        ? {
            card: {
              title: card.title,
              season: card.season,
              part: card.part,
              release_group: card.release_group,
              tracker: card.tracker,
              size: card.size,
            },
          }
        : {}),
      labels: [],
    })
    const associated: AssociationRow[] = [
      { key: card.key, release: card.release },
      ...(card.associations || []).map(({ key, release }) => ({ key, release })),
    ]
    const unique = [...new Map(associated.map(row => [rowKey(row), row])).values()]
    if (unique.length) rows[id] = unique
  }
  const migrated: RecordFile = { version: 2, records, rows }
  try {
    commit(migrated)
  } catch (error) {
    unsavedMigration = migrated
    throw error
  }
  log('INFO', `Migrated ${records.length} owned torrent record(s) to the versioned acquisition ledger`)
}

function current(): Ledger {
  if (ledger) return ledger
  const stored = decodeFile(readJson<unknown>(OWNED_DOWNLOADS_FILE, null, 'Could not read the acquisition ledger'))
  ledger = publish(stored || unsavedMigration || { version: 2, records: [], rows: {} })
  return ledger
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}

function publish(file: RecordFile): Ledger {
  freeze(file)
  publications.bump()
  return { file, byId: new Map(file.records.map(record => [record.id, record])) }
}

function commit(next: RecordFile): void {
  writeJsonAtomic(OWNED_DOWNLOADS_FILE, next, false, 0o600)
  ledger = publish(next)
}

const REMOVED_RECORD_RETENTION_MS = 30 * 24 * 60 * 60_000

function save(changed: readonly OwnedDownloadRecord[], rows?: RecordFile['rows']): void {
  const { file, byId } = current()
  const replacing = new Map(changed.map(record => [record.id, record]))
  const cutoff = Date.now() - REMOVED_RECORD_RETENTION_MS
  const expired = new Set<string>()
  const records: OwnedDownloadRecord[] = []
  for (const record of file.records) {
    const replacement = replacing.get(record.id)
    if (!replacement && record.removed_at && Date.parse(record.removed_at) < cutoff) expired.add(record.id)
    else records.push(replacement ?? record)
  }
  for (const record of replacing.values()) if (!byId.has(record.id)) records.push(record)
  const kept = rows ?? file.rows
  commit({
    version: 2,
    records,
    rows: expired.size ? Object.fromEntries(Object.entries(kept).filter(([id]) => !expired.has(id))) : kept,
  })
}

const draft = (record: OwnedDownloadRecord): OwnedDownloadRecord => structuredClone(record)

type RecordChange = (record: OwnedDownloadRecord, at: string) => Partial<OwnedDownloadRecord> | null

const donePhase = (phase: DownloadPhase | undefined): boolean => phase === 'complete' || phase === 'seeding'

const UNFINISHED_PHASES: Partial<Record<DownloadPhase, true>> = { queued: true, downloading: true, paused: true }
const UNSETTLED_IMPORTS: Partial<Record<ImportState, true>> = { pending: true, blocked: true, not_imported: true }

const importAfterPhase = (tracking: ImportTracking, phase: DownloadPhase, at: string): ImportTracking | undefined => {
  if (tracking.state === 'waiting' && donePhase(phase)) return { state: 'pending', since: at, completed_at: at }
  // qBittorrent can still report a torrent as finished for a moment after files were added to it.
  if (UNSETTLED_IMPORTS[tracking.state] && UNFINISHED_PHASES[phase]) return { state: 'waiting', since: at }
  return undefined
}

function trackedImports(
  record: OwnedDownloadRecord,
  changed: readonly Pick<ImportTrack, 'instanceId' | 'tracking'>[],
): Partial<OwnedDownloadRecord> {
  const home = changed.find(track => track.instanceId === undefined)
  const others = changed.flatMap(({ instanceId, tracking }) =>
    instanceId === undefined ? [] : [[instanceId, tracking] as const],
  )
  return {
    ...(home ? { import: home.tracking } : {}),
    ...(others.length ? { other_imports: { ...record.other_imports, ...Object.fromEntries(others) } } : {}),
  }
}

const phaseChange =
  (phase: DownloadPhase): RecordChange =>
  (record, at) => {
    const changed = importTracks(record).flatMap(track => {
      const tracking = importAfterPhase(track.tracking, phase, at)
      return tracking ? [{ ...track, tracking }] : []
    })
    if (record.last_phase === phase && !changed.length) return null
    return { last_phase: phase, ...trackedImports(record, changed) }
  }

const removalChange: RecordChange = (record, at) => (record.removed_at ? null : { removed_at: at })

const finishesDownload = (before: OwnedDownloadRecord, after: OwnedDownloadRecord): boolean =>
  (!before.removed_at && Boolean(after.removed_at)) || (!donePhase(before.last_phase) && donePhase(after.last_phase))

const importChange =
  (change: Partial<ImportTracking>, { instanceId, tracking: judged }: ImportTrack): RecordChange =>
  (record, at) => {
    const previous = instanceId === undefined ? record.import : record.other_imports?.[instanceId]
    if (!previous || previous.state !== judged.state || previous.since !== judged.since) return null
    const next: ImportTracking = { ...previous, ...change }
    if (change.state && change.state !== previous.state) next.since = at
    for (const key of Object.keys(next) as (keyof ImportTracking)[]) if (next[key] === undefined) delete next[key]
    return trackedImports(record, [{ instanceId, tracking: next }])
  }

type SeenRecord = Pick<OwnedDownloadRecord, 'id' | 'added_at'>

/**
 * Each change is applied at commit to the record as the ledger then holds it, so a batch can stay open while other
 * writes land. A torrent sent again meanwhile keeps its record ID, so a record added at another time is left alone. An
 * import change is also dropped when the import has moved on from the state it was decided from.
 */
export interface LedgerBatch {
  setPhase(seen: SeenRecord, phase: DownloadPhase): void
  markRemoved(seen: SeenRecord): void
  /** `then` runs once the change is written, and never for a dropped one. */
  updateImport(seen: ImportTrack, change: Partial<ImportTracking>, then?: () => void): void
  commit(): readonly OwnedDownloadRecord[]
}

export function beginLedgerBatch(): LedgerBatch {
  let staged: [SeenRecord, RecordChange, then?: () => void][] = []
  return {
    setPhase: (seen, phase) => void staged.push([seen, phaseChange(phase)]),
    markRemoved: seen => void staged.push([seen, removalChange]),
    updateImport: (seen, change, then) => void staged.push([seen.record, importChange(change, seen), then]),
    commit() {
      const changes = staged
      staged = []
      const { byId } = current()
      const at = now()
      const changed = new Map<string, OwnedDownloadRecord>()
      const applied: (() => void)[] = []
      for (const [{ id, added_at }, change, then] of changes) {
        const record = changed.get(id) ?? byId.get(id)
        const fields = record?.added_at === added_at && change(record, at)
        if (!record || !fields) continue
        changed.set(id, { ...record, ...fields, updated_at: at })
        if (then) applied.push(then)
      }
      if (!changed.size) return []
      save([...changed.values()])
      if ([...changed.values()].some(record => finishesDownload(byId.get(record.id)!, record))) finishes.bump()
      for (const then of applied) then()
      return [...changed.keys()].map(id => current().byId.get(id)!)
    },
  }
}

function changeRecord(
  id: string,
  change: (batch: LedgerBatch, record: OwnedDownloadRecord) => void,
): OwnedDownloadRecord | null {
  const record = current().byId.get(id)
  if (!record) return null
  const batch = beginLedgerBatch()
  change(batch, record)
  batch.commit()
  return current().byId.get(id) ?? null
}

export interface NewDownloadRecord {
  protocol: DownloadProtocol
  client: DownloadClient
  endpoint: string
  native_id?: string
  state: OwnedDownloadRecord['state']
  source_hash: string
  source_alias?: string
  category: string
  scope?: string[]
  provider?: UsenetSource
  proof?: UsenetProof
  entry_id?: string
  nzb_name?: string
  card?: CardSnapshot
  labels?: string[]
  rows?: AssociationRow[]
  library?: LibraryTarget[]
}

const uniqueRows = (rows: readonly AssociationRow[]): AssociationRow[] => [
  ...new Map(rows.map(({ key, release }) => [rowKey({ key, release }), { key, release }])).values(),
]

export function addDownloadRecord(input: NewDownloadRecord): OwnedDownloadRecord {
  const sourceHash =
    input.protocol === 'torrent' ? normalizeInfoHash(input.source_hash) : normalizeSourceId(input.source_hash)
  if (!sourceHash) throw new Error('Invalid source hash')
  const { file } = current()
  const id = input.protocol === 'torrent' ? `t:${sourceHash}` : `u:${sourceHash.slice(0, 12)}:${randomUUID()}`
  const timestamp = now()
  const record: OwnedDownloadRecord = {
    id,
    protocol: input.protocol,
    client: input.client,
    endpoint: input.endpoint || '',
    native_id: input.protocol === 'torrent' ? sourceHash : input.native_id || '',
    state: input.state,
    source_hash: sourceHash,
    ...(input.protocol === 'torrent' && input.source_alias && FILES_SOURCE_PATTERN.test(input.source_alias)
      ? { source_alias: input.source_alias }
      : {}),
    category: input.category || '',
    ...(input.scope?.length ? { scope: [...new Set(input.scope)] } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.proof ? { proof: input.proof } : {}),
    ...(input.entry_id ? { entry_id: input.entry_id.slice(0, 80) } : {}),
    ...(input.nzb_name ? { nzb_name: input.nzb_name } : {}),
    added_at: timestamp,
    updated_at: timestamp,
    ...(input.card ? { card: structuredClone(input.card) } : {}),
    labels: [...new Set(input.labels || [])].slice(0, 16),
    ...(input.library?.length
      ? { library: structuredClone(input.library), ...startImports(input.library, timestamp) }
      : {}),
  }
  const rows = input.rows?.length ? uniqueRows(input.rows) : []
  save([record], rows.length ? { ...file.rows, [id]: rows } : file.rows)
  return current().byId.get(id)!
}

export function widenDownloadRecord(
  id: string,
  change: { scope?: string[]; rows: AssociationRow[]; library: LibraryTarget[]; labels: string[] },
): OwnedDownloadRecord | null {
  const { file, byId } = current()
  const stored = byId.get(id)
  if (!stored) return null
  const record = draft(stored)
  const timestamp = now()
  if (change.scope?.length) record.scope = [...new Set([...(record.scope || []), ...change.scope])]
  else delete record.scope
  record.labels = [...new Set([...record.labels, ...change.labels])].slice(0, 16)
  const library = new Map<string, LibraryTarget>()
  for (const target of [...(record.library || []), ...structuredClone(change.library)]) {
    const key = JSON.stringify([target.key, target.season, lastingPart(target.part), target.group])
    const previous = library.get(key)
    if (previous?.episodes && target.episodes)
      library.set(key, { ...target, episodes: [...new Set([...previous.episodes, ...target.episodes])] })
    else library.set(key, target)
  }
  if (library.size) {
    record.library = [...library.values()]
    Object.assign(record, startImports(record.library, timestamp))
  }
  record.updated_at = timestamp
  save([record], { ...file.rows, [id]: uniqueRows([...(file.rows[id] || []), ...change.rows]) })
  return current().byId.get(id)!
}

const sameTarget = (a: LibraryTarget, b: LibraryTarget): boolean =>
  a.key === b.key && a.season === b.season && samePart(a.part, b.part) && a.group === b.group

/** Attaches what a download already fetches to more releases. Its import is followed afresh only for a new target. */
export function linkDownloadRecord(
  id: string,
  links: { rows: AssociationRow[]; library: LibraryTarget[]; labels: string[] },
): void {
  const { file, byId } = current()
  const stored = byId.get(id)
  if (!stored || stored.removed_at) return
  const library = structuredClone(stored.library || [])
  const added = new Set<string>()
  for (const target of structuredClone(links.library)) {
    const index = library.findIndex(each => sameTarget(each, target))
    const held = library[index]
    const episodes = held?.episodes && target.episodes && [...new Set([...held.episodes, ...target.episodes])]
    if (held && (!held.episodes || episodes?.length === held.episodes.length)) continue
    if (held) library[index] = { ...target, ...(episodes ? { episodes } : {}) }
    else library.push(target)
    added.add(targetInstance(target))
  }
  const rows = uniqueRows([...(file.rows[id] || []), ...links.rows])
  if (!added.size && rows.length === (file.rows[id]?.length ?? 0)) return
  const timestamp = now()
  const record = draft(stored)
  record.labels = [...new Set([...record.labels, ...links.labels])].slice(0, 16)
  record.updated_at = timestamp
  if (added.size) {
    record.library = library
    const tracked = importTracks(record)
    const home = targetInstance(library[0])
    for (const id of added) {
      const instanceId = id === home ? undefined : id
      if (tracked.find(track => track.instanceId === instanceId)?.tracking.state === 'mismatch') continue
      Object.assign(record, trackedImports(record, [{ instanceId, tracking: { state: 'waiting', since: timestamp } }]))
    }
  }
  save([record], { ...file.rows, [id]: rows })
}

export function findDownloadRecord(id: string): OwnedDownloadRecord | null {
  return current().byId.get(id) ?? null
}

export function finishedRevision(): string {
  current()
  return finishes.current()
}

export function ledgerRevision(): string {
  current()
  return publications.current()
}

export function downloadRecords(): readonly OwnedDownloadRecord[] {
  const state = current()
  state.active ??= Object.freeze(state.file.records.filter(record => !record.removed_at))
  return state.active
}

export function allDownloadRecords(): readonly OwnedDownloadRecord[] {
  return current().file.records
}

export function setDownloadNative(id: string, nativeIds: string[]): OwnedDownloadRecord | null {
  const accepted = [...new Set(nativeIds.map(value => value.trim()).filter(Boolean))]
  const first = accepted[0]
  const { file, byId } = current()
  const stored = byId.get(id)
  if (!first || !stored) return null
  const parent = draft(stored)
  parent.native_id = parent.protocol === 'torrent' ? parent.source_hash : first
  parent.state = 'accepted'
  parent.updated_at = now()
  const changed = [parent]
  const rows = { ...file.rows }
  if (parent.protocol === 'usenet')
    for (const nativeId of accepted.slice(1)) {
      if (
        file.records.some(
          record =>
            record.client === parent.client &&
            record.endpoint === parent.endpoint &&
            record.native_id === nativeId &&
            !record.removed_at,
        )
      )
        continue
      const clone = draft({
        ...parent,
        id: `u:${parent.source_hash.slice(0, 12)}:${randomUUID()}`,
        native_id: nativeId,
        added_at: parent.updated_at,
      })
      changed.push(clone)
      if (file.rows[id]) rows[clone.id] = file.rows[id]
    }
  save(changed, rows)
  return current().byId.get(id)!
}

export function markDownloadRemoved(id: string): OwnedDownloadRecord | null {
  return changeRecord(id, (batch, record) => batch.markRemoved(record))
}

export function setDownloadPhase(id: string, phase: DownloadPhase): void {
  changeRecord(id, (batch, record) => batch.setPhase(record, phase))
}

export function updateDownloadImport(
  id: string,
  change: Partial<ImportTracking>,
  seen?: ImportTrack,
): OwnedDownloadRecord | null {
  if (!current().byId.get(id)?.import) return null
  return changeRecord(id, (batch, record) => batch.updateImport(seen ?? importTracks(record)[0], change))
}

const NO_ROWS: readonly AssociationRow[] = Object.freeze([])

export function downloadRows(id: string): readonly AssociationRow[] {
  return current().file.rows[id] || NO_ROWS
}

export function resetOwnedRuntime(): void {
  ledger = null
  unsavedMigration = null
}
