import { FILES_SOURCE_PATTERN, normalizeInfoHash, normalizeSourceId, rowKey } from '../shared/ids.js'
import { isRecord } from '../shared/guards.js'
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
/** A stored proof level; a value this version does not know is left out. */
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

/**
 * The authoritative app-owned acquisition ledger. One protocol-neutral record per
 * accepted client job; `t:<hash>` records double as legacy torrent ledger entries.
 * Records retain ownership until explicit removal records an audit tombstone.
 */
export interface OwnedDownloadRecord {
  id: string
  protocol: DownloadProtocol
  client: DownloadClient
  /** Normalized client endpoint identity used at submission, without credentials. Empty means unbound. */
  endpoint: string
  /** qBittorrent info hash or SABnzbd nzo_id. Empty only while acceptance is unknown. */
  native_id: string
  state: 'accepted' | 'acceptance_unknown'
  source_hash: string
  /** The `files:` identity of the private-tracker release a torrent was found for, which has no hash of its own. */
  source_alias?: string
  category: string
  /** Effective torrent file scope. Undefined means the whole torrent. */
  scope?: string[]
  provider?: UsenetSource
  /** How the NZB of a download found through Prowlarr was shown to be the listed release; absent otherwise. */
  proof?: UsenetProof
  entry_id?: string
  nzb_name?: string
  added_at: string
  updated_at: string
  /** Successful explicit removal audit; the record leaves active views but is retained. */
  removed_at?: string
  last_phase?: DownloadPhase
  card?: { title: string; season: number | null; part: string; release_group: string; tracker: string; size: number }
  labels: string[]
  /** Library seasons this download is meant for, kept so its import can be confirmed after rescans. */
  library?: LibraryTarget[]
  /** Import follow-through; absent on records that predate it. */
  import?: ImportTracking
}

export interface LibraryTarget {
  key: string
  season: number | null
  part: string
  group: string
  /** Sonarr episodes this selection requested. Legacy entries are checked against the entire release. */
  episodes?: number[]
  /** Library size of the part when the download was sent; absent on records that predate it. */
  local_size?: number
}

export interface ImportTracking {
  state: ImportState
  /** When the current state was entered. */
  since: string
  completed_at?: string
  /** Library rescans requested to look for the imported files. */
  rescans?: number
  rescan_at?: string
  message?: string
  /** A problem notification was sent for this download. */
  notified?: boolean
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

/**
 * The published ledger: the file as last written, with every record and association row frozen, and the
 * records indexed by ID. A change never edits it in place; it builds the next file from copies of the records
 * it changes, writes it, and only then publishes it, so a failed write leaves this one as it was.
 */
interface Ledger {
  file: RecordFile
  byId: ReadonlyMap<string, OwnedDownloadRecord>
  /** The records without a removal audit, built on first read. */
  active?: readonly OwnedDownloadRecord[]
}

let ledger: Ledger | null = null
/** Moves with every ledger publication: it names one ledger state of this server run. */
const publications = runRevision()
/** Moves when a download completes or is removed, the changes that can free or fill its destination's disk. */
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
  // A torrent is always held under its real info hash; only a Usenet copy of a private-tracker
  // release is identified by its file list.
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
 * One-time migration from the legacy torrent ledger and detail records into the
 * versioned protocol-neutral file. Idempotent; the durable new record is written
 * before anything is considered migrated, and the legacy files are left in place
 * so a failed cutover can be re-derived.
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
  commit({ version: 2, records, rows })
  log('INFO', `Migrated ${records.length} owned torrent record(s) to the versioned acquisition ledger`)
}

function current(): Ledger {
  if (ledger) return ledger
  const stored = decodeFile(readJson<unknown>(OWNED_DOWNLOADS_FILE, null, 'Could not read the acquisition ledger'))
  ledger = publish(stored || { version: 2, records: [], rows: {} })
  return ledger
}

/** Freezes a value and everything it holds. A frozen object is the ledger's own and was frozen whole. */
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

/** Writes the next ledger file, compact, in one atomic write, and publishes it only once the write succeeded. */
function commit(next: RecordFile): void {
  writeJsonAtomic(OWNED_DOWNLOADS_FILE, next, false, 0o600)
  ledger = publish(next)
}

/**
 * Commits records that replace the ones with their IDs, or join the ledger after the records it holds, with
 * the association rows given (the current ones when left out). Records it does not name are kept as they are.
 */
function save(changed: readonly OwnedDownloadRecord[], rows?: RecordFile['rows']): void {
  const { file, byId } = current()
  const replacing = new Map(changed.map(record => [record.id, record]))
  const records = file.records.map(record => replacing.get(record.id) ?? record)
  for (const record of replacing.values()) if (!byId.has(record.id)) records.push(record)
  commit({ version: 2, records, rows: rows ?? file.rows })
}

/** A mutable copy of a ledger record, for building its replacement. */
const draft = (record: OwnedDownloadRecord): OwnedDownloadRecord => structuredClone(record)

/** The fields a staged change gives a record, or null when the record already reads that way. */
type RecordChange = (record: OwnedDownloadRecord, at: string) => Partial<OwnedDownloadRecord> | null

const phaseChange =
  (phase: DownloadPhase): RecordChange =>
  (record, at) => {
    // The first sight of a finished download starts the wait for Sonarr or Radarr to import it.
    const finished = record.import?.state === 'waiting' && (phase === 'complete' || phase === 'seeding')
    if (record.last_phase === phase && !finished) return null
    return { last_phase: phase, ...(finished ? { import: { state: 'pending', since: at, completed_at: at } } : {}) }
  }

const removalChange: RecordChange = (record, at) => (record.removed_at ? null : { removed_at: at })

/** Whether a phase is one a download reaches once it has all its data: it then holds its full size on disk. */
const donePhase = (phase: DownloadPhase | undefined): boolean => phase === 'complete' || phase === 'seeding'

/** Whether a change to a record completes or removes its download. */
const finishesDownload = (before: OwnedDownloadRecord, after: OwnedDownloadRecord): boolean =>
  (!before.removed_at && Boolean(after.removed_at)) || (!donePhase(before.last_phase) && donePhase(after.last_phase))

const importChange =
  (change: Partial<ImportTracking>): RecordChange =>
  (record, at) => {
    const previous = record.import
    if (!previous) return null
    const next: ImportTracking = { ...previous, ...change }
    if (change.state && change.state !== previous.state) next.since = at
    for (const key of Object.keys(next) as (keyof ImportTracking)[]) if (next[key] === undefined) delete next[key]
    return { import: next }
  }

/**
 * Changes to any number of ledger records, staged as a pass goes and committed together in one atomic write of
 * the ledger. Each change is applied at commit to the record as the ledger then holds it, so a batch can stay
 * open across client reads while other writes land; a change for a record the ledger does not hold, or one that
 * leaves its record as it is, is dropped.
 */
export interface LedgerBatch {
  /** Records the phase a client read reported; a finished download that was waiting starts awaiting its import. */
  setPhase(id: string, phase: DownloadPhase): void
  /** Records an explicit removal: the record leaves active views and is kept as an audit entry. */
  markRemoved(id: string): void
  /** Applies a change to a record's import tracking; the state's `since` follows state changes. */
  updateImport(id: string, change: Partial<ImportTracking>): void
  /**
   * Applies every staged change and writes the ledger once, or not at all when nothing changed, then empties the
   * batch. Returns the records it changed, as now published. When the write fails it throws, the ledger on disk
   * and in memory stays as it was, and the batch keeps none of its changes.
   */
  commit(): readonly OwnedDownloadRecord[]
}

export function beginLedgerBatch(): LedgerBatch {
  let staged: [string, RecordChange][] = []
  return {
    setPhase: (id, phase) => void staged.push([id, phaseChange(phase)]),
    markRemoved: id => void staged.push([id, removalChange]),
    updateImport: (id, change) => void staged.push([id, importChange(change)]),
    commit() {
      const changes = staged
      staged = []
      const { byId } = current()
      const at = now()
      const changed = new Map<string, OwnedDownloadRecord>()
      for (const [id, change] of changes) {
        const record = changed.get(id) ?? byId.get(id)
        const fields = record && change(record, at)
        if (record && fields) changed.set(id, { ...record, ...fields, updated_at: at })
      }
      if (!changed.size) return []
      save([...changed.values()])
      if ([...changed.values()].some(record => finishesDownload(byId.get(record.id)!, record))) finishes.bump()
      return [...changed.keys()].map(id => current().byId.get(id)!)
    },
  }
}

/** Commits one change to one record; null when the ledger does not hold it. */
function changeRecord(id: string, change: (batch: LedgerBatch) => void): OwnedDownloadRecord | null {
  if (!current().byId.has(id)) return null
  const batch = beginLedgerBatch()
  change(batch)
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

/** Creates the durable record. Torrent records reuse `t:<hash>`; Usenet gets `u:<hash>:<uuid>`. */
export function addDownloadRecord(input: NewDownloadRecord): OwnedDownloadRecord {
  const sourceHash =
    input.protocol === 'torrent' ? normalizeInfoHash(input.source_hash) : normalizeSourceId(input.source_hash)
  if (!sourceHash) throw new Error('Invalid source hash')
  const { file, byId } = current()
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
    added_at: byId.get(id)?.added_at ?? timestamp,
    updated_at: timestamp,
    ...(input.card ? { card: structuredClone(input.card) } : {}),
    labels: [...new Set(input.labels || [])].slice(0, 16),
    // Import is only followed for downloads whose library seasons are known.
    ...(input.library?.length
      ? { library: structuredClone(input.library), import: { state: 'waiting' as const, since: timestamp } }
      : {}),
  }
  const rows = input.rows?.length ? uniqueRows(input.rows) : []
  save([record], rows.length ? { ...file.rows, [id]: rows } : file.rows)
  return current().byId.get(id)!
}

/**
 * Grows an accepted torrent record by a send that switched on more of its files: its scope becomes `scope` (the
 * whole torrent when undefined), and the send's rows, library seasons and labels join the ones it had. Its import is
 * followed again, since the new files still have to reach the library.
 */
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
    const key = JSON.stringify([target.key, target.season, target.part, target.group])
    const previous = library.get(key)
    if (previous?.episodes && target.episodes)
      library.set(key, { ...target, episodes: [...new Set([...previous.episodes, ...target.episodes])] })
    else library.set(key, target)
  }
  if (library.size) {
    record.library = [...library.values()]
    record.import = { state: 'waiting', since: timestamp }
  }
  record.updated_at = timestamp
  save([record], { ...file.rows, [id]: uniqueRows([...(file.rows[id] || []), ...change.rows]) })
  return current().byId.get(id)!
}

/** The record with this ID, removed or not, as the ledger holds it: frozen, so it cannot be changed by accident. */
export function findDownloadRecord(id: string): OwnedDownloadRecord | null {
  return current().byId.get(id) ?? null
}

/** Changes when a download completes or is removed, and with nothing else the ledger records. */
export function finishedRevision(): string {
  current()
  return finishes.current()
}

/** Changes whenever the ledger does: a download sent, its phase or import changed, or its record removed. */
export function ledgerRevision(): string {
  current()
  return publications.current()
}

/** The records without a removal audit, as the ledger holds them: frozen, so they cannot be changed by accident. */
export function downloadRecords(): readonly OwnedDownloadRecord[] {
  const state = current()
  state.active ??= Object.freeze(state.file.records.filter(record => !record.removed_at))
  return state.active
}

/** Every record, removal audits included, as the ledger holds them: frozen, so they cannot be changed by accident. */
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
  // One accepted NZB submission can create several native jobs with the same associations.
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
  return changeRecord(id, batch => batch.markRemoved(id))
}

export function setDownloadPhase(id: string, phase: DownloadPhase): void {
  changeRecord(id, batch => batch.setPhase(id, phase))
}

/** Applies a change to a record's import tracking and persists it; the state's `since` follows state changes. */
export function updateDownloadImport(id: string, change: Partial<ImportTracking>): OwnedDownloadRecord | null {
  if (!current().byId.get(id)?.import) return null
  return changeRecord(id, batch => batch.updateImport(id, change))
}

const NO_ROWS: readonly AssociationRow[] = Object.freeze([])

/** The release associations of a record, as the ledger holds them: frozen, so they cannot be changed by accident. */
export function downloadRows(id: string): readonly AssociationRow[] {
  return current().file.rows[id] || NO_ROWS
}

export function resetOwnedRuntime(): void {
  ledger = null
}
