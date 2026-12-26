// Optional browser checks with no npm browser dependency. Set BROWSER_PATH to a
// Chromium executable on non-Windows hosts; Windows defaults to Microsoft Edge.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve, relative } from 'node:path'
import type {
  ActiveDownloads,
  ConfigUpdate,
  IgnoreKind,
  IgnoreRuleChange,
  PublicConfig,
  Release,
  ReleaseChange,
  ReleaseChangeDetail,
  ReleaseChangeRestore,
  ReleaseChangeReview,
  ResultItem,
  ResultsResponse,
  ScanHistoryChange,
  ScanHistoryEntry,
  Status,
  TitleFiles,
} from '../shared/contracts.js'
import type { UpdateStatus } from '../shared/update-contracts.js'
import type {
  AllDownloadProgress,
  CancelableDownload,
  CancelableDownloads,
  DiskSpaceCheck,
  DownloadCancelResult,
  DownloadControlResult,
  DownloadJobStatus,
  DownloadPreflight,
  DownloadProgress,
  DownloadReceipt,
  DownloadSelection,
  DownloadSelectionRef,
  DownloadSubmission,
  DownloadUnitEntry,
  DownloadUnitFailure,
  PlannedUnit,
  ReviewKind,
} from '../shared/download-contracts.js'
import type {
  UsenetAvailabilityRequest,
  UsenetAvailabilityResponse,
  UsenetAvailabilityResult,
  UsenetHashAvailability,
  UsenetUnitState,
} from '../shared/usenet-contracts.js'
import type { AniListSearchResult, DownloadAction } from '../frontend/src/api.js'
import type * as ServerConfig from '../server/config.ts'
import type * as ResultsView from '../server/results-view.ts'
import { SECURITY_HEADERS } from '../server/security-headers.ts'
import type * as TitleFilesModule from '../server/title-files.ts'
import { SECRET_CONFIG_KEYS } from '../shared/contracts.ts'
import { errorMessage } from '../shared/errors.ts'
import { EMPTY_LIBRARY_SCOPE } from '../shared/settings.ts'
import { partRecord, seasonResult } from './support/season-result.ts'

type FixtureRelease = Release & {
  usenet_state?: UsenetUnitState
  usenet_verified?: UsenetUnitState
}
type FixtureItem = ResultItem & { releases: FixtureRelease[] }
const served = (items: FixtureItem[]): FixtureItem[] =>
  items.map(item => {
    if (item.parts) return item
    const { parts: _parts, ...fields } = item
    return { ...item, parts: seasonResult(fields).parts }
  })
type FixtureConfig = Partial<PublicConfig> &
  Pick<
    PublicConfig,
    | 'download_mode'
    | 'qbittorrent_url'
    | 'sabnzbd_url'
    | 'sabnzbd_key_configured'
    | 'sabnzbd_sonarr_category'
    | 'animetosho_enabled'
    | 'amenzb_enabled'
  >
type ProgressMode = 'downloading' | 'paused' | 'complete' | 'error' | 'absent'
type PreflightMode = 'low' | 'enough' | 'existing' | 'unavailable' | 'failure'
type AvailabilityMode = UsenetUnitState | 'mixed' | 'cached_missing'
interface PreflightPlan {
  selections: DownloadSelection[]
  preflight: DownloadPreflight
}
interface MappingOverrideRequest {
  library_key: string
  anilist_id?: number | null
  season?: number
  anilist_ids?: number[] | null
}
interface ControlRequest {
  record_id: string
  action: DownloadAction
  delete_files?: boolean
}
interface EvaluateResult {
  result: { value?: unknown }
  exceptionDetails?: { text: string; exception?: { description?: string } }
}
interface PendingCommand {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

const browserPath = process.env.BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
if (!existsSync(browserPath)) throw new Error('Set BROWSER_PATH to a Chromium browser executable to run these checks')
const PARTS = ['1/4', '2/4', '3/4', '4/4']
const chosenPart = process.argv[2]
if (chosenPart !== undefined && !PARTS.includes(chosenPart))
  throw new Error(`"${chosenPart}" is not a part of these checks: choose one of ${PARTS.join(', ')}`)
const runsPart = (part: number) => chosenPart === undefined || chosenPart === PARTS[part - 1]
const profile = mkdtempSync(join(tmpdir(), 'seadex-browser-'))
const root = resolve('static')
const appVersion = `v${JSON.parse(readFileSync('frontend/package.json', 'utf8')).version.replace(/\.0$/, '')}`
const release = (group: string, hash: string): FixtureRelease => ({
  kind: 'best',
  releaseGroup: group,
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 200,
  info_hashes: [hash.repeat(40)],
  torrent_available: true,
  selected_files: hash === 'a' ? ['01.mkv'] : ['01.mkv', '02.mkv'],
  torrent_files: [
    {
      hash: hash.repeat(40),
      files: [
        { name: '01.mkv', length: 120 },
        { name: '02.mkv', length: 80 },
      ],
    },
  ],
})
const builtServer = <T>(path: string): Promise<T> => import(pathToFileURL(resolve('dist/server', path)).href)
const { applyConfigUpdate, DEFAULT_CONFIG, publicConfig } = await builtServer<typeof ServerConfig>('config.js')
const { libraryResults } = await builtServer<typeof ResultsView>('results-view.js')
const { titleFiles } = await builtServer<typeof TitleFilesModule>('title-files.js')
const canonicalIdentity = (release: Partial<Release>) =>
  JSON.stringify([
    release.part || '',
    release.releaseGroup || '',
    release.tracker || '',
    [...(release.info_hashes || [])].map(hash => hash.toLowerCase()).sort(),
    [...(release.selected_files || [])].sort(),
  ])
const example: FixtureItem = {
  key: 'Sonarr:1:1:Example',
  group_id: 1,
  library_key: 'Sonarr:item1',
  title: 'Example anime',
  arr: 'Sonarr',
  season: 1,
  status: 'upgrade',
  match_status: 'matched',
  have: ['Old group'],
  local_size: 100,
  best_size: 200,
  best_group: 'Example',
  anilist_id: 1,
  image: null,
  banner: null,
  url: null,
  notes: null,
  arr_url: null,
  releases: [release('Example', 'a'), release('Alternative', 'b')],
}
let anilistSearchResults: AniListSearchResult[] = [
  { id: 1, title: 'Example anime', romaji: null, year: 2026, format: 'TV', episodes: 12, cover: null },
]
const mappingRequests: MappingOverrideRequest[] = []
let mappingFailure = false
let config: FixtureConfig = {
  sonarr_url: 'http://sonarr.local',
  sonarr_key: '',
  sonarr_key_configured: true,
  radarr_url: '',
  radarr_key: '',
  radarr_key_configured: false,
  sonarr_category: 'sonarr-anime',
  radarr_category: '',
  qbittorrent_url: 'http://qbit.local',
  qbittorrent_user: 'test',
  qbittorrent_pass: '',
  qbittorrent_pass_configured: true,
  download_mode: 'torrent_only',
  sabnzbd_url: '',
  sabnzbd_key: '',
  sabnzbd_sonarr_category: 'sonarr-anime',
  sabnzbd_radarr_category: 'radarr-anime',
  sabnzbd_key_configured: false,
  animetosho_enabled: true,
  animetosho_url: 'https://feed.animetosho.net',
  amenzb_enabled: false,
  amenzb_url: 'https://amenzb.moe',
  amenzb_key: '',
  amenzb_key_configured: false,
  webhook: '',
  webhook_configured: false,
  notify_enabled: false,
  scan_schedule: {
    enabled: false,
    mode: 'interval',
    interval_minutes: 60,
    times: ['03:00'],
    weekdays: [0],
    timezone: 'UTC',
    missed_run: 'skip',
  },
}
let storedConfig = DEFAULT_CONFIG
const saveFixtureConfig = (update: ConfigUpdate) => {
  const storedKey = (configured: boolean | undefined) => (configured ? 'stored key' : '')
  const before = {
    ...DEFAULT_CONFIG,
    ...config,
    ...Object.fromEntries(SECRET_CONFIG_KEYS.map(key => [key, storedKey(config[`${key}_configured`])])),
    arr_instances: (config.arr_instances ?? []).map(({ key_configured, ...instance }) => ({
      ...instance,
      key: storedKey(key_configured),
    })),
  }
  storedConfig = applyConfigUpdate(before, update)
  config = publicConfig(storedConfig)
}
let revision = 1
let resultRequests = 0
let statusRequests = 0
const apiRequests: { path: string; query: URLSearchParams; answered: boolean }[] = []
let statusHeld: Promise<void> | null = null
let resultsHeld: Promise<void> | null = null
const prowlarrCoverageRequests: string[][] = []
const PROWLARR_KEY = 'fixture-prowlarr-key'
let prowlarrKey = PROWLARR_KEY
let prowlarrDown = false
let statusFailure = false
let configFailure = false
let configReadsHeld: (Promise<void> | null)[] = []
let logFailure = false
let saveDelay = 0
let saveHeld: Promise<void> | null = null
let progressMode: ProgressMode = 'downloading'
let controlGate: Promise<void> | null = null
let authMode: 'authenticated' | 'setup' | 'login' = 'authenticated'
const signInArtRequests: string[] = []
let liveArtworkRequests = 0
/** While set, the live sign-in artwork answer waits for it; AniList then has nothing to offer. */
let liveArtworkHeld: Promise<void> | null = null
let fixtureResults: FixtureItem[] | null = null
const titleFilesRequests: string[] = []
let titleFilesHeld: Promise<void> | null = null
let titleFilesFailures = 0
let failChangeReview = false
const loadOrder: string[] = []
let heldScript: { name: string; release: Promise<void> } | null = null
let missingScript = ''
const changeReviewRequests: string[][] = []
let changeReviewHeld: Promise<void> | null = null
const changeRestoreRequests: string[][] = []
const exclusionRequests: {
  library_key: string
  season: number | null
  part: string
  excluded: boolean
  kind?: IgnoreKind
}[] = []
let exclusionHeld: Promise<void> | null = null
let failExclusion = false
const withoutKind = <R extends { ignore_kind?: IgnoreKind }>({ ignore_kind: _kind, ...rest }: R) => rest
let fixtureHistory: ScanHistoryEntry[] | null = null
let historyHeld: Promise<void> | null = null
const replacementChange: ReleaseChangeDetail = {
  kind: 'best',
  description: 'Best release changed: Old group → New group',
  release_replacement: { previous: 'Old group (AB)', next: 'New group (Nyaa)' },
}
const noteChange: ReleaseChangeDetail = {
  kind: 'updated',
  description: 'SeaDex recommendation notes updated',
  part: 'Cour 2',
  note_change: {
    previous: 'Use the weekly releases.\nThe specials are separate.',
    next: 'Use the season batch.\nThe specials are separate.',
  },
}
const readableHistory = (): ScanHistoryEntry[] => [
  {
    id: 'scan-readable',
    run_at: '2026-11-18 10:35:34',
    trigger: 'manual',
    duration_seconds: 12,
    counts: { best: 158, upgrade: 28, missing: 34, partial: 1 },
    changes: [
      {
        key: example.key,
        title: example.title,
        arr: 'Sonarr',
        season: 1,
        type: 'resolved',
        from: 'upgrade',
        to: 'best',
        best_group: null,
        details: [],
      },
      {
        key: 'love-ru',
        title: 'To LOVE-Ru',
        arr: 'Sonarr',
        season: 2,
        type: 'changed',
        from: 'upgrade',
        to: 'upgrade',
        best_group: null,
        release_changes: [replacementChange, noteChange],
      },
      {
        key: 'banished',
        title: "Banished From the Hero's Party, I Decided To Live a Quiet Life in the Countryside",
        arr: 'Sonarr',
        season: 2,
        type: 'changed',
        from: 'upgrade',
        to: 'upgrade',
        best_group: null,
        details: ['NAN0 (AB) · Torrent changed', '-ZR- (AB) · Torrent changed'],
      },
      {
        key: 'quality',
        title: 'The Dangers in My Heart',
        arr: 'Sonarr',
        season: 2,
        type: 'changed',
        from: 'best',
        to: 'best',
        best_group: null,
        details: ['MTBB (Nyaa) · Quality: 1080p → 2160p; Torrent changed'],
      },
      {
        key: 'added',
        title: 'A newly added anime',
        arr: 'Radarr',
        season: 0,
        type: 'new',
        from: null,
        to: 'missing',
        best_group: null,
        details: [],
      },
      {
        key: 'removed',
        title: 'An anime removed from the library',
        arr: 'Sonarr',
        season: 1,
        type: 'removed',
        from: 'upgrade',
        to: null,
        best_group: null,
        details: [],
      },
    ],
  },
]
let fixtureLogs = ['2026-10-02 12:00:00 [INFO] First log entry']
let statusOverrides: Partial<Status> = {}
let cancelableDownloads: CancelableDownload[] = []
let holdBulk = false
let failBulk = false
let bulkOutcome: 'added' | 'existing' = 'added'
let finishBulk: (() => void) | null = null
let bulkState: DownloadJobStatus = {
  id: null,
  ok: true,
  existing: [],
  targets: [],
  finished: true,
  pending: [],
  added: [],
  failures: [],
}
const bulkRequests: (DownloadSubmission & { action: 'start'; selections: DownloadSelection[] })[] = []
const optionRequests: { service: string; config: ConfigUpdate }[] = []
const scanRequests: unknown[] = []
let scanRefusal: string | null = null
let updateServer: { status: UpdateStatus; latest: string } | null = null
const controlRequests: ControlRequest[] = []
const capabilities = { pause: true, resume: true, remove: true, remove_files: true }
const findItem = (selection: DownloadSelectionRef) =>
  (fixtureResults || [example]).find(item => item.key === selection.key)
const itemFor = (selection: DownloadSelectionRef) => {
  const item = findItem(selection)
  assert.ok(item, `Fixture title ${selection.key}`)
  return item
}
const last = <T>(list: T[]): T => {
  const entry = list.at(-1)
  assert.ok(entry !== undefined, 'The browser sent the request')
  return entry
}
const isStale = (selection: DownloadSelection) => {
  const listed = findItem(selection)?.releases[selection.release]
  return !listed || selection.identity !== canonicalIdentity(listed)
}
const progressRelease = () => example.releases[1]
const progressRecord = () => `record-${progressRelease().info_hashes[0]}`
const progressFor = (): DownloadProgress => {
  const phase =
    progressMode === 'error'
      ? 'error'
      : progressMode === 'complete'
        ? 'complete'
        : progressMode === 'paused'
          ? 'paused'
          : 'downloading'
  const release = progressRelease()
  const stateText = { error: 'Error', complete: 'All done', paused: 'Paused', downloading: 'Downloading' }[phase]
  return {
    record_id: progressRecord(),
    protocol: 'torrent',
    client: 'qbittorrent',
    source_hash: release.info_hashes[0],
    native_id: release.info_hashes[0],
    phase,
    state: stateText,
    category: 'sonarr-anime',
    labels: [release.releaseGroup],
    title: example.title,
    season: example.season,
    part: release.part || '',
    release_group: release.releaseGroup,
    tracker: release.tracker,
    size: release.size,
    associations: [{ key: example.key, release: 1 }],
    progress: phase === 'complete' ? 1 : 0.5,
    downloaded: phase === 'complete' ? 200 : 100,
    total_size: 200,
    speed: phase === 'error' ? 0 : 10,
    ...(phase === 'error' ? { error: 'Fixture client error: the torrent is incomplete.' } : {}),
    capabilities,
    updated_at: '2026-11-20T10:00:00.000Z',
  }
}
interface CancelableSource {
  title: string
  season?: number | null
  part?: string
  release_group?: string
  releases?: Release[]
  associations?: string[]
}
const cancelableFor = (item: CancelableSource, index: number): CancelableDownload => ({
  record_id: `record-cancel-${index}`,
  protocol: 'torrent',
  client: 'qbittorrent',
  native_id: (index ? 'b' : 'd').repeat(40),
  phase: index ? 'downloading' : 'queued',
  title: item.title,
  season: item.season ?? null,
  part: item.part || '',
  release_group: item.release_group || item.releases?.[0]?.releaseGroup || 'Example',
  category: 'sonarr-anime',
  associations: item.associations || [item.title],
  size: 200,
  capabilities,
})
const progressForCancelable = (item: CancelableDownload): DownloadProgress => ({
  ...item,
  source_hash: item.native_id,
  state: item.phase === 'queued' ? 'Queued' : 'Downloading',
  labels: item.associations,
  tracker: '',
  associations: [],
  progress: 0.5,
  downloaded: 100,
  total_size: 200,
  speed: 0,
  updated_at: '2026-11-20T10:00:00.000Z',
})
let preflightDelay = 0
let preflightMode: PreflightMode = 'low'
let singleSendMode: 'ok' | 'expired' | 'transient' | 'unknown' = 'ok'
let availabilityMode: AvailabilityMode = 'available'
let availabilityDelay = 0
let availabilityGeneration = 1
let availabilityRefreshing = false
let availabilityStale = false
let availabilityCheckedAt = '2026-11-20T10:00:00.000Z'
let availabilityOverride: ((selection: DownloadSelection) => UsenetAvailabilityResult) | null = null
let availabilityRefreshError: string | null = null
const availabilityRequests: UsenetAvailabilityRequest[] = []
const singleRequests: DownloadSubmission[] = []
const cancelRequests: { record_ids: string[]; delete_files?: boolean }[] = []
let unremovable: string[] = []
let holdNextCancelable = false
let releaseCancelable: (() => void) | null = null
let cancelableAnswers = 0
let cancelableFailure = false
const preflightRequests: { selections: DownloadSelection[]; review?: ReviewKind }[] = []
let progressOverrides: Record<string, DownloadProgress> | null = null
const fixtureDownloads = (): Record<string, DownloadProgress> => ({
  ...(progressOverrides || (progressMode === 'absent' ? {} : { [progressRecord()]: progressFor() })),
  ...Object.fromEntries(cancelableDownloads.map(item => [item.record_id, progressForCancelable(item)])),
})
const MOVING_PHASES = new Set(['queued', 'downloading', 'verifying', 'repairing', 'unpacking', 'post_processing'])
const fixtureStatus = (): Status =>
  ({
    results_revision: String(revision),
    running: false,
    progress: 0,
    total: 0,
    message: 'Idle',
    error: null,
    cancelled: false,
    trigger: null,
    source_errors: {},
    last_run: '2026-10-02 12:00:00',
    next_check: null,
    webhook_scan: { queued: false, due_at: null, sources: [] },
    active_downloads: activeFixtureDownloads(),
    active_download_job_id: bulkState.finished ? null : bulkState.id,
    ...statusOverrides,
  }) satisfies Status

let eventStreamServed = false
let eventStreamBuffered = false
const bufferedEvents = new Map<ServerResponse, string>()
const eventStreams = new Set<ServerResponse>()
const sendOnStream = (stream: ServerResponse, frame: string) => {
  const held = bufferedEvents.get(stream)
  if (held === undefined) stream.write(frame)
  else bufferedEvents.set(stream, held + frame)
}
const releaseBufferedEvents = () => {
  for (const [stream, held] of bufferedEvents) stream.write(held)
  bufferedEvents.clear()
}
const statusEvent = () => `event: status\ndata: ${JSON.stringify(fixtureStatus())}\n\n`
const sendStatusEvent = () => {
  for (const stream of eventStreams) sendOnStream(stream, statusEvent())
}
const logEventStreams = new Set<ServerResponse>()
let logSequence = 0
const logLineId = () => `fixture.${logSequence}`
const writeLogLine = (line: string) => {
  fixtureLogs.push(line)
  logSequence++
  const event = `id: ${logLineId()}\nevent: log\ndata: ${JSON.stringify({ id: logLineId(), line })}\n\n`
  for (const stream of logEventStreams) sendOnStream(stream, event)
}
const downloadJobEvent = () => `event: download_job
data: ${JSON.stringify(bulkState)}

`
const sendDownloadJobEvent = () => {
  for (const stream of eventStreams) sendOnStream(stream, downloadJobEvent())
}
const fixtureProgress = (): AllDownloadProgress => ({
  ok: true,
  downloads: fixtureDownloads(),
  revision: activeFixtureDownloads().revision,
})
const sendDownloadsEvent = () => {
  for (const stream of eventStreams)
    sendOnStream(
      stream,
      `event: downloads
data: ${JSON.stringify(fixtureProgress())}

`,
    )
}
const endEventStreams = () => {
  for (const stream of eventStreams) stream.end()
  eventStreams.clear()
  bufferedEvents.clear()
}
const activeFixtureDownloads = (): ActiveDownloads => {
  const downloads = Object.values(fixtureDownloads())
  return {
    count: downloads.filter(item => MOVING_PHASES.has(item.phase)).length,
    revision: ['fixture', ...downloads.map(item => `${item.record_id}:${item.phase}`)].join(' '),
    finished: downloads
      .filter(item => item.phase === 'complete' || item.phase === 'seeding')
      .map(item => item.record_id)
      .join(' '),
  }
}
let holdNextAvailability = false
let releaseAvailability: (() => void) | null = null
const releaseHeldAvailability = () => {
  assert.ok(releaseAvailability, 'An availability response is held')
  releaseAvailability()
  releaseAvailability = null
}
const finishHeldBulk = ({ required = true } = {}) => {
  if (required) assert.ok(finishBulk, 'A bulk job is held')
  finishBulk?.()
}
const expiredPlanMessage = 'This review has expired or was already used. Re-run the review before submitting.'
const preflightPlans = new Map<string, PreflightPlan>()
let planCount = 0
const plannedUnit = (selection: DownloadSelection, index: number): PlannedUnit => {
  const item = itemFor(selection)
  const release = item.releases[selection.release]
  const protocol =
    config.download_mode === 'usenet_only'
      ? 'usenet'
      : config.download_mode === 'torrent_only'
        ? 'torrent'
        : selection.protocol || 'torrent'
  const existing = preflightMode === 'existing'
  return {
    unit_id: `${protocol}:${release.info_hashes[0]}:${protocol === 'usenet' ? config.sabnzbd_sonarr_category : 'sonarr-anime'}`,
    protocol,
    client: protocol === 'usenet' ? 'sabnzbd' : 'qbittorrent',
    source_hash: release.info_hashes[0],
    category: protocol === 'usenet' ? config.sabnzbd_sonarr_category : 'sonarr-anime',
    status: existing ? 'existing' : 'new',
    ...(existing ? { existing_record_id: `record-existing-${index}`, existing_native_id: release.info_hashes[0] } : {}),
    whole_source: protocol === 'usenet',
    scope_expanded: protocol === 'usenet' && Boolean(release.selected_files?.length),
    size_bytes: existing ? null : protocol === 'usenet' ? 200 : selection.release === 1 ? 200 : 120,
    approximate: protocol === 'usenet',
    ...(protocol === 'usenet'
      ? {
          provider: 'animetosho',
          nzb_name: `${item.title}.nzb`,
          known_extra_files: ['03.mkv', '04.mkv', '05.mkv', '06.mkv'],
          extra_file_count: 4,
        }
      : {}),
    labels: [release.releaseGroup || item.title],
    selections: [{ key: selection.key, release: selection.release }],
  }
}
const preflightFor = (body: { selections: DownloadSelection[] }): DownloadPreflight => {
  const planId = `plan-${++planCount}`
  const bySource = new Map<string, PlannedUnit>()
  for (const [index, selection] of body.selections.entries()) {
    const unit = plannedUnit(selection, index)
    const existing = bySource.get(unit.unit_id)
    if (existing) {
      if (!existing.selections.some(ref => ref.key === selection.key && ref.release === selection.release))
        existing.selections.push({ key: selection.key, release: selection.release })
      existing.labels = [...new Set([...existing.labels, ...unit.labels])]
    } else bySource.set(unit.unit_id, unit)
  }
  const units = [...bySource.values()]
  const newUnits = units.filter(unit => unit.status === 'new')
  const totalNewBytes = newUnits.reduce((total, unit) => total + (unit.size_bytes || 0), 0)
  const freeBytes = preflightMode === 'unavailable' ? null : preflightMode === 'low' ? 100 : 1000
  const diskSpace: DiskSpaceCheck[] = newUnits.length
    ? [...new Set(newUnits.map(unit => unit.client))].map(client => ({
        client,
        path: client === 'sabnzbd' ? '/sab/downloads' : '/downloads',
        categories: [client === 'sabnzbd' ? config.sabnzbd_sonarr_category : 'sonarr-anime'],
        required_bytes: newUnits
          .filter(unit => unit.client === client)
          .reduce((total, unit) => total + (unit.size_bytes || 0), 0),
        unknown_units: newUnits.filter(unit => unit.client === client && unit.approximate).length,
        free_bytes: freeBytes,
        sufficient:
          freeBytes === null
            ? null
            : freeBytes <
                newUnits
                  .filter(unit => unit.client === client)
                  .reduce((total, unit) => total + (unit.size_bytes || 0), 0)
              ? false
              : newUnits.some(unit => unit.client === client && unit.approximate)
                ? null
                : true,
        reason: freeBytes === null ? 'Client cannot report space for this path.' : undefined,
      }))
    : []
  const preflight: DownloadPreflight = {
    ok: true,
    plan_id: planId,
    expires_in: 300,
    mode: config.download_mode,
    selection_count: body.selections.length,
    units,
    new_torrents: newUnits.filter(unit => unit.protocol === 'torrent').length,
    new_nzbs: newUnits.filter(unit => unit.protocol === 'usenet').length,
    existing_units: units.length - newUnits.length,
    blocked: [],
    requires_whole_ack: newUnits.some(unit => unit.scope_expanded),
    requires_space_ack: diskSpace.some(check => check.sufficient !== true),
    total_new_bytes: totalNewBytes,
    unknown_bytes: 0,
    approximate_bytes: newUnits.some(unit => unit.approximate),
    disk_space: diskSpace,
  }
  preflightPlans.set(planId, { selections: body.selections.map(selection => ({ ...selection })), preflight })
  return preflight
}
const jobUnit = (unit: PlannedUnit): DownloadUnitEntry => ({
  unit_id: unit.unit_id,
  protocol: unit.protocol,
  record_id: `record-${unit.source_hash}`,
  native_id: unit.protocol === 'usenet' ? `SABnzbd_nzo_${unit.source_hash.slice(0, 8)}` : unit.source_hash,
  source_hash: unit.source_hash,
  label: unit.selections.map(ref => itemFor(ref).title).join(' / '),
  selections: unit.selections,
})
const saved: ConfigUpdate[] = []
const errors: string[] = []
const titleArtRequests: string[] = []
const servedResults = () =>
  served(
    fixtureResults ||
      ([
        example,
        {
          ...example,
          key: 'Sonarr:item2:1:missing',
          library_key: 'Sonarr:item2',
          group_id: null,
          title: 'Unmatched anime',
          status: 'missing',
          match_status: 'unmatched',
          anilist_id: null,
          best_group: null,
          releases: [],
        },
      ] satisfies FixtureItem[]),
  )
async function handleRequest(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname
  if (path.startsWith('/api/')) {
    const logged = { path, query: url.searchParams, answered: false }
    apiRequests.push(logged)
    res.on('finish', () => {
      logged.answered = true
    })
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
    let response: unknown
    if (path === '/api/auth/status')
      response = {
        setup_required: authMode === 'setup',
        authenticated: authMode === 'authenticated',
        username: authMode === 'authenticated' ? 'Tester' : null,
      }
    else if (path === '/api/auth/logout') {
      authMode = 'login'
      response = { ok: true }
    } else if (path === '/api/auth/artwork') {
      liveArtworkRequests++
      await liveArtworkHeld
      response = { covers: [] }
    } else if (path === '/api/config') {
      if (configFailure) {
        res.statusCode = 503
        response = { error: 'Fixture configuration unavailable' }
      } else {
        if (req.method === 'POST') {
          const update = body as ConfigUpdate
          await new Promise(resolve => setTimeout(resolve, saveDelay))
          await saveHeld
          saved.push(update)
          try {
            saveFixtureConfig(update)
            if (update.prowlarr_key) prowlarrKey = update.prowlarr_key
            response = config
          } catch (error) {
            res.statusCode = 400
            response = { error: errorMessage(error) }
          }
        } else {
          await configReadsHeld.shift()
          response = config
        }
      }
    } else if (path === '/api/status') {
      statusRequests++
      await statusHeld
      if (statusFailure) {
        res.statusCode = 503
        response = { error: 'Fixture server unavailable' }
      } else response = fixtureStatus()
    } else if (path === '/api/events' && eventStreamServed) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
      })
      res.flushHeaders()
      eventStreams.add(res)
      if (eventStreamBuffered) bufferedEvents.set(res, '')
      res.once('close', () => {
        eventStreams.delete(res)
        bufferedEvents.delete(res)
      })
      sendOnStream(res, 'event: heartbeat\ndata: {"interval_ms":20000}\n\n')
      sendOnStream(res, statusEvent())
      sendOnStream(res, downloadJobEvent())
      if ((url.searchParams.get('opt_in') ?? '').split(',').includes('log')) {
        logEventStreams.add(res)
        res.once('close', () => logEventStreams.delete(res))
        const since = req.headers['last-event-id'] || url.searchParams.get('last_event_id')
        if (since !== logLineId())
          sendOnStream(res, `id: ${logLineId()}\nevent: log_reset\ndata: ${JSON.stringify({ id: logLineId() })}\n\n`)
      }
      return
    } else if (path === '/api/results') {
      resultRequests++
      await resultsHeld
      loadOrder.push('results')
      response = {
        results: libraryResults(servedResults()),
        last_run: '2026-10-02 12:00:00',
        results_revision: String(revision),
      } satisfies ResultsResponse
    } else if (/^\/api\/titles\/[^/]+\/files$/.test(path)) {
      const libraryKey = decodeURIComponent(path.split('/')[3])
      titleFilesRequests.push(libraryKey)
      await titleFilesHeld
      const manifest = titleFiles(servedResults(), libraryKey, String(revision))
      if (titleFilesFailures > 0) {
        titleFilesFailures--
        res.statusCode = 503
        response = { error: 'Fixture files unavailable' }
      } else if (!manifest) {
        res.statusCode = 404
        response = { error: 'Library title not found — run a scan first' }
      } else response = manifest satisfies TitleFiles
    } else if (path === '/api/release-changes/review') {
      const { ids } = body as { ids: string[] }
      changeReviewRequests.push(ids)
      await changeReviewHeld
      if (failChangeReview) {
        res.statusCode = 503
        response = { error: 'Fixture review unavailable' }
      } else {
        const reviewed = new Set(ids)
        assert.ok(fixtureResults, 'Changes are reviewed on fixture results')
        fixtureResults = fixtureResults.map(result => ({
          ...result,
          unseen_changes: (result.unseen_changes || []).filter(change => !reviewed.has(change.id)),
        }))
        const previous = String(revision++)
        response = {
          ok: true,
          reviewed: reviewed.size,
          previous_results_revision: previous,
          results_revision: String(revision),
        } satisfies ReleaseChangeReview
      }
    } else if (path === '/api/release-changes/restore') {
      const { changes } = body as { changes: { key: string; change: ReleaseChange }[] }
      changeRestoreRequests.push(changes.map(entry => entry.change.id))
      assert.ok(fixtureResults, 'Changes are restored on fixture results')
      fixtureResults = fixtureResults.map(result => {
        const key = JSON.stringify([result.library_key, result.season || 0])
        const back = changes.filter(entry => entry.key === key).map(entry => entry.change)
        return back.length
          ? {
              ...result,
              unseen_changes: [...(result.unseen_changes || []), ...back].sort((a, b) =>
                a.detected_at.localeCompare(b.detected_at),
              ),
            }
          : result
      })
      const previous = String(revision++)
      response = {
        ok: true,
        restored: changes.length,
        previous_results_revision: previous,
        results_revision: String(revision),
      } satisfies ReleaseChangeRestore
    } else if (path === '/api/exclusions') {
      const rule = body as (typeof exclusionRequests)[number]
      exclusionRequests.push(rule)
      await exclusionHeld
      if (failExclusion) {
        res.statusCode = 503
        response = { error: 'Fixture rules unavailable' }
      } else {
        assert.ok(fixtureResults, 'Rules are set on fixture results')
        const kind = rule.excluded ? { ignore_kind: rule.kind ?? 'always' } : {}
        fixtureResults = served(fixtureResults).map(result =>
          result.library_key === rule.library_key && (result.season || 0) === (rule.season || 0)
            ? {
                ...withoutKind(result),
                ...(rule.part ? {} : { excluded: rule.excluded, ...kind }),
                parts: result.parts!.map(part =>
                  part.label === rule.part ? { ...withoutKind(part), ignored: rule.excluded, ...kind } : part,
                ),
              }
            : result,
        )
        const previous = String(revision++)
        response = {
          ok: true,
          excluded: rule.excluded,
          previous_results_revision: previous,
          results_revision: String(revision),
        } satisfies IgnoreRuleChange
      }
    } else if (path === '/api/downloads') response = fixtureProgress()
    else if (path === '/api/logs') {
      if (logFailure) {
        res.statusCode = 503
        response = { error: 'Fixture log unavailable' }
      } else response = { lines: fixtureLogs, total: fixtureLogs.length, last_id: logLineId() }
    } else if (path === '/api/download_bulk/preflight') {
      const request = body as { selections: DownloadSelection[]; review?: ReviewKind }
      preflightRequests.push(request)
      if (preflightDelay) await pause(preflightDelay)
      if (
        (request.review !== 'single' && request.review !== 'bulk') ||
        (request.review === 'single' && request.selections.length !== 1)
      ) {
        res.statusCode = 400
        response = { error: `Fixture review without a valid kind: ${String(request.review)}` }
      } else if (request.selections.some(isStale)) {
        res.statusCode = 409
        response = { ok: false, error: 'A selected release changed. Re-open the review.' }
      } else if (preflightMode === 'failure') {
        res.statusCode = 503
        response = { error: 'Fixture storage unavailable' }
      } else response = preflightFor(request)
    } else if (path === '/api/usenet/availability') {
      const request = body as UsenetAvailabilityRequest
      availabilityRequests.push(request)
      if (request.selections.some(isStale)) {
        res.statusCode = 409
        response = { ok: false, error: 'A selected release changed. Re-open the review.' }
      } else {
        for (const row of request.verify || []) {
          const release = itemFor(row).releases[row.release]
          if (release.usenet_verified) release.usenet_state = release.usenet_verified
        }
        response = {
          ok: true,
          config_generation: availabilityGeneration,
          providers_enabled: { animetosho: config.animetosho_enabled, amenzb: config.amenzb_enabled },
          prowlarr_configured: false,
          sabnzbd_configured: Boolean(config.sabnzbd_url && config.sabnzbd_key_configured),
          results: request.selections.map((selection, index): UsenetAvailabilityResult => {
            if (availabilityOverride) return availabilityOverride(selection)
            const item = itemFor(selection)
            const release = item.releases[selection.release]
            const hash = release.info_hashes[0]
            const state: UsenetUnitState =
              availabilityMode === 'cached_missing'
                ? selection.release === 0
                  ? 'available'
                  : 'not_checked'
                : availabilityMode === 'mixed'
                  ? release.usenet_state || 'no_match'
                  : availabilityMode
            const match: Omit<UsenetHashAvailability, 'hash'> =
              state === 'available' && release.usenet_verified
                ? {
                    state,
                    provider: 'prowlarr',
                    entry_id: '7-fixture',
                    total_bytes: 1_400_000_000,
                    proof: 'near_exact',
                  }
                : state === 'available'
                  ? {
                      state: 'available',
                      provider: 'animetosho',
                      entry_id: String(100 + index),
                      title: `${item.title} complete season`,
                      total_bytes: 1_400_000_000,
                      files_known: true,
                      file_count: 12,
                      file_names: Array.from({ length: 12 }, (_, index) => `${String(index + 1).padStart(2, '0')}.mkv`),
                    }
                  : state === 'lookup_failed'
                    ? {
                        state,
                        error_code: 'timeout',
                        error: 'Fixture provider timed out',
                        providers_failed: ['animetosho'],
                      }
                    : { state }
            const checkedAt = state === 'not_checked' ? '' : availabilityCheckedAt
            const metadata = {
              checked_at: checkedAt,
              stale: checkedAt ? availabilityStale : false,
              refreshing: availabilityRefreshing,
              ...(availabilityRefreshError ? { refresh_error: availabilityRefreshError } : {}),
            }
            return {
              key: selection.key,
              release: selection.release,
              identity: canonicalIdentity(release),
              hashes: [
                { hash, ...match, checked_at: checkedAt, stale: metadata.stale, refreshing: metadata.refreshing },
              ],
              aggregate: match.state,
              ...(release.usenet_verified ? { search: 'prowlarr' } : {}),
              ...metadata,
            }
          }),
        } satisfies UsenetAvailabilityResponse
      }
      if (holdNextAvailability) {
        holdNextAvailability = false
        const deferred = Promise.withResolvers<void>()
        releaseAvailability = deferred.resolve
        await deferred.promise
      }
      if (availabilityDelay) await pause(availabilityDelay)
    } else if (path === '/api/download') {
      const submission = body as DownloadSubmission
      singleRequests.push(submission)
      const plan = preflightPlans.get(submission.plan_id)
      preflightPlans.delete(submission.plan_id)
      if (!plan || singleSendMode === 'expired') {
        res.statusCode = 410
        response = { ok: false, error: expiredPlanMessage }
      } else if (
        (plan.preflight.requires_whole_ack && !submission.acknowledge?.whole_source) ||
        (plan.preflight.requires_space_ack && !submission.acknowledge?.disk_space)
      ) {
        res.statusCode = 409
        response = { ok: false, error: 'Confirm the whole-source and disk-space acknowledgements before sending.' }
      } else if (plan.selections.some(isStale)) {
        res.statusCode = 409
        response = { ok: false, error: 'A selected release changed. Re-open the review.' }
      } else if (singleSendMode === 'transient') {
        res.statusCode = 502
        response = { ok: false, error: 'Fixture client temporarily unavailable' }
      } else {
        const selection = plan.selections[0]
        const sourceHash =
          itemFor(selection).releases[selection.release].info_hashes[0] ??
          (typeof selection.nzb === 'string' ? selection.nzb : 'private').padEnd(40, '0')
        const usenet = selection.protocol === 'usenet'
        const receipt: DownloadReceipt = {
          ok: singleSendMode !== 'unknown',
          record_id: `record-${sourceHash}`,
          native_id: usenet ? `SABnzbd_nzo_${sourceHash.slice(0, 8)}` : sourceHash,
          source_hash: sourceHash,
          protocol: usenet ? 'usenet' : 'torrent',
          client: usenet ? 'sabnzbd' : 'qbittorrent',
          category: usenet ? config.sabnzbd_sonarr_category : 'sonarr-anime',
          ...(singleSendMode === 'unknown'
            ? {
                acceptance_unknown: true,
                error: `${usenet ? 'SABnzbd' : 'qBittorrent'} was asked to start this download but did not confirm it.`,
              }
            : {}),
        }
        if (receipt.acceptance_unknown) res.statusCode = 502
        response = receipt
      }
    } else if (path === '/api/download-jobs' && req.method === 'POST') {
      const submission = body as DownloadSubmission
      const plan = preflightPlans.get(submission.plan_id)
      preflightPlans.delete(submission.plan_id)
      if (!plan) {
        res.statusCode = 410
        response = { ok: false, error: expiredPlanMessage }
      } else if (
        (plan.preflight.requires_whole_ack && !submission.acknowledge?.whole_source) ||
        (plan.preflight.requires_space_ack && !submission.acknowledge?.disk_space)
      ) {
        res.statusCode = 409
        response = { ok: false, error: 'Confirm the whole-source and disk-space acknowledgements before sending.' }
      } else if (plan.selections.some(isStale)) {
        res.statusCode = 409
        response = { ok: false, error: 'A selected release changed. Re-open the review.' }
      } else {
        const targets = plan.selections.map(selection => ({ ...selection }))
        bulkRequests.push({ ...submission, action: 'start', selections: targets })
        const id = `fixture-job-${bulkRequests.length}`
        bulkState = {
          id,
          ok: true,
          finished: false,
          pending: plan.preflight.units.map(jobUnit),
          added: [],
          existing: [],
          failures: [],
          targets,
        }
        const finish = async () => {
          if (holdBulk)
            await new Promise<void>(resolve => {
              finishBulk = resolve
            })
          const units = plan.preflight.units.map(jobUnit)
          const failures: DownloadUnitFailure[] = failBulk
            ? units.slice(0, 1).map(unit => ({ ...unit, code: 'client_error', error: 'Fixture metadata timeout' }))
            : []
          const sent = failures.length ? units.slice(1) : units
          bulkState = {
            ...bulkState,
            finished: true,
            pending: [],
            failures,
            ok: !failures.length || sent.length > 0,
            added: bulkOutcome === 'existing' ? [] : sent,
            existing: bulkOutcome === 'existing' ? sent : [],
          }
        }
        res.statusCode = 202
        response = { ok: true, job_id: id }
        void finish()
      }
    } else if (
      path === '/api/download-jobs' ||
      path === '/api/download-jobs/latest' ||
      path.startsWith('/api/download-jobs/')
    )
      response = bulkState
    else if (path === '/api/downloads/cancelable') {
      if (holdNextCancelable) {
        holdNextCancelable = false
        const deferred = Promise.withResolvers<void>()
        releaseCancelable = deferred.resolve
        await deferred.promise
      }
      cancelableAnswers += 1
      if (cancelableFailure) {
        res.statusCode = 502
        response = { ok: false, error: 'Fixture client unavailable' }
      } else response = { ok: true, items: cancelableDownloads } satisfies CancelableDownloads
    } else if (path === '/api/downloads/cancel') {
      const request = body as { record_ids: string[]; delete_files?: boolean }
      cancelRequests.push(request)
      assert.ok(Array.isArray(request.record_ids), 'UI cancellation must name the reviewed record IDs')
      const failed = request.record_ids.filter(id => unremovable.includes(id))
      const chosen = cancelableDownloads.filter(
        item => request.record_ids.includes(item.record_id) && !failed.includes(item.record_id),
      )
      cancelableDownloads = cancelableDownloads.filter(item => !chosen.includes(item))
      response = {
        ok: !failed.length,
        removed: chosen.map(item => ({ record_id: item.record_id, client: item.client })),
        failures: failed.map(id => ({
          record_id: id,
          client: 'qbittorrent',
          label: 'Fixture download',
          error: 'Fixture removal timeout',
        })),
      } satisfies DownloadCancelResult
    } else if (path === '/api/download_control') {
      const control = body as ControlRequest
      controlRequests.push(control)
      if (controlGate) await controlGate
      if (control.action === 'pause') progressMode = 'paused'
      if (control.action === 'resume') progressMode = 'downloading'
      if (control.action === 'remove') {
        if (progressOverrides) delete progressOverrides[control.record_id]
        else progressMode = 'absent'
      }
      const download =
        control.action === 'remove'
          ? undefined
          : progressOverrides
            ? progressOverrides[control.record_id]
            : progressMode === 'absent'
              ? undefined
              : progressFor()
      response = { ok: true, download: download ?? null } satisfies DownloadControlResult
    } else if (path === '/api/config/test') response = { ok: true, message: 'Fixture connection successful' }
    else if (path === '/api/prowlarr/coverage') {
      const trackers = (url.searchParams.get('trackers') || '').split(',').filter(Boolean)
      prowlarrCoverageRequests.push(trackers)
      if (prowlarrDown || prowlarrKey !== PROWLARR_KEY) {
        res.statusCode = 502
        response = { ok: false, error: prowlarrDown ? 'Could not reach Prowlarr' : 'Prowlarr returned HTTP 401' }
      } else response = { ok: true, coverage: { trackers, usenet: false } }
    } else if (path === '/api/prowlarr/search-status')
      response = { ok: true, status: { eligible_sources: 0, pending_sources: 0, usenet_indexers: 0 } }
    else if (path === '/api/arr/options') {
      optionRequests.push(body as (typeof optionRequests)[number])
      response = { ok: true, tags: ['fixture-anime', 'fixture-skip'], root_folders: ['/fixture/anime'] }
    } else if (path === '/api/arr-tags/remove') response = { ok: true, removed: 3 }
    else if (path === '/api/scan') {
      scanRequests.push(body)
      if (scanRefusal) {
        res.statusCode = 409
        response = { ok: false, error: scanRefusal }
      } else response = { ok: true }
    } else if (path === '/api/update-check')
      response = updateServer
        ? { ...updateServer.status, latest: updateServer.latest, url: null, install: { mode: 'in_app', reasons: [] } }
        : { current: '1.7.0', latest: null, url: null }
    else if (path === '/api/update/install' && updateServer) {
      const attempt = new URL(req.url!, base).searchParams.get('attempt')!
      updateServer.status = { ...updateServer.status, install_run: { attempt, state: 'installing' } }
      res.writeHead(504, { 'Content-Type': 'text/html' }).end('<h1>504 Gateway Time-out</h1>')
      return
    } else if (path === '/api/update/status' && updateServer) response = updateServer.status
    else if (path === '/api/download-space') response = { ok: true, locations: [] }
    else if (path === '/api/scanned-data')
      response = { results: 2, cache_entries: 1, last_run: null, cache_valid: true, results_valid: true }
    else if (path === '/api/history') {
      await historyHeld
      response = {
        scans:
          fixtureHistory ||
          ([
            {
              id: 'scan-1',
              run_at: '2026-10-02 12:00:00',
              trigger: 'manual',
              counts: { upgrade: 1 },
              changes: [
                {
                  key: example.key,
                  title: example.title,
                  arr: 'Sonarr',
                  season: 1,
                  type: 'upgrade',
                  from: 'best',
                  to: 'upgrade',
                  best_group: 'Example',
                },
              ],
            },
          ] satisfies ScanHistoryEntry[]),
      }
    } else if (path === '/api/anilist/search') response = { results: anilistSearchResults }
    else if (path === '/api/mapping-overrides') {
      const mapping = body as MappingOverrideRequest
      mappingRequests.push(mapping)
      if (mappingFailure) {
        res.statusCode = 500
        response = { error: 'Fixture match save failed. Try again.' }
      } else response = { ok: true, ...mapping }
    } else {
      res.statusCode = 404
      response = { error: 'Unknown fixture route: ' + path }
    }
    res.end(JSON.stringify(response))
    return
  }
  if (path.startsWith('/auth-art/')) signInArtRequests.push(path)
  if (path.startsWith('/fixture-art/')) {
    titleArtRequests.push(path)
    res.setHeader('Content-Type', 'image/svg+xml')
    res.end(
      '<svg xmlns="http://www.w3.org/2000/svg" width="230" height="345"><rect width="230" height="345" fill="#4a6a8a"/><circle cx="115" cy="140" r="70" fill="#e8a44a"/></svg>',
    )
    return
  }
  const file = resolve(root, path === '/' ? 'index.html' : path.slice(1))
  if (extname(file) === '.js') {
    const name = basename(file)
    loadOrder.push(name)
    if (heldScript && name.startsWith(heldScript.name + '-')) await heldScript.release
    if (missingScript && name.startsWith(missingScript + '-')) {
      res.writeHead(404)
      res.end()
      return
    }
  }
  if (relative(root, file).startsWith('..') || !existsSync(file)) {
    res.writeHead(404)
    res.end()
    return
  }
  res.setHeader(
    'Content-Type',
    {
      '.html': 'text/html',
      '.js': 'text/javascript',
      '.css': 'text/css',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
      '.webp': 'image/webp',
      '.woff2': 'font/woff2',
    }[extname(file)] || 'application/octet-stream',
  )
  res.setHeader('Content-Security-Policy', SECURITY_HEADERS['Content-Security-Policy'])
  res.end(readFileSync(file))
}
const server = createServer((req, res) => void handleRequest(req, res))
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
// Browsers count every loopback address as secure, but not a plain-HTTP host name, whatever address it maps to.
const plainHttpHost = 'seadex.test'
const plainHttpBase = base.replace('127.0.0.1', plainHttpHost)
const browser = spawn(
  browserPath,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints',
    '--password-store=basic',
    '--use-mock-keychain',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--disable-background-networking',
    '--disable-component-update',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    `--host-resolver-rules=MAP ${plainHttpHost} 127.0.0.1`,
    'about:blank',
  ],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
)
let browserStderr = ''
browser.stderr.setEncoding('utf8').on('data', chunk => {
  browserStderr = (browserStderr + chunk).slice(-16_384)
})
let browserProcessError: Error | undefined
browser.on('error', error => {
  browserProcessError = error
})
let ws: WebSocket | undefined
let sequence = 0
const pending = new Map<number, PendingCommand>()
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const send = <T = unknown>(method: string, params: object = {}) =>
  new Promise<T>((resolve, reject) => {
    const id = ++sequence
    const timeout = setTimeout(() => {
      pending.delete(id)
      reject(new Error('CDP timeout: ' + method))
    }, 15_000)
    pending.set(id, {
      resolve: value => {
        clearTimeout(timeout)
        resolve(value as T)
      },
      reject,
    })
    assert.ok(ws, 'Connected to the browser')
    ws.send(JSON.stringify({ id, method, params }))
  })
const evaluate = async <T = unknown>(expression: string) => {
  const response = await send<EvaluateResult>('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (response.exceptionDetails)
    throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text)
  return response.result.value as T
}
const browserClock = `(() => {
  const realSetTimeout = window.setTimeout.bind(window)
  const realClearTimeout = window.clearTimeout.bind(window)
  const realSetInterval = window.setInterval.bind(window)
  const realClearInterval = window.clearInterval.bind(window)
  const RealDate = window.Date
  let offset = 0
  let nextId = 1
  const timers = new Map()
  const now = () => RealDate.now() + offset

  function FakeDate(...args) {
    if (!(this instanceof FakeDate)) return new RealDate(now()).toString()
    if (args.length === 0) return new RealDate(now())
    return new RealDate(...args)
  }
  FakeDate.prototype = RealDate.prototype
  FakeDate.now = now
  FakeDate.parse = RealDate.parse
  FakeDate.UTC = RealDate.UTC
  Object.setPrototypeOf(FakeDate, RealDate)
  window.Date = FakeDate

  const invoke = entry => {
    try {
      if (typeof entry.fn === 'function') entry.fn(...entry.args)
      else (0, eval)(String(entry.fn))
    } catch (error) {
      realSetTimeout(() => { throw error }, 0)
    }
  }

  const scheduleReal = entry => {
    const remaining = Math.max(0, entry.due - now())
    entry.realId = realSetTimeout(() => {
      if (!timers.has(entry.id)) return
      if (entry.interval !== null) {
        entry.due = now() + entry.interval
        scheduleReal(entry)
      } else {
        timers.delete(entry.id)
      }
      invoke(entry)
    }, remaining)
  }

  window.setTimeout = (fn, delay = 0, ...args) => {
    const ms = Math.max(0, Number(delay) || 0)
    const entry = { id: nextId++, fn, args, due: now() + ms, interval: null, realId: 0 }
    timers.set(entry.id, entry)
    scheduleReal(entry)
    return entry.id
  }

  window.clearTimeout = id => {
    const entry = timers.get(id)
    if (!entry) return
    timers.delete(id)
    realClearTimeout(entry.realId)
  }

  window.setInterval = (fn, delay = 0, ...args) => {
    const ms = Math.max(1, Number(delay) || 0)
    const entry = { id: nextId++, fn, args, due: now() + ms, interval: ms, realId: 0 }
    timers.set(entry.id, entry)
    scheduleReal(entry)
    return entry.id
  }

  window.clearInterval = window.clearTimeout

  const yieldMacro = () => new Promise(resolve => realSetTimeout(resolve, 0))

  window.__seadexClock = {
    rawSetTimeout: realSetTimeout,
    rawClearTimeout: realClearTimeout,
    rawSetInterval: realSetInterval,
    rawClearInterval: realClearInterval,
    advance: async ms => {
      const target = now() + ms
      let steps = 0
      while (steps++ < 200) {
        let earliest = null
        for (const entry of timers.values()) {
          if (entry.due <= target && (!earliest || entry.due < earliest.due)) earliest = entry
        }
        if (!earliest) break
        if (earliest.due > now()) offset = earliest.due - RealDate.now()
        realClearTimeout(earliest.realId)
        if (earliest.interval !== null) {
          earliest.due += earliest.interval
          scheduleReal(earliest)
        } else {
          timers.delete(earliest.id)
        }
        invoke(earliest)
        await yieldMacro()
      }
      if (target > now()) offset = target - RealDate.now()
      for (const entry of timers.values()) {
        realClearTimeout(entry.realId)
        scheduleReal(entry)
      }
      await yieldMacro()
    },
  }
})()`
const flushTick = `new Promise(resolve => (window.__seadexClock?.rawSetTimeout ?? setTimeout)(resolve, 0))`
const oneFrame = `new Promise(resolve => requestAnimationFrame(() => resolve()))`
const nextFrames = `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`
const advanceClock = async (ms: number) => {
  await evaluate(`window.__seadexClock.advance(${ms})`)
  await evaluate(nextFrames)
}
const wait = async (expression: string) => {
  const deadline = performance.now() + 5_000
  const check = `document.readyState !== 'loading' && Boolean(${expression})`
  while (performance.now() < deadline) {
    const remaining = Math.max(25, Math.ceil(deadline - performance.now()))
    try {
      const matched = await evaluate<boolean>(
        `new Promise(resolve => {
          const check = () => { try { return ${check} } catch { return false } }
          if (check()) return resolve(true)
          const rawSetTimeout = window.__seadexClock?.rawSetTimeout ?? setTimeout
          const rawClearTimeout = window.__seadexClock?.rawClearTimeout ?? clearTimeout
          const rawSetInterval = window.__seadexClock?.rawSetInterval ?? setInterval
          const rawClearInterval = window.__seadexClock?.rawClearInterval ?? clearInterval
          let done = false
          const finish = ok => {
            if (done) return
            done = true
            rawClearInterval(poll)
            rawClearTimeout(timer)
            resolve(ok)
          }
          const poll = rawSetInterval(() => { if (check()) finish(true) }, 25)
          const timer = rawSetTimeout(() => finish(check()), ${remaining})
        })`,
      )
      if (matched) return
    } catch {
      /* A navigation can destroy the execution context mid-wait; retry on the new document. */
      await pause(15)
    }
  }
  throw new Error('UI did not reach expected state: ' + expression)
}
// Waiting on an element the page already shows can pass before the reload replaces the document, so wait for the new one.
// `before` runs in the page first, for example to change the hash the reload opens.
const reload = async (before = '') => {
  await evaluate(`${before}; window.__seadexBeforeReload = true; location.reload()`)
  for (let attempt = 0; attempt < 500; attempt++) {
    try {
      if (await evaluate(`document.readyState !== 'loading' && !window.__seadexBeforeReload`)) return
    } catch {
      /* Execution context resets while the document reloads. */
    }
    await pause(10)
  }
  throw new Error('UI did not finish reloading')
}
// Counts, in every page loaded from now on, the reads of a path. The app handles an answer before the page can be asked
// anything else, so once every read is answered its effect is there to check.
const countReads = async (path: string) => {
  const counts = `window.countedReads[${JSON.stringify(path)}]`
  const { identifier } = await send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const { fetch } = window
      const reads = { sent: 0, answered: 0 }
      window.countedReads = { ...window.countedReads, ${JSON.stringify(path)}: reads }
      window.fetch = async (...request) => {
        if (new URL(request[0], location.href).pathname !== ${JSON.stringify(path)}) return fetch(...request)
        reads.sent++
        const response = await fetch(...request)
        const json = response.json.bind(response)
        response.json = () => json().finally(() => reads.answered++)
        return response
      }
    })()`,
  })
  return {
    sent: `${counts}.sent`,
    allAnswered: `${counts}.answered === ${counts}.sent`,
    stop: () => send('Page.removeScriptToEvaluateOnNewDocument', { identifier }),
  }
}
const click = async (text: string) => {
  const findButton = `[...document.querySelectorAll('button, summary')].find(button => button.getClientRects().length && (button.textContent.trim() === ${JSON.stringify(text)} || button.matches('.library-view-toggle button') && button.getAttribute('aria-label') === ${JSON.stringify(text)}))`
  await wait(findButton)
  const found = await evaluate(
    `(() => { const button = ${findButton}; if (!button) return false; button.focus(); button.click(); return true })()`,
  )
  assert.ok(found, 'Visible button: ' + text)
  await evaluate(flushTick)
}
const clearPlan = async () => {
  await click('Clear plan')
  await wait(`document.querySelector('[aria-label="Upgrade plan scope"]')?.value === 'filtered'`)
  await click('Browse')
}
// A page may copy text only in answer to a real click, which `click` is not.
const press = async (selector: string) => {
  await wait(`document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`)
  const point = await evaluate<{ x: number; y: number }>(
    `(() => { const element = document.querySelector(${JSON.stringify(selector)}); element.scrollIntoView({ block: 'center', behavior: 'instant' }); const { x, y, width, height } = element.getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 } })()`,
  )
  for (const type of ['mousePressed', 'mouseReleased'])
    await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
}
const pastedText = async () => {
  await evaluate(`document.body.appendChild(document.createElement('textarea')).focus()`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', commands: ['paste'] })
  return evaluate<string>(`(() => { const field = document.activeElement; field.remove(); return field.value })()`)
}
const cancelButtonShown = `[...document.querySelectorAll('button')].some(button => button.getClientRects().length && button.textContent.trim() === 'Cancel downloads')`
const asked = (path: string) => apiRequests.filter(request => request.path === path)
const toldHidden = (hidden: boolean) =>
  `(() => { ${hidden ? "Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })" : 'delete document.hidden; delete document.visibilityState'}; document.dispatchEvent(new Event('visibilitychange')) })()`
const setPageHidden = (hidden: boolean) => evaluate(toldHidden(hidden))
// Hidden first, as a real tab is: a tab merely told that it is shown reads nothing more while a read is on its way.
const pollStatusNow = async () => {
  const before = apiRequests.length
  const answered = () => apiRequests.slice(before).some(request => request.path === '/api/status' && request.answered)
  await evaluate(`${toldHidden(true)}; ${toldHidden(false)}`)
  for (let attempt = 0; attempt < 500 && !answered(); attempt++) await pause(10)
  assert.ok(answered(), 'Showing the tab polls the status')
  await evaluate(nextFrames)
}
// React reports every commit to a DevTools hook, in production builds too; this one lists the components that rendered
// while a recording runs.
const renderRecorder = `(() => {
  const PERFORMED_WORK = 1
  const COMPOSITE = new Set([0, 1, 11, 14, 15])
  const HOST = 5
  const hostOf = fiber => {
    for (let node = fiber; node; node = node.child) if (node.tag === HOST) return node.stateNode
    for (let node = fiber.return; node; node = node.return) if (node.tag === HOST) return node.stateNode
    return null
  }
  // A library card's part that renders nothing, or renders outside the card (a dialog), still belongs to that card.
  const cardAbove = fiber => {
    for (let node = fiber; node; node = node.return) {
      let child = node.child
      while (child && child.tag !== HOST) child = child.child
      if (child?.stateNode.matches?.('article[data-library-key]')) return child.stateNode
    }
    return null
  }
  const describe = fiber => {
    const element = hostOf(fiber)
    if (!element) return 'detached'
    if (element.closest('.connection-status')) return 'timestamp'
    const reviewRow = element.closest('[data-review-row]')
    if (reviewRow) return 'review-row ' + reviewRow.dataset.reviewRow
    const card = element.closest('article[data-library-key]') || cardAbove(fiber)
    if (card) return 'card ' + card.dataset.libraryKey
    const historyScan = element.closest('[data-history-scan]')
    if (historyScan) return 'scan ' + historyScan.dataset.historyScan
    // A part of a settings panel that follows the draft's unsaved changes, apart from the panel around it.
    if (element.closest('[data-follows-draft]')) return 'draft-state'
    const settingsPanel = element.closest('[data-settings-tab]')
    if (settingsPanel) return 'settings-panel ' + settingsPanel.dataset.settingsTab
    const className = typeof element.className === 'string' ? element.className.trim().split(/\\s+/)[0] : ''
    return element.tagName.toLowerCase() + (className ? '.' + className : '')
  }
  const visit = (fiber, renders) => {
    for (let node = fiber; node; node = node.sibling) {
      if (COMPOSITE.has(node.tag) && node.flags & PERFORMED_WORK) renders.push(describe(node))
      // A subtree React left alone in this commit keeps its children; it rendered nothing.
      if (!node.alternate || node.alternate.child !== node.child) visit(node.child, renders)
    }
  }
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject: () => 1,
    checkDCE() {},
    onScheduleFiberRoot() {},
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onCommitFiberRoot(_renderer, root) {
      if (window.__seadexRenders) visit(root.current.child, window.__seadexRenders)
    },
  }
})()`
const recordRenders = async (during: () => Promise<void>) => {
  await evaluate(`window.__seadexRenders = []`)
  await during()
  return evaluate<string[]>(
    `(() => { const renders = window.__seadexRenders; window.__seadexRenders = null; return renders })()`,
  )
}
// A read already on its way may have been answered before the change, so the tab is told again until a later read is
// answered.
const refreshDownloadProgress = async () => {
  const before = apiRequests.length
  const answered = () =>
    apiRequests.slice(before).some(request => request.path === '/api/downloads' && request.answered)
  for (let attempt = 0; attempt < 5 && !answered(); attempt++) {
    await evaluate(`document.dispatchEvent(new Event('visibilitychange'))`)
    for (let wait = 0; wait < 50 && !answered(); wait++) await pause(10)
  }
  assert.ok(answered(), 'Showing the tab reads the download progress')
  await evaluate(nextFrames)
}
const openSettingsTab = async (label: string) => {
  const found = await evaluate(
    `(() => { const tab = [...document.querySelectorAll('[role=tab]')].find(tab => tab.getClientRects().length && tab.textContent.trim() === ${JSON.stringify(label)}); if (!tab) return false; tab.focus(); tab.click(); return true })()`,
  )
  assert.ok(found, 'Visible settings tab: ' + label)
  await evaluate(flushTick)
}
const fill = async (selector: string, value: string) => {
  await wait(`document.querySelector(${JSON.stringify(selector)})`)
  await evaluate(
    `(() => { const input = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); })()`,
  )
}
const select = async (selector: string, value: string) => {
  await wait(`document.querySelector(${JSON.stringify(selector)})`)
  await evaluate(
    `(() => { const input = document.querySelector(${JSON.stringify(selector)}); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('change', { bubbles: true })); })()`,
  )
}
const chooseViewOption = async (selector: string, value: string) => {
  const trigger = `document.querySelector('.toolbar-view > button')`
  await wait(trigger)
  await evaluate(`${trigger}.getAttribute('aria-expanded') === 'true' || ${trigger}.click()`)
  await wait(`document.querySelector(${JSON.stringify(selector)})`)
  await select(selector, value)
  await evaluate(`${trigger}.click()`)
  await wait(`!document.querySelector(${JSON.stringify(selector)})`)
}
const keyCodes: Record<string, number> = { Tab: 9, Enter: 13, Escape: 27, ArrowLeft: 37, ArrowRight: 39 }
const key = async (key: string) => {
  const keyCode = keyCodes[key] ?? 27
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key,
    code: key,
    windowsVirtualKeyCode: keyCode,
    text: key === 'Enter' ? '\r' : undefined,
  })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: keyCode })
  await evaluate(flushTick)
}
const capture = async (name: string) => {
  if (!process.env.SCREENSHOT_DIR || (process.env.SCREENSHOT_FILTER && !name.startsWith(process.env.SCREENSHOT_FILTER)))
    return
  await pause(250)
  mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true })
  const screenshot = await send<{ data: string }>('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(process.env.SCREENSHOT_DIR, name + '.png'), Buffer.from(screenshot.data, 'base64'))
}

try {
  const portFile = join(profile, 'DevToolsActivePort')
  const startupTimeoutMs = 30_000
  const startupDeadline = performance.now() + startupTimeoutMs
  while (true) {
    if (browserProcessError) throw new Error('Could not launch the browser', { cause: browserProcessError })
    if (browser.exitCode !== null || browser.signalCode !== null) {
      const status = browser.signalCode ? `signal ${browser.signalCode}` : `exit code ${browser.exitCode}`
      throw new Error(`Browser exited before creating DevToolsActivePort (${status})`)
    }
    if (existsSync(portFile)) break
    if (performance.now() >= startupDeadline)
      throw new Error(
        `Timed out after ${startupTimeoutMs / 1000}s waiting for the browser to create DevToolsActivePort`,
      )
    await pause(20)
  }
  const port = readFileSync(portFile, 'utf8').split('\n')[0].trim()
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json()) as {
    url: string
    webSocketDebuggerUrl: string
  }
  ws = new WebSocket(target.webSocketDebuggerUrl)
  await once(ws, 'open')
  ws.addEventListener('message', event => {
    const message = JSON.parse(String(event.data)) as {
      id?: number
      result?: unknown
      error?: { message: string }
      method?: string
      params?: { exceptionDetails: { text: string; exception?: { description?: string } } }
    }
    if (message.id) {
      const request = pending.get(message.id)
      if (!request) return
      pending.delete(message.id)
      if (message.error) request.reject(new Error(message.error.message))
      else request.resolve(message.result)
    } else if (message.method === 'Runtime.exceptionThrown' && message.params)
      errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text)
  })
  const openTab = async (url: string) => {
    const { webSocketDebuggerUrl } = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as {
      webSocketDebuggerUrl: string
    }
    const browserSocket = new WebSocket(webSocketDebuggerUrl)
    await once(browserSocket, 'open')
    const created = new Promise<{ targetId: string }>(resolve =>
      browserSocket.addEventListener('message', event => {
        const message = JSON.parse(String(event.data)) as { id?: number; result?: { targetId: string } }
        if (message.id === 1 && message.result) resolve(message.result)
      }),
    )
    browserSocket.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url, newWindow: true } }))
    const tab = { id: (await created).targetId }
    browserSocket.close()
    const socket = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${tab.id}`)
    await once(socket, 'open')
    const answers = new Map<number, (value: unknown) => void>()
    let asked = 0
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: EvaluateResult }
      if (message.id) answers.get(message.id)?.(message.result?.result?.value)
    })
    const evaluateInTab = (expression: string) =>
      new Promise<unknown>(resolve => {
        const id = ++asked
        answers.set(id, resolve)
        socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }))
      })
    return {
      wait: async (expression: string) => {
        for (let attempt = 0; attempt < 100; attempt++) {
          if (await evaluateInTab(`document.readyState !== 'loading' && Boolean(${expression})`)) return
          await pause(50)
        }
        throw new Error('The other tab did not reach expected state: ' + expression)
      },
      close: async () => {
        socket.close()
        await fetch(`http://127.0.0.1:${port}/json/close/${tab.id}`)
      },
    }
  }
  console.log('Connected to browser target: ' + target.url)
  console.log('Browser: ' + (await send<{ product: string }>('Browser.getVersion')).product)
  await send('Runtime.enable')
  await send('Page.enable')
  await send('Page.bringToFront')
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `addEventListener('securitypolicyviolation', event => setTimeout(() => { throw new Error('Content Security Policy blocked ' + event.blockedURI) }))`,
  })
  await send('Page.addScriptToEvaluateOnNewDocument', { source: browserClock })
  await send('Page.addScriptToEvaluateOnNewDocument', { source: renderRecorder })
  const navigation = await send<{ errorText?: string }>('Page.navigate', { url: base })
  if (navigation.errorText) throw new Error(navigation.errorText)
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
  await wait(
    `document.querySelector('h1')?.textContent === 'Anime library' && document.body.textContent.includes('Unmatched anime')`,
  )

  if (runsPart(1)) {
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll(${JSON.stringify(`[title="SeaDex Companion ${appVersion}"]`)})].some(element => element.textContent.trim() === ${JSON.stringify(appVersion)})`,
      ),
      `The app displays version ${appVersion}`,
    )
    assert.ok(await evaluate(`document.body.textContent.includes('Match needs review')`))
    assert.equal(await evaluate(`document.querySelectorAll('[aria-label="Library results"] article').length`), 2)
    assert.ok(
      await evaluate(
        `document.querySelector('[aria-label="Library view"] [aria-pressed=true]').textContent === 'Browse' && !document.querySelector('[aria-label="Library results"] table')`,
      ),
      'Library opens in Browse mode',
    )
    await capture('library-cards')
    console.log('PASS card library and distinct match status')

    const assets = await evaluate<{
      preloads: string[]
      fontRequests: string[]
      fontFaces: { weight: string; status: string }[]
      images: { src: string; loaded: boolean }[]
      favicon: { bytes: number; width: number; height: number }
    }>(`(async () => {
      await document.fonts.ready
      const favicon = await (await fetch(document.querySelector('link[rel="icon"]').href)).blob()
      const bitmap = await createImageBitmap(favicon)
      return {
        preloads: [...document.querySelectorAll('link[rel="preload"][as="font"]')].map(link => link.getAttribute('href') + ' ' + link.type + ' ' + link.crossOrigin),
        fontRequests: performance.getEntriesByType('resource').map(entry => new URL(entry.name).pathname).filter(path => /\\.(woff2?|ttf|otf)$/.test(path)),
        fontFaces: [...document.fonts].filter(face => face.family === 'Manrope').map(({ weight, status }) => ({ weight, status })),
        images: [...document.images].filter(image => new URL(image.src).origin === location.origin).map(image => ({ src: new URL(image.src).pathname, loaded: image.complete && image.naturalWidth > 0 })),
        favicon: { bytes: favicon.size, width: bitmap.width, height: bitmap.height },
      }
    })()`)
    assert.equal(assets.preloads.length, 1, 'The entry page preloads one font')
    assert.match(assets.preloads[0], /^\/assets\/manrope-variable-[\w-]+\.woff2 font\/woff2 anonymous$/)
    assert.deepEqual(
      assets.fontRequests,
      [assets.preloads[0].split(' ')[0]],
      'The preloaded WOFF2 font is the only font fetched',
    )
    assert.deepEqual(assets.fontFaces, [{ weight: '200 800', status: 'loaded' }], 'Manrope keeps its full weight range')
    const brandImages = assets.images.filter(image => !image.src.startsWith('/favicon'))
    assert.ok(brandImages.length > 0, 'The library shows brand icons')
    for (const image of brandImages) {
      assert.match(image.src, /^\/assets\/[\w-]+-[\w-]{8,}\.(svg|png)$/, 'Brand icons carry content-hashed names')
      assert.ok(image.loaded, image.src + ' loads')
    }
    assert.ok(assets.favicon.bytes <= 10 * 1024, `The favicon is compact (${assets.favicon.bytes} bytes)`)
    assert.ok(
      assets.favicon.width >= 64 && assets.favicon.width === assets.favicon.height,
      'The favicon is a square of 64px or more',
    )
    console.log('PASS compact favicon, one preloaded WOFF2 font, content-hashed brand icons, and the app CSP')

    await click('Compare')
    await wait(`document.querySelector('.library-comparison h3')?.textContent === 'Unmatched anime'`)
    await wait(`document.querySelector('.season-comparison .details-review-prompt button')`)
    assert.ok(await evaluate(`!document.querySelector('.library-comparison dl')`), 'No estimate for an uncertain match')
    await evaluate(
      `document.querySelector('.comparison-titles [aria-pressed=true]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`,
    )
    await wait(`document.querySelectorAll('.season-comparison .release-row').length === 2`)
    assert.ok(
      await evaluate(`(() => {
        const row = document.querySelector('.season-comparison [data-recommended]')?.closest('.release-row')
        return row?.querySelector('.release-suggestion, .release-target') &&
          row.querySelector('.release-kind').textContent === 'SeaDex best' &&
          row.querySelector('.release-metadata').innerText.includes('1080p · Nyaa')
      })()`),
      'The suggested action identifies its release group, SeaDex rating and source',
    )
    assert.ok(
      await evaluate(`document.querySelector('[aria-label="Release comparison"]').textContent.includes('Old group')`),
    )
    await capture('library-compare')
    await send('Emulation.setDeviceMetricsOverride', { width: 2560, height: 1400, deviceScaleFactor: 1, mobile: false })
    await wait(`document.querySelector('.comparison-held')?.getClientRects().length`)
    assert.ok(
      await evaluate(`(() => {
        const bounds = selector => document.querySelector(selector).getBoundingClientRect()
        const list = document.querySelector('.season-comparison')
        return bounds('.library-results').right - bounds('.library-comparison').right < 2 &&
          bounds('.library-card-body').right <= bounds('.season-comparison').left + 1 &&
          bounds('.release-identity').right <= bounds('.release-decision').left &&
          list.querySelectorAll('.release-row').length === 2 && list.innerText.includes('Alternative') &&
          list.querySelector('.release-download-button') && !document.querySelector('dialog[open]')
      })()`),
      'Wide Compare uses the full results width for seasons and all listed releases',
    )
    await capture('library-wide-compare')
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await wait(`!document.querySelector('.comparison-held')?.getClientRects().length`)
    await evaluate(`document.querySelector('.library-comparison .anime-details-links button').click()`)
    await wait(`document.querySelector('dialog[open] input')`)
    await key('Escape')
    await wait(`!document.querySelector('dialog[open]') && document.querySelector('.season-comparison .release-row')`)
    await fill('input[type=search]', 'Example')
    await wait(`document.querySelectorAll('.comparison-titles button').length === 1`)
    await click('Browse')
    await wait(`document.querySelectorAll('.library-grid article').length === 1`)
    assert.equal(await evaluate(`document.querySelector('input[type=search]').value`), 'Example')
    await fill('input[type=search]', '')
    await wait(`document.querySelectorAll('.library-grid article').length === 2`)
    await evaluate(`document.querySelector('.library-grid article h3').click()`)
    await evaluate(nextFrames)
    assert.ok(
      await evaluate(
        `!document.querySelector('.library-grid h3 button') && document.querySelectorAll('.library-grid article').length === 2`,
      ),
      'Title clicks keep the library in Browse',
    )
    await click('Compare')
    await wait(`document.querySelector('.library-comparison h3')?.textContent === 'Example anime'`)
    await reload()
    await wait(`document.querySelector('.library-comparison')`)
    await click('Browse')
    console.log('PASS library view persists and switching preserves filters')

    const configBeforeStartup = config
    config = { ...config, prowlarr_enabled: true, prowlarr_url: 'http://prowlarr.local', prowlarr_key_configured: true }
    fixtureResults = [
      {
        ...example,
        releases: [
          ...example.releases,
          {
            ...release('Private group', 'e'),
            tracker: 'AB',
            torrent_available: false,
            info_hashes: [],
            torrent_files: [],
            private_sources: [{ id: 'files:' + 'e'.repeat(40), files: [{ name: '01.mkv', length: 200 }] }],
          },
        ],
      },
    ]
    for (const held of ['status', 'results'] as const) {
      let answer!: () => void
      const gate = new Promise<void>(resolve => {
        answer = resolve
      })
      if (held === 'status') statusHeld = gate
      else resultsHeld = gate
      apiRequests.length = 0
      prowlarrCoverageRequests.length = 0
      await reload()
      if (held === 'status') {
        for (let attempt = 0; attempt < 150 && !asked('/api/results').length; attempt++) await pause(20)
        assert.equal(asked('/api/results').length, 1, 'Startup asks for the results without waiting for the status')
        assert.ok(!asked('/api/status')[0]?.answered, 'The status was still unanswered when the results were asked for')
      } else {
        for (let attempt = 0; attempt < 150 && !asked('/api/status')[0]?.answered; attempt++) await pause(20)
        assert.ok(asked('/api/status')[0]?.answered, 'The status answers while the results are held')
        await pause(300)
      }
      answer()
      statusHeld = resultsHeld = null
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 1`)
      for (let attempt = 0; attempt < 100 && !prowlarrCoverageRequests.length; attempt++) await pause(20)
      await advanceClock(500)
      assert.equal(asked('/api/status').length, 1, `One status read at startup (${held} held)`)
      assert.equal(asked('/api/results').length, 1, `The first status poll does not ask again (${held} held)`)
      assert.equal(asked('/api/downloads').length, 1, `One download-progress read at startup (${held} held)`)
      assert.deepEqual(
        prowlarrCoverageRequests,
        [['AB']],
        `One Prowlarr coverage read, for the trackers the results name (${held} held)`,
      )
    }
    console.log('PASS startup reads results alongside the status, and progress and coverage once each')

    const privateRow = `[...document.querySelectorAll('dialog[open] .release-row')].find(row => row.textContent.includes('Private group'))`
    const privateDownload = `${privateRow}?.querySelector('button[title^="Find this release on AB through Prowlarr"]')`
    const openPrivateRelease = async () => {
      await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
      await evaluate(`document.querySelector('button[aria-label="Details for Example anime"]').click()`)
      await wait(privateRow)
    }
    const coverage = await countReads('/api/prowlarr/coverage')
    const coverageReadsWhenShown = () =>
      evaluate<number>(
        `(() => { const before = ${coverage.sent}; document.dispatchEvent(new Event('visibilitychange')); return ${coverage.sent} - before })()`,
      )
    const startWithoutProwlarr = async () => {
      await reload()
      await openPrivateRelease()
      await wait(`${coverage.sent} > 0 && ${coverage.allAnswered}`)
      assert.ok(
        await evaluate(`!${privateDownload} && ${privateRow}.textContent.includes('Manual download only')`),
        'A private-tracker release has no Download button until Prowlarr answers',
      )
      await evaluate(`window.__sincePageLoad = true`)
    }
    prowlarrKey = 'wrong'
    await startWithoutProwlarr()
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    await click('Configuration')
    await wait(`document.querySelector('.settings-tab-indicator')`)
    await openSettingsTab('Downloads')
    await fill('input[name=prowlarr_key]', PROWLARR_KEY)
    await click('Save configuration')
    for (let attempt = 0; attempt < 100 && prowlarrKey !== PROWLARR_KEY; attempt++) await pause(20)
    await click('Library')
    await openPrivateRelease()
    await wait(privateDownload)
    assert.ok(await evaluate(`window.__sincePageLoad`), 'Saving the right key needs no reload')
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    console.log('PASS saving the right Prowlarr key brings back private-tracker downloads without a reload')

    prowlarrDown = true
    await startWithoutProwlarr()
    prowlarrDown = false
    assert.equal(await coverageReadsWhenShown(), 1, 'A retry waits for Prowlarr to answer')
    await wait(privateDownload)
    assert.ok(await evaluate(`window.__sincePageLoad`), 'The end of an outage needs no reload')
    const coverageReads = await evaluate<number>(coverage.sent)
    const secondRelease = { ...last(fixtureResults[0].releases), releaseGroup: 'Second upload' }
    fixtureResults = [{ ...fixtureResults[0], releases: [...fixtureResults[0].releases, secondRelease] }]
    revision++
    await pollStatusNow()
    await wait(`document.querySelector('dialog[open]').textContent.includes('Second upload')`)
    await evaluate(nextFrames)
    assert.equal(
      await evaluate(coverage.sent),
      coverageReads,
      'New results on the same trackers do not ask Prowlarr again',
    )
    console.log('PASS private-tracker downloads come back once a Prowlarr outage is over, asked once')

    prowlarrDown = true
    await startWithoutProwlarr()
    assert.equal(await coverageReadsWhenShown(), 1, 'An outage keeps a retry waiting')
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    await click('Configuration')
    await openSettingsTab('Downloads')
    await evaluate(
      `[...document.querySelectorAll('[role=switch]')].find(element => document.getElementById(element.getAttribute('aria-labelledby'))?.textContent === 'Find private-tracker releases through Prowlarr').click()`,
    )
    await click('Save configuration')
    await wait(`document.body.textContent.includes('All configuration changes saved')`)
    assert.equal(config.prowlarr_enabled, false, 'Prowlarr is switched off')
    await wait(coverage.allAnswered)
    await evaluate(nextFrames)
    assert.equal(await coverageReadsWhenShown(), 0, 'Switching Prowlarr off ends the retries')
    config = { ...config, prowlarr_enabled: true }
    await evaluate(`history.replaceState(null, '', '/')`)
    await startWithoutProwlarr()
    assert.equal(await coverageReadsWhenShown(), 1, 'An outage keeps a retry waiting')
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    await evaluate(
      `[...document.querySelectorAll('button[aria-label="Log out"]')].find(button => button.getClientRects().length).click()`,
    )
    await wait(`document.querySelector('dialog[open]')?.textContent.includes('Log out?')`)
    await click('Log out')
    await wait(`document.querySelector('input[name=password]')`)
    await wait(coverage.allAnswered)
    await evaluate(nextFrames)
    assert.equal(await coverageReadsWhenShown(), 0, 'Signing out ends the retries')
    await coverage.stop()
    authMode = 'authenticated'
    prowlarrDown = false
    console.log('PASS switching Prowlarr off or signing out ends the Prowlarr coverage retries')

    config = configBeforeStartup
    fixtureResults = null
    await reload()
    await wait(`document.body.textContent.includes('Unmatched anime')`)

    const deferredChunks = [
      'AuthPage',
      'HistoryTab',
      'ConfigTab',
      'LogTab',
      'UpgradePlan',
      'BulkCancelDialog',
      'DetailsSeason',
      'MappingDialog',
      'UpdateDialog',
    ]
    const builtScripts = readdirSync(join(root, 'assets'))
    for (const name of deferredChunks)
      assert.ok(
        builtScripts.some(file => file.startsWith(name + '-') && file.endsWith('.js')),
        `${name} is built as its own chunk`,
      )
    const requestedChunks = () => deferredChunks.filter(name => loadOrder.some(entry => entry.startsWith(name + '-')))
    const chunkRequested = async (name: string) => {
      for (let attempt = 0; attempt < 100 && !requestedChunks().includes(name); attempt++) await pause(20)
      return requestedChunks().includes(name)
    }
    const pointAt = async (selector: string) => {
      const point = await evaluate<{ x: number; y: number }>(
        `(() => { const target = document.querySelector(${JSON.stringify(selector)}); target.scrollIntoView({ block: 'center' }); const box = target.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 } })()`,
      )
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    }
    const { identifier: idleControl } = await send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.idleCallbacks = []; window.requestIdleCallback = callback => window.idleCallbacks.push(callback); window.cancelIdleCallback = id => { window.idleCallbacks[id - 1] = null }; window.runIdleCallbacks = () => { for (const callback of window.idleCallbacks.splice(0)) callback?.({ didTimeout: false, timeRemaining: () => 50 }) }`,
    })
    await evaluate(`history.replaceState(null, '', '/')`)
    await reload()
    await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 2`)
    await pause(300)
    let releaseResults = () => {}
    resultsHeld = new Promise<void>(resolve => {
      releaseResults = resolve
    })
    loadOrder.length = 0
    await reload()
    await wait(`document.querySelector('[aria-label="Primary navigation"]')`)
    await pause(300)
    assert.deepEqual(requestedChunks(), [], 'No deferred chunk loads alongside the boot requests')
    await evaluate(`document.querySelector('[aria-label="Primary navigation"] [aria-label="Scan history"]').focus()`)
    assert.ok(await chunkRequested('HistoryTab'), 'Focusing a navigation button fetches its page')
    await pointAt('[aria-label="Primary navigation"] [aria-label="Configuration"]')
    assert.ok(await chunkRequested('ConfigTab'), 'Hovering a navigation button fetches its page')
    assert.ok(!loadOrder.includes('results'), 'The pages were fetched while the results were still loading')
    assert.deepEqual(requestedChunks(), ['HistoryTab', 'ConfigTab'], 'Only the pages pointed at were fetched')
    releaseResults()
    resultsHeld = null
    await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 2`)
    await pause(300)
    assert.deepEqual(requestedChunks(), ['HistoryTab', 'ConfigTab'], 'Nothing else loads before idle time')
    await pointAt('[aria-label="Details for Example anime"]')
    assert.ok(await chunkRequested('DetailsSeason'), 'Hovering the details button fetches the release details')
    await evaluate(
      `[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Upgrade plan').focus()`,
    )
    assert.ok(await chunkRequested('UpgradePlan'), 'Focusing Upgrade plan fetches its page')
    assert.ok(!requestedChunks().includes('LogTab'), 'The log page waits for idle time')
    await evaluate(`window.runIdleCallbacks()`)
    for (const name of ['LogTab', 'BulkCancelDialog', 'MappingDialog'])
      assert.ok(await chunkRequested(name), `${name} loads in idle time after the results`)
    assert.ok(!requestedChunks().includes('AuthPage'), 'A signed-in visit never loads the sign-in screen')
    console.log('PASS deferred pages and dialogs load on intent or in idle time after the results')

    let releaseHistory = () => {}
    heldScript = {
      name: 'HistoryTab',
      release: new Promise<void>(resolve => {
        releaseHistory = resolve
      }),
    }
    await evaluate(`history.replaceState(null, '', '/#history')`)
    await reload()
    await wait(
      `document.querySelector('[aria-label="Primary navigation"] [aria-label="Scan history"]')?.getAttribute('aria-current') === 'page' && [...document.querySelectorAll('main [role=status]')].some(status => status.textContent === 'Loading…')`,
    )
    releaseHistory()
    heldScript = null
    await wait(
      `[...document.querySelectorAll('h1')].some(heading => heading.getClientRects().length && heading.textContent === 'Scan history')`,
    )
    console.log('PASS a deep-linked page loads alongside the shell')

    missingScript = 'UpgradePlan'
    await evaluate(`history.replaceState(null, '', '/')`)
    await reload()
    await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 2`)
    await click('Upgrade plan')
    await wait(
      `document.body.textContent.includes('could not be loaded. Reload to get the current version') && [...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Reload')`,
    )
    assert.ok(
      await evaluate(`document.querySelector('.library-grid') && !document.querySelector('.upgrade-plan')`),
      'The library returns if its plan cannot load',
    )
    missingScript = 'LogTab'
    await evaluate(`document.querySelector('[aria-label="Primary navigation"] [aria-label="Server log"]').click()`)
    await wait(
      `document.body.textContent.includes('could not be loaded. Reload to get the current version') && [...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Reload page')`,
    )
    missingScript = ''
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: idleControl })
    await evaluate(`history.replaceState(null, '', '/')`)
    await reload()
    await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 2`)
    console.log('PASS a page or dialog that cannot be loaded says how to recover')

    const chrome = () =>
      evaluate<{ sidebar: boolean; resizer: boolean; header: boolean; navigation: boolean; connection: boolean }>(
        `({ sidebar: Boolean(document.querySelector('aside.sidebar')), resizer: Boolean(document.querySelector('[aria-label="Resize sidebar"]')), header: Boolean(document.querySelector('header.mobile-header')), navigation: Boolean(document.querySelector('nav.mobile-navigation')), connection: Boolean(document.querySelector('.connection-status')) })`,
      )
    const surface = (selector: string) =>
      evaluate<{ blur: string; alpha: number } | null>(
        `(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) return null; const style = getComputedStyle(element); const alpha = style.backgroundColor.match(/[\\/,]\\s*([\\d.]+)\\)$/); return { blur: style.backdropFilter, alpha: alpha ? Number(alpha[1]) : 1 } })()`,
      )
    const progressBar = async () => {
      await evaluate(`document.getAnimations().forEach(animation => animation.finish())`)
      await evaluate(oneFrame)
      return evaluate<{ now: number; ratio: number; width: string; transition: string } | null>(
        `(() => { const bar = [...document.querySelectorAll('[role=progressbar][aria-label^="Download progress"]')].find(bar => bar.getClientRects().length); const fill = bar?.firstElementChild; if (!bar || !fill) return null; return { now: Number(bar.getAttribute('aria-valuenow')), ratio: fill.getBoundingClientRect().width / bar.getBoundingClientRect().width, width: fill.style.width, transition: getComputedStyle(fill).transitionProperty } })()`,
      )
    }
    const assertProgressBar = async (viewport: string) => {
      const bar = await progressBar()
      assert.ok(bar, `A download progress bar shows on ${viewport}`)
      assert.equal(bar.now, 50, `The ${viewport} download announces its progress`)
      assert.ok(Math.abs(bar.ratio - 0.5) < 0.01, `The ${viewport} progress fill covers half the track (${bar.ratio})`)
      assert.equal(bar.width, '', `The ${viewport} progress fill keeps its full width and scales instead`)
      assert.ok(!/\bwidth\b|\ball\b/.test(bar.transition), `The ${viewport} progress fill animates on the compositor`)
    }
    const toastText = 'SeaDex Companion was updated to v9.9.9'
    const toastSelector = '[aria-live="polite"] > [role=status]'

    await reload(`sessionStorage.setItem('seadex:updated-to', '9.9.9')`)
    await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 2`)
    await wait(
      `document.querySelector(${JSON.stringify(toastSelector)})?.textContent.includes(${JSON.stringify(toastText)})`,
    )
    assert.deepEqual(
      await chrome(),
      { sidebar: true, resizer: true, header: false, navigation: false, connection: false },
      'Desktop mounts the sidebar and resizer, and no mobile chrome',
    )
    assert.ok(
      await evaluate(`Boolean(document.querySelector('.sidebar-selection')?.style.height)`),
      'The desktop selection marker is placed on the current page',
    )
    const desktopToast = await surface(toastSelector)
    assert.equal(desktopToast?.blur, 'none', 'Desktop toasts have no backdrop blur')
    assert.ok(desktopToast.alpha >= 0.9, 'Desktop toasts stay near-opaque')
    await assertProgressBar('desktop')

    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await wait(`document.querySelector('header.mobile-header') && !document.querySelector('aside.sidebar')`)
    assert.deepEqual(
      await chrome(),
      { sidebar: false, resizer: false, header: true, navigation: true, connection: true },
      'Mobile mounts the header, bottom navigation and connection status, and no sidebar',
    )
    await wait(`document.documentElement.style.getPropertyValue('--mobile-header-height')`)
    for (const [name, selector] of [
      ['header', 'header.mobile-header'],
      ['bottom navigation', 'nav.mobile-navigation'],
      ['toast', toastSelector],
    ]) {
      const style = await surface(selector)
      assert.equal(style?.blur, 'none', `The mobile ${name} has no backdrop blur`)
      assert.ok(style.alpha >= 0.9, `The mobile ${name} stays near-opaque`)
    }
    await assertProgressBar('mobile')
    await capture('library-chrome-mobile')
    await evaluate(`document.querySelectorAll('[aria-label="Dismiss notification"]').forEach(button => button.click())`)

    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await wait(`document.querySelector('aside.sidebar') && !document.querySelector('header.mobile-header')`)
    assert.deepEqual(
      await chrome(),
      { sidebar: true, resizer: true, header: false, navigation: false, connection: false },
      'Returning to desktop unmounts the mobile chrome again',
    )
    assert.ok(
      await evaluate(`Boolean(document.querySelector('.sidebar-selection')?.style.height)`),
      'The remounted selection marker is placed on the current page',
    )
    assert.equal(
      await evaluate(`document.documentElement.style.getPropertyValue('--mobile-header-height')`),
      '',
      'Desktop reserves no mobile chrome space',
    )

    await click('Details')
    await wait(`document.querySelector('dialog[open] button')`)
    const buttonTransitions = await evaluate<string[]>(
      `[...document.querySelectorAll('dialog[open] button')].filter(button => button.getClientRects().length).map(button => { const style = getComputedStyle(button); const durations = style.transitionDuration.split(', '); return style.transitionProperty.split(', ').filter((property, index) => parseFloat(durations[index % durations.length]) > 0).join(', ') })`,
    )
    assert.deepEqual(
      buttonTransitions.filter(transition => transition.split(', ').includes('all')),
      [],
      'No button transitions every property',
    )
    assert.ok(
      buttonTransitions.some(transition =>
        ['color', 'background-color', 'border-color', 'opacity', 'transform'].every(property =>
          transition.split(', ').includes(property),
        ),
      ),
      `Shared buttons transition color, background, border, opacity and transform (${JSON.stringify(buttonTransitions)})`,
    )
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    // Focus returns to the card. Release it there: a reorder moving that card would otherwise shift focus and close
    // the sort popover the next check drives by script.
    await wait(`document.activeElement?.getAttribute('aria-label')?.startsWith('Details for ')`)
    await evaluate(`document.activeElement.blur()`)
    console.log(
      'PASS viewport-specific chrome switches live, blur-free mobile chrome and toasts, compositor progress bars, and explicit button transitions',
    )

    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1500, deviceScaleFactor: 1, mobile: false })
    await wait(`document.querySelector('[aria-label="Active downloads"]')`)
    await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
    await evaluate(
      `(() => { window.libraryMotionCalls = []; const original = Element.prototype.animate; Element.prototype.animate = function(frames, options) { if (this.matches('article[data-library-key]')) window.libraryMotionCalls.push({ key: this.dataset.libraryKey, frames, options }); return original.call(this, frames, options) }; window.restoreLibraryMotion = () => { Element.prototype.animate = original } })()`,
    )
    assert.ok(
      await evaluate(`!document.querySelector('[aria-label="Sort library"], select[aria-label="Source"]')`),
      'A closed popover leaves out its options',
    )
    await chooseViewOption('[aria-label="Sort library"]', 'title')
    await wait(`document.querySelector('.library-grid article h3')?.textContent === 'Example anime'`)
    assert.ok(
      await evaluate(
        `window.libraryMotionCalls.some(call => call.frames[0].transform && call.options.duration <= 300)`,
      ),
      'Sorting animates existing titles from their old positions',
    )
    await evaluate(`document.querySelector('.toolbar-view > button').click()`)
    await wait(`document.querySelector('[aria-label="Sort library"]')`)
    await select('[aria-label="Sort library"]', 'recommended')
    await select('[aria-label="Sort library"]', 'title')
    await evaluate(`document.querySelector('.toolbar-view > button').click()`)
    await pause(320)
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.library-grid article')].every(card => !card.getAnimations().length && getComputedStyle(card).transform === 'none')`,
      ),
      'Interrupted reorders settle without lingering transforms',
    )
    await fill('input[type=search]', 'Example anime')
    await wait(`document.querySelectorAll('.library-grid article').length === 1`)
    await pause(320)
    await evaluate(
      `(() => { window.libraryGeometryReads = 0; const original = Element.prototype.getBoundingClientRect; Element.prototype.getBoundingClientRect = function() { if (this.matches('.library-grid, article[data-library-key]')) window.libraryGeometryReads++; return original.call(this) }; window.restoreLibraryGeometry = () => { Element.prototype.getBoundingClientRect = original } })()`,
    )
    await fill('input[type=search]', 'Example anim')
    await wait(`document.querySelector('.library-toolbar [role=status]').textContent.includes('Search: Example anim')`)
    await pause(100)
    assert.equal(
      await evaluate(`window.libraryGeometryReads`),
      0,
      'Typing with the same visible titles does not remeasure cards',
    )
    await evaluate(`window.restoreLibraryGeometry()`)
    await evaluate(`window.libraryMotionCalls = []`)
    await fill('input[type=search]', '')
    await wait(`document.querySelectorAll('.library-grid article').length === 2`)
    await wait(`window.libraryMotionCalls.some(call => 'opacity' in call.frames[0])`)
    assert.ok(
      await evaluate(
        `window.libraryMotionCalls.every(call => call.frames.every(frame => Object.keys(frame).every(property => ['transform', 'opacity', 'offset', 'easing'].includes(property))))`,
      ),
      'Card reveals and moves animate only transform and opacity',
    )
    await pause(320)
    await fill('input[type=search]', 'No title matches this')
    await wait(`!document.querySelector('.library-grid')`)
    await evaluate(`window.libraryMotionCalls = []`)
    await fill('input[type=search]', '')
    await wait(`document.querySelectorAll('.library-grid article').length === 2`)
    await pause(50)
    assert.ok(
      await evaluate(`window.libraryMotionCalls.some(call => 'opacity' in call.frames[0])`),
      'Cards back after a search that showed none reveal',
    )
    await pause(320)
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await pause(100)
    await evaluate(`window.libraryMotionCalls = []`)
    await chooseViewOption('[aria-label="Sort library"]', 'recommended')
    await wait(`window.libraryMotionCalls.some(call => call.frames[0].transform)`)
    await capture('library-motion-mobile')
    await evaluate(
      `(() => { window.motionPreferenceApplied = new Promise(resolve => { matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => requestAnimationFrame(() => resolve(true)), { once: true }) }); return true })()`,
    )
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await evaluate(`window.motionPreferenceApplied`)
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.library-grid article')].every(card => !card.getAnimations().length)`,
      ),
      'Changing the motion preference cancels movement immediately',
    )
    await evaluate(`window.libraryMotionCalls = []`)
    await chooseViewOption('[aria-label="Sort library"]', 'title')
    await wait(`document.querySelector('.library-grid article h3')?.textContent === 'Example anime'`)
    assert.equal(
      await evaluate(`window.libraryMotionCalls.length`),
      0,
      'Reduced motion sorts immediately without spatial animations',
    )
    await send('Emulation.setEmulatedMedia', { features: [] })
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await chooseViewOption('[aria-label="Sort library"]', 'recommended')
    await capture('library-motion-desktop')
    await evaluate(`window.restoreLibraryMotion()`)
    console.log(
      'PASS library reorder continuity, rapid interruption, mobile motion, and live reduced-motion preference',
    )

    const sidebarProbe = await send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.titleObservers = new Set()
        const observe = ResizeObserver.prototype.observe
        ResizeObserver.prototype.observe = function (target, options) { if (target.matches?.('.library-card-copy')) window.titleObservers.add(this); return observe.call(this, target, options) }
        window.cardAnimations = []
        const animate = Element.prototype.animate
        Element.prototype.animate = function (frames, options) { if (this.matches('article[data-library-key]')) window.cardAnimations.push({ key: this.dataset.libraryKey, frames }); return animate.call(this, frames, options) }
        window.libraryGeometryReads = 0
        const measure = Element.prototype.getBoundingClientRect
        Element.prototype.getBoundingClientRect = function () { if (this.matches('.library-grid, article[data-library-key]')) window.libraryGeometryReads++; return measure.call(this) }
      })()`,
    })
    const sidebarWidth = () => evaluate<number>(`document.querySelector('.sidebar').getBoundingClientRect().width`)
    const resizerValue = () =>
      evaluate<string>(`document.querySelector('[aria-label="Resize sidebar"]').getAttribute('aria-valuenow')`)
    await reload(`localStorage.removeItem('seadex-sidebar-width'); localStorage.removeItem('seadex-sidebar-collapsed')`)
    await wait(`document.querySelectorAll('.library-grid article').length === 2`)
    await pause(400)
    assert.deepEqual(
      await evaluate(`window.cardAnimations.filter(call => 'opacity' in call.frames[0]).map(call => call.key)`),
      [],
      'Cards appear without a reveal animation on first mount',
    )
    assert.equal(await evaluate(`window.titleObservers.size`), 1, 'One shared observer watches every card title')
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.library-grid article')].every(card => { const contain = getComputedStyle(card).contain; return contain.includes('layout') && contain.includes('style') })`,
      ),
      'Cards contain their layout and style',
    )
    await evaluate(
      `(() => { const title = document.querySelector('.library-grid article h3'); window.originalCardTitle = title.textContent; title.textContent = 'A title far too long for its card '.repeat(12) })()`,
    )
    await wait(`document.querySelector('.library-grid article .library-card-copy').getAttribute('role') === 'group'`)
    assert.ok(
      await evaluate(
        `document.querySelector('.library-grid article .library-card-copy').getAttribute('aria-label').endsWith('scroll to read the full title')`,
      ),
      'A truncated title offers scrolling to read it in full',
    )
    await evaluate(`document.querySelector('.library-grid article h3').textContent = window.originalCardTitle`)
    await wait(`!document.querySelector('.library-grid article .library-card-copy').hasAttribute('role')`)

    await pollStatusNow()
    const handle = await evaluate<{ x: number; y: number }>(
      `(() => { const box = document.querySelector('[aria-label="Resize sidebar"]').getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 } })()`,
    )
    assert.equal(await sidebarWidth(), 248, 'The sidebar starts at its default width')
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...handle })
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      ...handle,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })
    await evaluate(nextFrames)
    await evaluate(`window.libraryGeometryReads = 0`)
    const dragRenders = await recordRenders(async () => {
      for (let step = 1; step <= 8; step++) {
        await send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: handle.x + step * 10,
          y: handle.y,
          button: 'left',
          buttons: 1,
        })
        await evaluate(nextFrames)
      }
    })
    const dragging = await evaluate<{ reads: number; width: number; handle: number }>(
      `({ reads: window.libraryGeometryReads, width: document.querySelector('.sidebar').getBoundingClientRect().width, handle: (box => box.left + box.width / 2)(document.querySelector('[aria-label="Resize sidebar"]').getBoundingClientRect()) })`,
    )
    assert.equal(dragging.width, 328, 'The sidebar follows the pointer while dragged')
    assert.equal(dragging.handle, handle.x + 80, 'The resize handle stays on the sidebar edge while dragged')
    assert.deepEqual(dragRenders, [], 'Dragging the sidebar does not re-render the app')
    assert.equal(dragging.reads, 0, 'Cards are not measured while the sidebar is dragged')
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: handle.x + 80,
      y: handle.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })
    await evaluate(nextFrames)
    assert.equal(await resizerValue(), '328', 'Releasing the handle keeps the dragged width')
    assert.equal(await evaluate(`localStorage.getItem('seadex-sidebar-width')`), '328', 'The dragged width is saved')
    assert.ok(await evaluate(`window.libraryGeometryReads > 0`), 'Card positions are refreshed once the drag ends')

    await evaluate(`document.querySelector('[aria-label="Resize sidebar"]').focus()`)
    await key('ArrowLeft')
    assert.equal(await resizerValue(), '312', 'The arrow keys resize the sidebar')
    assert.equal(await evaluate(`localStorage.getItem('seadex-sidebar-width')`), '312', 'A keyboard resize is saved')
    await pause(400)
    assert.equal(await sidebarWidth(), 312, 'The sidebar settles at the keyboard width')
    await reload()
    await wait(`document.querySelectorAll('.library-grid article').length === 2`)
    assert.equal(await sidebarWidth(), 312, 'The sidebar width persists across reloads')
    assert.equal(await resizerValue(), '312', 'The resize handle reports the saved width after a reload')

    await pause(400)
    await evaluate(
      `(() => { window.libraryGeometryReads = 0; document.querySelector('[aria-label="Collapse sidebar"]').click() })()`,
    )
    await pause(120)
    assert.equal(await evaluate(`window.libraryGeometryReads`), 0, 'Cards are not measured while the sidebar collapses')
    await pause(400)
    assert.equal(await sidebarWidth(), 76, 'The sidebar collapses to its rail')
    assert.ok(
      await evaluate(`window.libraryGeometryReads > 0`),
      'Card positions are refreshed once the sidebar settles',
    )
    assert.equal(await evaluate(`document.querySelectorAll('.library-grid article').length`), 2, 'Cards stay on screen')
    await evaluate(
      `(() => { window.libraryGeometryReads = 0; document.querySelector('[aria-label="Expand sidebar"]').click() })()`,
    )
    await pause(120)
    assert.equal(await evaluate(`window.libraryGeometryReads`), 0, 'Cards are not measured while the sidebar expands')
    await pause(400)
    assert.equal(await sidebarWidth(), 312, 'Expanding restores the saved width')
    assert.equal(
      await evaluate(`localStorage.getItem('seadex-sidebar-collapsed')`),
      '0',
      'The expanded sidebar is saved',
    )
    await send('Page.removeScriptToEvaluateOnNewDocument', sidebarProbe)
    await reload(`localStorage.removeItem('seadex-sidebar-width'); localStorage.removeItem('seadex-sidebar-collapsed')`)
    await wait(`document.querySelectorAll('.library-grid article').length === 2`)
    console.log('PASS sidebar drag, keyboard resize and collapse with cards on screen')

    const changeFixture = (id: string, kind: ReleaseChange['kind'], detected_at: string): ReleaseChange => ({
      id,
      kind,
      detected_at,
      description:
        kind === 'best'
          ? 'Best release changed: Old group → Example'
          : kind === 'alternative'
            ? 'New alternative: Alternative · 1080p'
            : 'A release group with a long name (AB) · Quality: 1080p → 2160p; Torrent changed',
    })
    fixtureResults = [
      {
        ...example,
        unseen_changes: [{ ...replacementChange, id: 'best-change', detected_at: '2026-11-04T11:00:00.000Z' }],
      },
      {
        ...example,
        key: 'Sonarr:1:2:Example',
        season: 2,
        unseen_changes: [changeFixture('alt-change', 'alternative', '2026-11-04T12:00:00.000Z')],
      },
      {
        ...example,
        key: 'recent',
        library_key: 'Sonarr:item2',
        anilist_id: 2,
        group_id: 2,
        title: 'Recent anime',
        status: 'best',
        unseen_changes: [
          changeFixture('quality-change', 'updated', '2026-11-04T13:00:00.000Z'),
          { ...noteChange, id: 'note-change', detected_at: '2026-11-04T12:30:00.000Z' },
        ],
      },
      {
        ...example,
        key: 'quiet',
        library_key: 'Sonarr:item3',
        anilist_id: 3,
        group_id: 3,
        title: 'Quiet anime',
        missing_episode_count: 3,
      },
    ]
    progressMode = 'absent'
    revision++
    await reload()
    await wait(
      `document.querySelector('[aria-label="Unseen changes (2 titles)"]') && document.querySelectorAll('.library-grid article').length === 3`,
    )
    const shownTitles = `[...document.querySelectorAll('.library-grid article h3')].map(title => title.textContent).join(' | ')`
    const statusFilter = (label: string) =>
      `[...document.querySelectorAll('[role=group][aria-label="Filter by status"] button')].find(button => button.querySelector('span').textContent === ${JSON.stringify(label)})`
    const statusCount = (label: string) =>
      evaluate(`${statusFilter(label)}.querySelector('.toolbar-status-count').textContent`)
    const episodesFilter = `[...document.querySelectorAll('.toolbar-status-filter')].find(button => button.getClientRects().length && button.textContent.startsWith('Episodes missing'))`
    await chooseViewOption('[aria-label="Sort library"]', 'changed')
    await wait(`${shownTitles} === 'Recent anime | Example anime | Quiet anime'`)
    assert.deepEqual(
      [await statusCount('All'), await statusCount('Upgrade available'), await statusCount('Best owned')],
      ['3', '2', '1'],
      'Every status counts the titles it would show',
    )
    await evaluate(`${statusFilter('Best owned')}.click()`)
    await wait(`${shownTitles} === 'Recent anime' && document.querySelector('[aria-label="Unseen changes (1 title)"]')`)
    assert.equal(
      await evaluate(`${episodesFilter}.textContent`),
      'Episodes missing0',
      'Toggles count within the status',
    )
    await evaluate(`${statusFilter('All')}.click()`)
    await evaluate(`${episodesFilter}.click()`)
    await wait(`${shownTitles} === 'Quiet anime'`)
    assert.deepEqual(
      [await statusCount('All'), await statusCount('Best owned'), await evaluate(`location.hash`)],
      ['1', '0', '#anime?sort=changed&episodes=1'],
      'Episodes missing narrows the status counts and is kept in the address',
    )
    await evaluate(`${episodesFilter}.click()`)
    await chooseViewOption('[aria-label="Sort library"]', 'size')
    await wait(`${shownTitles} === 'Example anime | Quiet anime | Recent anime'`)
    await chooseViewOption('[aria-label="Sort library"]', 'recommended')
    await wait(`${shownTitles} === 'Example anime | Quiet anime | Recent anime' && location.hash === '#anime'`)
    console.log('PASS library status and episode filters count and narrow titles, and each sort orders them')

    assert.deepEqual(
      await evaluate(
        `(async () => { const input = document.querySelector('input[type=search]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Q'); input.dispatchEvent(new Event('input', { bubbles: true })); await new Promise(resolve => queueMicrotask(resolve)); return [input.value, document.querySelectorAll('.library-grid article').length] })()`,
      ),
      ['Q', 3],
      'The typed character shows before the cards are filtered',
    )
    await wait(`${shownTitles} === 'Quiet anime'`)
    const typedAddresses = await evaluate<{ before: string; after: string[] }>(
      `(async () => { const input = document.querySelector('input[type=search]'); input.focus(); const before = location.hash; const after = []; for (const character of 'uiet') { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, input.value + character); input.dispatchEvent(new Event('input', { bubbles: true })); await new Promise(resolve => setTimeout(resolve, 40)); after.push(location.hash) } return { before, after } })()`,
    )
    assert.ok(['#anime', '#anime?q=Q'].includes(typedAddresses.before), typedAddresses.before)
    assert.deepEqual(
      typedAddresses.after,
      Array(4).fill(typedAddresses.before),
      'Typing does not write each keystroke to the address',
    )
    assert.equal(await evaluate(`document.querySelector('input[type=search]').value`), 'Quiet')
    await wait(`location.hash === '#anime?q=Quiet' && ${shownTitles} === 'Quiet anime'`)
    await send('Input.insertText', { text: ' a' })
    await evaluate(`${episodesFilter}.click()`)
    assert.equal(
      await evaluate(`location.hash`),
      '#anime?q=Quiet+a&episodes=1',
      'A filter click writes the address at once, with the search typed so far',
    )
    await reload()
    await wait(`${shownTitles} === 'Quiet anime'`)
    assert.deepEqual(
      [await evaluate(`document.querySelector('input[type=search]').value`), await evaluate(`location.hash`)],
      ['Quiet a', '#anime?q=Quiet+a&episodes=1'],
      'Reloading after typing restores the same search',
    )
    await evaluate(`${episodesFilter}.click()`)
    await fill('input[type=search]', '')
    await wait(`${shownTitles} === 'Example anime | Quiet anime | Recent anime' && location.hash === '#anime'`)
    console.log('PASS typing a library search echoes at once, filters the cards and reaches the address after a pause')
    await evaluate(`document.querySelector('[aria-label="Unseen changes (2 titles)"]').click()`)
    await wait(`document.querySelectorAll('.library-grid article').length === 2`)
    assert.equal(
      await evaluate(`document.querySelector('.library-grid article h3').textContent`),
      'Recent anime',
      'Unseen titles show their latest change first',
    )
    assert.ok(
      await evaluate(
        `(() => { const summary = document.querySelector('[aria-label="Unseen changes for Recent anime"]'); return summary.textContent.includes('Quality: 1080p → 2160p') && summary.textContent.includes('Torrent updated') && !summary.textContent.includes('Release updated') })()`,
      ),
      'Library cards show the actual changes instead of a generic category',
    )
    assert.ok(
      await evaluate(
        `document.querySelector('[aria-label="Unseen changes for Example anime"]').textContent.includes('Old group (AB) → New group (Nyaa)')`,
      ),
      'Library card shows both release groups',
    )
    assert.ok(
      await evaluate(
        `(() => { const comparison = document.querySelector('[aria-label="Unseen changes for Recent anime"] details'); if (!comparison || comparison.open) return false; comparison.querySelector('summary').click(); return comparison.open && comparison.innerText.includes('Use the weekly releases') && comparison.innerText.includes('Use the season batch') })()`,
      ),
      'Library card expands both note versions',
    )
    await capture('unseen-desktop')
    for (const width of [320, 390, 1440]) {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: width < 901,
      })
      await evaluate(
        `document.querySelector('[aria-label="Unseen changes for Recent anime"]').scrollIntoView({ block: 'center' })`,
      )
      assert.ok(
        await evaluate(
          `(() => { const summary = document.querySelector('[aria-label="Unseen changes for Recent anime"]'); return summary.scrollWidth <= summary.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth })()`,
        ),
        'Library change summaries fit narrow cards',
      )
      await capture(`library-changes-${width}`)
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await click('Details')
    await wait(`document.querySelector('dialog [aria-label="What changed"]')`)
    assert.ok(
      await evaluate(
        `document.querySelector('dialog [aria-label="What changed"]').textContent.includes('1080p → 2160p')`,
      ),
    )
    await evaluate(`document.querySelector('dialog [aria-label="What changed"]').open = true`)
    assert.ok(
      await evaluate(
        `(() => { const notes = document.querySelector('dialog .details-changes details'); notes.querySelector('summary').click(); return notes.open && notes.innerText.includes('Previous note') && notes.innerText.includes('New note') })()`,
      ),
      'Library details also compare both notes',
    )
    assert.ok(
      await evaluate(
        `(() => { const changes = document.querySelector('dialog [aria-label="What changed"]'); return changes.textContent.indexOf('Torrent updated') < changes.textContent.indexOf('A release group with a long name (AB)') })()`,
      ),
      'Library details put the actual edit before the release identity',
    )
    for (const width of [320, 390, 1440]) {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: width < 901,
      })
      await evaluate(`document.querySelector('dialog [aria-label="What changed"]').scrollIntoView({ block: 'start' })`)
      assert.ok(
        await evaluate(
          `(() => { const changes = document.querySelector('dialog [aria-label="What changed"]'); return changes.scrollWidth <= changes.clientWidth + 1 })()`,
        ),
        'Library change details fit narrow screens',
      )
      await capture(`library-details-changes-${width}`)
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await capture('unseen-details-desktop')
    await evaluate(`document.querySelector('[aria-label="Close details"]').click()`)
    await wait(`!document.querySelector('dialog[open]')`)
    const askedSince = (start: number, path: string) =>
      apiRequests.slice(start).filter(request => request.path === path).length
    const markRecentReviewed = `document.querySelector('[aria-label="Mark changes for Recent anime reviewed"]').click()`
    const dismissNotifications = `document.querySelectorAll('[aria-label="Dismiss notification"]').forEach(button => button.click())`
    failChangeReview = true
    let requestsBefore = apiRequests.length
    await evaluate(markRecentReviewed)
    await wait(
      `document.body.textContent.includes('Could not mark changes reviewed') && !document.querySelector('[aria-label="Mark changes for Recent anime reviewed"]').disabled`,
    )
    assert.equal(
      await evaluate(`document.querySelectorAll('.library-grid article').length`),
      2,
      'Failed review leaves unseen changes in place',
    )
    assert.equal(askedSince(requestsBefore, '/api/results'), 0, 'A failed review is taken back without a reload')
    failChangeReview = false
    await evaluate(dismissNotifications)

    let answerReview!: () => void
    changeReviewHeld = new Promise<void>(resolve => {
      answerReview = resolve
    })
    requestsBefore = apiRequests.length
    await evaluate(markRecentReviewed)
    await wait(`document.querySelectorAll('.library-grid article').length === 1`)
    assert.deepEqual(changeReviewRequests.at(-1), ['quality-change', 'note-change'])
    assert.equal(
      apiRequests.slice(requestsBefore).find(request => request.path === '/api/release-changes/review')?.answered,
      false,
      'The reviewed title leaves the unseen changes before the server answers',
    )
    answerReview()
    changeReviewHeld = null
    await wait(`document.body.textContent.includes('2 changes marked reviewed')`)
    await pollStatusNow()
    assert.deepEqual(
      ['/api/release-changes/review', '/api/results', '/api/download-space'].map(path =>
        askedSince(requestsBefore, path),
      ),
      [1, 0, 0],
      'One review request, and no results or free-space read, across the next status poll',
    )

    requestsBefore = apiRequests.length
    await click('Undo')
    await wait(
      `document.querySelectorAll('.library-grid article').length === 2 && document.querySelector('[aria-label="Unseen changes for Recent anime"]')`,
    )
    assert.deepEqual(changeRestoreRequests.at(-1), ['quality-change', 'note-change'])
    await wait(`document.body.textContent.includes('Changes are unseen again')`)
    await pollStatusNow()
    assert.deepEqual(
      ['/api/release-changes/restore', '/api/results', '/api/download-space'].map(path =>
        askedSince(requestsBefore, path),
      ),
      [1, 0, 0],
      'One undo request, and no results or free-space read, across the next status poll',
    )
    await evaluate(dismissNotifications)

    statusOverrides = { running: true, message: 'Scanning library' }
    await pollStatusNow()
    requestsBefore = apiRequests.length
    await evaluate(markRecentReviewed)
    await wait(`document.querySelectorAll('.library-grid article').length === 1`)
    for (let attempt = 0; attempt < 150 && !askedSince(requestsBefore, '/api/results'); attempt++) await pause(20)
    assert.ok(askedSince(requestsBefore, '/api/results') > 0, 'A review during a scan reads the results again')
    statusOverrides = {}
    await pollStatusNow()
    await evaluate(dismissNotifications)
    await evaluate(`document.querySelector('[aria-label="Dismiss scan completion"]')?.click()`)
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await capture('unseen-mobile')
    assert.ok(
      await evaluate(
        `document.querySelector('[aria-label="Unseen changes (1 title)"]').getBoundingClientRect().height >= 44`,
      ),
    )
    await click('Details')
    await wait(`document.querySelector('dialog [aria-label="What changed"]')`)
    await evaluate(`document.querySelector('dialog [aria-label="What changed"]').open = true`)
    assert.ok(
      await evaluate(`document.querySelector('dialog [aria-label="What changed"]').textContent.includes('Season 2')`),
    )
    assert.ok(
      await evaluate(
        `document.querySelector('dialog [aria-label="What changed"]').textContent.includes('New alternative')`,
      ),
    )
    assert.ok(await evaluate(`document.documentElement.scrollWidth <= 390`))
    await capture('unseen-details-mobile')
    await evaluate(`document.querySelector('[aria-label="Close details"]').click()`)
    await wait(`!document.querySelector('dialog[open]')`)
    await reload()
    await wait(`document.querySelector('[aria-label="Unseen changes (1 title)"]')`)
    assert.equal(
      await evaluate(`document.querySelector('[aria-label="Unseen changes for Recent anime"]')`),
      null,
      'Reviewed state survives a page reload',
    )
    fixtureResults = Array.from({ length: 65 }, (_, index) => ({
      ...example,
      key: `unseen-${index}`,
      library_key: `Sonarr:item${100 + index}`,
      anilist_id: 100 + index,
      group_id: 100 + index,
      title: `Changed anime ${index}`,
      unseen_changes: [changeFixture(`event-${index}`, 'alternative', '2026-11-04T12:00:00.000Z')],
    }))
    revision++
    await reload()
    await wait(
      `document.querySelector('[aria-label="Unseen changes (65 titles)"]') && document.querySelectorAll('.library-grid article').length === 60`,
    )
    assert.equal(
      await evaluate(
        `document.querySelector('[aria-label="Unseen changes (65 titles)"]').getAttribute('aria-pressed')`,
      ),
      'true',
      'Library filters survive a reload through the URL',
    )
    await click('Mark all reviewed')
    await wait(`document.body.textContent.includes('No unseen changes')`)
    assert.equal(
      new Set(changeReviewRequests.at(-1)).size,
      65,
      'Mark all reviewed includes matching titles on every page',
    )
    fixtureResults = null
    progressMode = 'downloading'
    revision++
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await reload(`history.replaceState(null, '', '#anime')`)
    await wait(
      `document.body.textContent.includes('Unmatched anime') && document.querySelectorAll('.library-grid article').length === 2`,
    )
    await pause(320)
    console.log(
      'PASS unseen title counts, latest-change sorting, season details, failed-review recovery, persistent review, mobile controls, and cross-page review',
    )

    statusOverrides = { cancelled: true }
    await reload()
    await wait(`document.querySelector('[aria-label="Dismiss scan cancellation"]')`)
    assert.equal(
      await evaluate(`getComputedStyle(document.querySelector('.library-toolbar')).position`),
      'relative',
      'Cancellation notice shares the operations sticky layer',
    )
    await capture('scan-cancelled-desktop')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await wait(`document.querySelector('.operation-center [aria-label="Dismiss scan cancellation"]')`)
    assert.ok(
      await evaluate(
        `document.querySelector('.operation-center [aria-label="Dismiss scan cancellation"]').getBoundingClientRect().height >= 44`,
      ),
      'Cancellation dismiss button has a mobile touch target',
    )
    await capture('scan-cancelled-mobile')
    await evaluate(`document.querySelector('.operation-center [aria-label="Dismiss scan cancellation"]').focus()`)
    await key('Enter')
    await wait(`!document.querySelector('[aria-label="Application operations"]')`)
    await pollStatusNow()
    assert.ok(
      await evaluate(`!document.querySelector('[aria-label="Application operations"]')`),
      'Cancellation stays dismissed across status polls',
    )
    statusOverrides = { running: true, cancelled: false, message: 'Scanning library' }
    await click('Scan library')
    await wait(
      `document.querySelector('[aria-label="Application operations"]')?.textContent.includes('Scanning library')`,
    )
    assert.ok(
      await evaluate(
        `!document.querySelector('[aria-label="Dismiss scan cancellation"]') && !document.querySelector('[aria-label="Dismiss scan completion"]')`,
      ),
      'An active scan cannot be dismissed',
    )
    statusOverrides = { cancelled: true }
    await wait(`document.querySelector('[aria-label="Dismiss scan cancellation"]')`)
    assert.ok(
      await evaluate(
        `document.querySelector('[aria-label="Application operations"]').textContent.includes('Previous complete results were preserved')`,
      ),
      'A new cancellation notice reappears with the preserved-results explanation',
    )
    statusOverrides = {}
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await reload()
    await wait(`document.querySelector('[aria-label="Library results"] article')`)
    console.log('PASS keyboard dismissal of scan cancellation, persistence across polling, and new-scan reset')

    {
      const progressBefore = progressMode
      progressMode = 'absent'
      const owned = (group: number, title: string, fields: Partial<FixtureItem> = {}): FixtureItem => {
        const item = { ...example, group_id: group, anilist_id: group, title, ...fields }
        return seasonResult({
          ...item,
          key: `${item.arr}:${group}:${item.season}`,
          library_key: `${item.arr}:item${group}`,
          status: 'best',
          local_size: 200,
          releases: [{ ...release('Example', 'a'), ownership: 'named' }],
          parts: [{ settled: true, holders: ['Example'] }],
        })
      }
      const movie = { arr: 'Radarr', season: null }
      fixtureResults = [
        owned(1, 'One season'),
        owned(2, 'Two seasons'),
        owned(2, 'Two seasons', { season: 2 }),
        owned(3, 'One missing', { missing_episode_count: 1 }),
        owned(4, 'Two missing', { missing_episode_count: 2 }),
        owned(5, 'Owned movie', movie),
        {
          ...example,
          ...movie,
          key: 'Radarr:6:movie',
          library_key: 'Radarr:item6',
          group_id: 6,
          anilist_id: 6,
          title: 'Upgradable movie',
        },
      ]
      revision++
      await reload()
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 6`)
      assert.deepEqual(
        await evaluate(
          `Object.fromEntries([...document.querySelectorAll('[aria-label="Library results"] article')].map(card => [card.querySelector('h3').textContent, [...card.querySelectorAll('footer > div:first-child > span')].map(fact => (fact.querySelector('strong') ?? fact).textContent)]))`,
        ),
        {
          'One season': ['1 season'],
          'Two seasons': ['2 seasons'],
          'One missing': ['1 season', '1 episode missing'],
          'Two missing': ['1 season', '2 episodes missing'],
          'Owned movie': [],
          'Upgradable movie': ['+100 B'],
        },
        'Card footers count seasons for series only, and episodes in words that follow their number',
      )
      await capture('card-footers')
      fixtureResults = null
      progressMode = progressBefore
      revision++
      await reload()
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 2`)
      console.log('PASS season and missing-episode counts in card footers')
    }

    for (const [notices, width, mobile] of [
      ['.sidebar-status', 1280, false],
      ['.operation-center', 390, true],
    ] as const) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile })
      const queuedNotice = async (sources: Status['webhook_scan']['sources']) => {
        statusOverrides = {}
        await pollStatusNow()
        await wait(`!document.querySelector('${notices}')?.textContent.includes('queued')`)
        statusOverrides = { webhook_scan: { queued: true, due_at: null, sources } }
        await pollStatusNow()
        await wait(`document.querySelector('${notices}')?.textContent.includes('queued')`)
        return evaluate(`[...document.querySelectorAll('${notices} .min-w-0 > div')].map(line => line.textContent)`)
      }
      assert.deepEqual(await queuedNotice(['sonarr']), ['Scan queued', 'Starts after new sonarr entries settle'])
      assert.deepEqual(await queuedNotice(['radarr']), ['Scan queued', 'Starts after new radarr entries settle'])
      assert.deepEqual(await queuedNotice(['sonarr', 'radarr']), [
        'Scan queued',
        'Starts after new sonarr + radarr entries settle',
      ])
      assert.deepEqual(
        await queuedNotice([]),
        ['Import check queued', 'Starts shortly to check whether a finished download was imported'],
        `A queued scan without a webhook source reads as an import check in ${notices}`,
      )
      await capture(`import-check-queued-${width}`)
      assert.equal(
        await evaluate(`document.querySelectorAll('${notices} [class*="text-good"]').length`),
        0,
        `A queued scan carries no completed mark in ${notices}`,
      )
      if (!mobile) {
        await evaluate(`document.querySelector('[aria-label="Collapse sidebar"]').click()`)
        await wait(`document.querySelector('button[aria-label="Import check queued"]')`)
        await evaluate(`document.querySelector('[aria-label="Expand sidebar"]').click()`)
      }
    }
    statusOverrides = {}
    await send('Emulation.setDeviceMetricsOverride', { width: 600, height: 900, deviceScaleFactor: 1, mobile: true })
    assert.ok(
      await evaluate(
        `['select[aria-label="Filter by status"]', '.toolbar-status-row'].some(filter => document.querySelector(filter)?.getClientRects().length)`,
      ),
      'The library keeps a status filter at the width between its phone and desktop layouts',
    )
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await reload()
    await wait(`document.querySelector('[aria-label="Library results"] article')`)
    console.log('PASS queued scans name their webhook sources or the import check, on desktop and mobile')

    {
      const progressBefore = progressMode
      progressMode = 'absent'
      await reload()
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 2`)
      await pollStatusNow()
      assert.deepEqual(
        await recordRenders(pollStatusNow),
        [],
        'On desktop, an idle poll that reports no change re-renders nothing',
      )

      statusOverrides = { running: true, progress: 1, total: 4, message: 'Scanning Example anime', trigger: 'manual' }
      await pollStatusNow()
      await wait(`document.body.textContent.includes('Scanning Example anime')`)
      assert.deepEqual(
        await recordRenders(pollStatusNow),
        [],
        'On desktop, a scanning poll that reports no change re-renders nothing',
      )
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
      await wait(`document.querySelector('.connection-status')?.textContent.startsWith('Updated')`)
      await evaluate(nextFrames)
      const scanRenders = await recordRenders(pollStatusNow)
      assert.ok(scanRenders.includes('timestamp'), 'On a phone, the scanning poll updates the "Updated" time')
      assert.deepEqual(
        scanRenders.filter(where => where !== 'timestamp'),
        [],
        'On a phone, a scanning poll that reports no change re-renders nothing but the "Updated" time',
      )
      await send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      })
      assert.equal(
        await evaluate(`document.querySelectorAll('[aria-label="Library results"] article').length`),
        2,
        'The library keeps its cards while the scan runs',
      )

      statusOverrides = {}
      progressMode = progressBefore
      await reload()
      await wait(`document.querySelector('[aria-label="Library results"] article')`)
      console.log(
        'PASS idle and scanning status polls that report no change re-render nothing on desktop and only the "Updated" time on a phone',
      )
    }

    {
      eventStreamServed = true
      await reload()
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 2`)
      for (let attempt = 0; attempt < 200 && !eventStreams.size; attempt++) await pause(10)
      assert.equal(eventStreams.size, 1, 'The library opens one event stream')
      await evaluate(nextFrames)
      const polledBefore = statusRequests
      statusOverrides = { running: true, progress: 2, total: 4, message: 'Scanning Streamed anime', trigger: 'manual' }
      sendStatusEvent()
      await wait(`document.body.textContent.includes('Scanning Streamed anime')`)
      statusOverrides = { ...statusOverrides, progress: 3, message: 'Scanning Next streamed anime' }
      sendStatusEvent()
      await wait(`document.body.textContent.includes('Scanning Next streamed anime')`)
      await evaluate(`document.dispatchEvent(new Event('visibilitychange'))`)
      await advanceClock(2000)
      assert.equal(statusRequests, polledBefore, 'While the event stream is connected the library polls no status')

      eventStreamServed = false
      statusOverrides = { ...statusOverrides, message: 'Scanning Polled anime' }
      endEventStreams()
      await wait(`document.body.textContent.includes('Scanning Polled anime')`)
      assert.ok(statusRequests > polledBefore, 'A dropped event stream resumes status polling')
      console.log(
        'PASS scan progress arrives over the event stream with no status polls, and polling resumes when it drops',
      )

      eventStreamServed = true
      await send('Network.enable')
      await send('Network.setBlockedURLs', { urls: ['*/api/events*'] })
      statusOverrides = { running: true, progress: 1, total: 4, message: 'Scanning Blocked anime', trigger: 'manual' }
      const requestsBefore = apiRequests.length
      await reload()
      await wait(`document.body.textContent.includes('Scanning Blocked anime')`)
      statusOverrides = { ...statusOverrides, progress: 2, message: 'Scanning Still polled anime' }
      await advanceClock(2000)
      await wait(`document.body.textContent.includes('Scanning Still polled anime')`)
      assert.ok(
        !apiRequests.slice(requestsBefore).some(request => request.path === '/api/events'),
        'The blocked event stream never reached the server',
      )
      await send('Network.setBlockedURLs', { urls: [] })
      await send('Network.disable')
      eventStreamServed = false
      statusOverrides = {}
      await reload()
      await wait(`document.querySelector('[aria-label="Library results"] article')`)
      console.log('PASS with the event stream blocked the library still shows scan progress by polling')

      eventStreamServed = true
      eventStreamBuffered = true
      statusOverrides = { running: true, progress: 1, total: 4, message: 'Scanning Buffered anime', trigger: 'manual' }
      await reload()
      await wait(`document.body.textContent.includes('Scanning Buffered anime')`)
      for (let attempt = 0; attempt < 200 && !eventStreams.size; attempt++) await pause(10)
      assert.equal(eventStreams.size, 1, 'The library opens the buffered event stream')
      const polledWhileBuffered = statusRequests
      statusOverrides = { ...statusOverrides, progress: 2, message: 'Scanning Polled past the buffer' }
      await advanceClock(2000)
      await wait(`document.body.textContent.includes('Scanning Polled past the buffer')`)
      assert.ok(statusRequests > polledWhileBuffered, 'An open stream that delivers nothing leaves the status polled')

      eventStreamBuffered = false
      statusOverrides = { ...statusOverrides, progress: 3, message: 'Scanning Delivered at last' }
      sendStatusEvent()
      releaseBufferedEvents()
      await wait(`document.body.textContent.includes('Scanning Delivered at last')`)
      await evaluate(nextFrames)
      const polledOnceDelivered = statusRequests
      await advanceClock(2000)
      assert.equal(statusRequests, polledOnceDelivered, 'Once the stream delivers, the library polls no status')
      eventStreamServed = false
      endEventStreams()
      statusOverrides = {}
      await reload()
      await wait(`document.querySelector('[aria-label="Library results"] article')`)
      console.log('PASS behind a buffering proxy the library polls the status until the event stream delivers')

      eventStreamServed = true
      await send('Page.navigate', { url: 'about:blank' })
      for (let attempt = 0; attempt < 100 && eventStreams.size; attempt++) await pause(50)
      const other = await openTab(base)
      await other.wait(`document.querySelector('[aria-label="Library results"] article')`)
      for (let attempt = 0; attempt < 100 && !eventStreams.size; attempt++) await pause(50)
      const otherStream = [...eventStreams][0]
      assert.ok(otherStream, 'The other tab opens the event stream')
      await send('Page.navigate', { url: base })
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 2`)
      await pause(250)
      assert.deepEqual([...eventStreams], [otherStream], 'Two open tabs hold one event stream')
      statusOverrides = { running: true, progress: 1, total: 4, message: 'Scanning Shared anime', trigger: 'manual' }
      sendStatusEvent()
      await wait(`document.body.textContent.includes('Scanning Shared anime')`)
      await other.wait(`document.body.textContent.includes('Scanning Shared anime')`)

      await other.close()
      for (let attempt = 0; attempt < 100 && [...eventStreams].every(stream => stream === otherStream); attempt++)
        await pause(50)
      assert.ok(
        eventStreams.size === 1 && !eventStreams.has(otherStream),
        'Closing the tab that holds the stream hands it to the other tab',
      )
      statusOverrides = { ...statusOverrides, progress: 2, message: 'Scanning Handed over anime' }
      sendStatusEvent()
      await wait(`document.body.textContent.includes('Scanning Handed over anime')`)
      eventStreamServed = false
      endEventStreams()
      statusOverrides = {}
      await reload()
      await wait(`document.querySelector('[aria-label="Library results"] article')`)
      console.log('PASS two tabs share one event stream, and closing the tab that holds it hands it to the other')

      eventStreamServed = true
      await reload()
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 2`)
      for (let attempt = 0; attempt < 100 && !eventStreams.size; attempt++) await pause(50)
      statusOverrides = { running: true, progress: 1, total: 4, message: 'Scanning Seen anime', trigger: 'manual' }
      for (const stream of eventStreams) stream.write(`id: 41\n${statusEvent()}`)
      await wait(`document.body.textContent.includes('Scanning Seen anime')`)
      await setPageHidden(true)
      for (let attempt = 0; attempt < 200 && eventStreams.size; attempt++) await pause(10)
      assert.equal(eventStreams.size, 0, 'Hiding the only tab closes the event stream')
      await evaluate(nextFrames)
      const hiddenFrom = apiRequests.length
      statusOverrides = { ...statusOverrides, progress: 3, message: 'Scanning Missed anime' }
      await advanceClock(3500)
      assert.deepEqual(
        apiRequests.slice(hiddenFrom).map(request => request.path),
        [],
        'A hidden tab makes no request, even while a scan runs',
      )
      await setPageHidden(false)
      await wait(`document.body.textContent.includes('Scanning Missed anime')`)
      for (let attempt = 0; attempt < 200 && !eventStreams.size; attempt++) await pause(10)
      assert.equal(eventStreams.size, 1, 'Showing the tab opens the event stream again')
      await advanceClock(2000)
      const resumed = apiRequests.slice(hiddenFrom)
      assert.deepEqual(
        resumed.filter(request => request.path === '/api/events').map(request => request.query.get('last_event_id')),
        ['41'],
        'The stream resumes after the last event the tab saw',
      )
      assert.equal(
        resumed.filter(request => request.path === '/api/status').length,
        1,
        'Showing the tab reads the status once to catch up',
      )
      eventStreamServed = false
      endEventStreams()
      statusOverrides = {}
      await reload()
      await wait(`document.querySelector('[aria-label="Library results"] article')`)
      console.log(
        'PASS a hidden tab closes the event stream and asks nothing, and showing it resumes the stream and catches up',
      )
    }
  }

  if (runsPart(2)) {
    {
      eventStreamServed = true
      await reload()
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 2`)
      for (let attempt = 0; attempt < 200 && !eventStreams.size; attempt++) await pause(10)
      assert.equal(eventStreams.size, 1, 'The library opens one event stream')
      await evaluate(nextFrames)
      const requestsBefore = apiRequests.length
      const before = bulkState
      const streamedUnit = (index: number): DownloadUnitEntry => ({
        unit_id: `torrent:${String(index).repeat(40)}`,
        protocol: 'torrent',
        source_hash: String(index).repeat(40),
        label: `Streamed release ${index}`,
        selections: [{ key: 'streamed', release: 0 }],
      })
      const units = [streamedUnit(1), streamedUnit(2)]
      const operations = `(document.querySelector('[aria-label="Application operations"]')?.textContent ?? '')`
      bulkState = {
        ...before,
        id: 'streamed-job',
        finished: false,
        pending: units,
        added: [],
        existing: [],
        failures: [],
      }
      sendDownloadJobEvent()
      await wait(`${operations}.includes('0 sent · 2 pending')`)
      await advanceClock(1000)
      bulkState = { ...bulkState, pending: units.slice(1), added: units.slice(0, 1) }
      sendDownloadJobEvent()
      await wait(`${operations}.includes('1 sent · 1 pending')`)
      bulkState = { ...bulkState, finished: true, pending: [], added: units }
      sendDownloadJobEvent()
      await wait(`${operations}.includes('2 sent') && !${operations}.includes('pending')`)
      assert.deepEqual(
        apiRequests.slice(requestsBefore).filter(request => request.path.startsWith('/api/download-jobs')),
        [],
        'While the event stream is connected the library reads no bulk job',
      )
      bulkState = before
      eventStreamServed = false
      endEventStreams()
      await reload()
      await wait(`document.querySelector('[aria-label="Library results"] article')`)
      console.log('PASS bulk download progress and its outcome arrive over the event stream with no job polls')
    }

    {
      const resultsText = String(await evaluate(`fetch('/api/results').then(response => response.text())`))
      assert.doesNotMatch(resultsText, /"files":|search_titles/, 'The browser reads the slim library results')
      assert.match(resultsText, /"file_count":/)
      titleFilesRequests.length = 0
      let answerFiles = () => {}
      titleFilesHeld = new Promise<void>(resolve => (answerFiles = resolve))
      const detailsButton = `document.querySelector('button[aria-label="Details for Example anime"]')`
      await evaluate(`${detailsButton}.focus()`)
      for (let attempt = 0; attempt < 100 && !titleFilesRequests.length; attempt++) await pause(20)
      assert.deepEqual(titleFilesRequests, ['Sonarr:item1'], 'Reaching the Details button prefetches the manifest')
      await evaluate(`${detailsButton}.click()`)
      await wait(`document.querySelector('.anime-details-body .release-row')`)
      assert.ok(
        await evaluate(
          `(() => { const row = document.querySelector('.release-row'); return row.querySelector('.release-sizes dd').textContent === '120 B' && row.querySelector('.release-send-facts').textContent.startsWith('1 selected file') && row.querySelector('.release-download-button') && row.querySelector('.release-files-loading')?.textContent === 'Loading files…' && !row.querySelector('details') })()`,
        ),
        'Release details show the release and its send at once, and only the files wait',
      )
      assert.deepEqual(titleFilesRequests, ['Sonarr:item1'], 'Opening Details reuses the request on its way')
      answerFiles()
      titleFilesHeld = null
      await wait(`document.querySelector('.release-row details > summary')`)
      assert.equal(await evaluate(`document.querySelector('.release-files-loading')`), null)
      await evaluate(`document.querySelector('.release-row details > summary').click()`)
      await wait(`document.querySelector('.release-row details').open`)
      assert.deepEqual(
        await evaluate(
          `[...document.querySelectorAll('.release-row ul[aria-label="Example selected files"] li')].map(file => file.textContent)`,
        ),
        ['01.mkv120 B'],
        "Expanding the file list shows the manifest's files",
      )
      await key('Escape')
      await wait(`!document.querySelector('dialog')`)
      await evaluate(`${detailsButton}.click()`)
      await wait(`document.querySelector('.release-row details > summary')`)
      assert.deepEqual(titleFilesRequests, ['Sonarr:item1'], 'Reopening Details reuses the manifest of this revision')
      await key('Escape')
      await wait(`!document.querySelector('dialog')`)

      titleFilesFailures = Number.POSITIVE_INFINITY
      const resultsBefore = resultRequests
      revision++
      await pollStatusNow()
      for (
        let attempt = 0;
        attempt < 150 &&
        (resultRequests === resultsBefore ||
          apiRequests.some(request => request.path === '/api/results' && !request.answered));
        attempt++
      )
        await pause(20)
      assert.ok(resultRequests > resultsBefore, 'The new revision reads the results again')
      await evaluate(`${detailsButton}.click()`)
      await wait(`document.querySelector('.release-row .release-files-failed button')`)
      assert.ok(titleFilesRequests.length >= 2, 'A new revision asks for the manifest again')
      assert.ok(
        await evaluate(
          `document.querySelector('.release-row .release-files-failed').textContent.includes('Fixture files unavailable') && document.querySelector('.release-row .release-sizes dd').textContent === '120 B'`,
        ),
        'A failed manifest leaves the rest of the release in place',
      )
      titleFilesFailures = 0
      const askedBeforeRetry = titleFilesRequests.length
      await evaluate(`document.querySelector('.release-row .release-files-failed button').click()`)
      await wait(`document.querySelector('.release-row details > summary')`)
      assert.equal(titleFilesRequests.length, askedBeforeRetry + 1, 'Retry asks once more')
      await key('Escape')
      await wait(`!document.querySelector('dialog')`)
      console.log('PASS Release details load the title manifest on demand, keep it per revision, and retry a failure')
    }

    await evaluate(
      `(() => { const button = document.querySelector('button[aria-label="Details for Example anime"]'); button.focus(); button.click() })()`,
    )
    await wait(`document.querySelector('.anime-details-body .release-row')`)
    assert.ok(
      await evaluate(
        `document.querySelector('.release-row .release-sizes dd').textContent === '120 B' && document.querySelector('.release-row .release-send-facts').textContent.startsWith('1 selected file')`,
      ),
      'Details use selected-file bytes rather than the full 200 B release',
    )
    await wait(`document.querySelector('.release-row details > summary')`)
    await evaluate(`document.querySelector('.release-row details').querySelector('summary').click()`)
    assert.ok(
      await evaluate(
        `document.querySelector('.release-row').textContent.includes('Full release') && document.querySelector('.release-row').textContent.includes('200 B') && document.querySelector('.release-row').textContent.includes('Download size')`,
      ),
      'The full release size stays separate from the labelled download size',
    )
    assert.ok(
      await evaluate(`document.querySelector('.release-row ul').textContent.includes('01.mkv')`),
      'Selected filenames can be inspected before download',
    )
    await wait(`document.querySelector('.release-row [role=progressbar][aria-label][aria-valuenow]')`)
    assert.equal(
      await evaluate(`[...document.querySelectorAll('dialog[open] button[aria-label^="Pause download"]')].length`),
      1,
      'Only the release with a live transfer offers client controls',
    )
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    assert.deepEqual(
      await evaluate(
        `(() => { const { width, height } = document.querySelector('dialog[open] button[aria-label^="Pause download"]').getBoundingClientRect(); return [width, height] })()`,
      ),
      [44, 44],
      'Download controls are full touch targets on a phone',
    )
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    let answerControl!: () => void
    controlGate = new Promise(resolve => {
      answerControl = resolve
    })
    await evaluate(`document.querySelector('dialog[open] button[aria-label^="Pause download"]').click()`)
    await wait(
      `document.querySelector('[aria-label="Active downloads"]')?.textContent.includes('qBittorrent · Paused')`,
    )
    assert.equal(progressMode, 'downloading', 'The pause showed before the server applied it')
    assert.deepEqual(controlRequests.at(-1), { record_id: progressRecord(), action: 'pause', delete_files: false })
    answerControl()
    controlGate = null
    await wait(`document.querySelector('dialog[open] button[aria-label^="Resume download"]:not([disabled])')`)
    await evaluate(`document.querySelector('dialog[open] button[aria-label^="Resume download"]').click()`)
    await wait(
      `document.querySelector('[aria-label="Active downloads"]')?.textContent.includes('qBittorrent · Downloading')`,
    )
    assert.equal(last(controlRequests).action, 'resume')
    assert.ok(
      await evaluate(
        `document.querySelector('.release-row [role=progressbar]').getAttribute('aria-valuetext') === 'Downloading · 50.0%'`,
      ),
      'Progress rows name the client state and percentage',
    )
    const unreachable = 'qBittorrent could not be reached; showing the last known state.'
    progressOverrides = { [progressRecord()]: { ...progressFor(), error: unreachable } }
    await refreshDownloadProgress()
    await wait(`document.querySelector('dialog[open]')?.textContent.includes(${JSON.stringify(unreachable)})`)
    progressOverrides = null
    await refreshDownloadProgress()
    await wait(`!document.querySelector('dialog[open]')?.textContent.includes(${JSON.stringify(unreachable)})`)
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    await wait(`document.activeElement.getAttribute('aria-label') === 'Details for Example anime'`)
    assert.equal(
      await evaluate(`document.activeElement.getAttribute('aria-label')`),
      'Details for Example anime',
      'Closing details restores focus',
    )
    const savedFileMetadata = example.releases[0].torrent_files
    delete example.releases[0].torrent_files
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    await evaluate(`document.querySelector('button[aria-label="Details for Example anime"]').click()`)
    await wait(`document.querySelector('.release-row')`)
    assert.ok(
      await evaluate(
        `document.querySelector('.release-row .release-sizes dd').textContent === 'Size unavailable' && document.querySelector('.release-row .release-send-facts').textContent.startsWith('1 selected file')`,
      ),
      'Missing file metadata never presents the full-release fallback as selected-file bytes',
    )
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    example.releases[0].torrent_files = savedFileMetadata
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    console.log('PASS details file scope, missing-metadata uncertainty, progress semantics, and focus restoration')

    example.releases[1].bundled_specials = [{ episode: 1, title: 'Eris the Goblin Slayer', file: '02.mkv' }]
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    await evaluate(`document.querySelector('button[aria-label="Details for Example anime"]').click()`)
    await wait(`document.querySelectorAll('.release-row').length === 2`)
    await wait(`!document.querySelector('.release-files-loading')`)
    assert.ok(
      await evaluate(
        `(() => { const [example, alternative] = document.querySelectorAll('.release-row'); return !example.querySelector('.release-bundled') && alternative.querySelector('.release-bundled')?.textContent === 'Includes the special S00E01 Eris the Goblin Slayer, counted in the download size.' })()`,
      ),
      'Release details name a bundled special by its Sonarr number and title',
    )
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    delete example.releases[1].bundled_specials
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    console.log('PASS release details name bundled specials')

    const progressBeforeDetailsReview = progressMode
    progressMode = 'absent'
    fixtureResults = [
      seasonResult({
        ...example,
        status: 'best',
        have: ['Example'],
        releases: [{ ...release('Example', 'a'), ownership: 'named' }],
        parts: [{ settled: true, holders: ['Example'] }],
      }),
      {
        ...example,
        key: 'Sonarr:1:2:Example',
        season: 2,
        notes: 'Fixture recommendation: inspect the source and subtitle choices before downloading.',
        releases: [release('Example', 'b')],
      },
      {
        ...example,
        key: 'Radarr:2:0:movie',
        library_key: 'Radarr:item2',
        group_id: 2,
        anilist_id: 2,
        arr: 'Radarr',
        season: 0,
        title: 'Fixture movie',
        releases: [release('Example', 'b')],
      },
    ]
    revision++
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    await evaluate(`document.querySelector('button[aria-label="Details for Example anime"]').click()`)
    await wait(`document.querySelector('.details-index')`)
    assert.ok(
      await evaluate(
        `document.querySelector('.details-season-disclosure') && !document.querySelector('.details-season-disclosure').open && document.querySelector('.details-season-disclosure > summary').textContent.includes('Your release: Example')`,
      ),
      'Owned releases remain visible while season details start collapsed',
    )
    assert.ok(
      await evaluate(
        `document.querySelectorAll('.details-season-disclosure')[1].open && !document.querySelector('.release-row[data-owned]')?.closest('details').open`,
      ),
      'The season with an upgrade opens with Details; the owned one stays compact',
    )
    const sendsBeforeRedownload = singleRequests.length
    await evaluate(`document.querySelector('.details-season-disclosure > summary').click()`)
    await evaluate(
      `(() => { const button = document.querySelector('.release-row[data-owned] .release-download-button'); button.focus(); button.click() })()`,
    )
    await wait(`document.activeElement?.textContent.trim() === 'Re-download anyway'`)
    assert.ok(
      await evaluate(
        `document.querySelector('.release-row[data-owned] .release-alert').textContent.includes('You already have this release') && document.querySelector('.release-row[data-owned] .release-download-button').disabled`,
      ),
      'Re-downloading an owned release asks first',
    )
    await evaluate(
      `[...document.querySelectorAll('.release-row[data-owned] .release-alert button')].find(button => button.textContent.trim() === 'Keep current files').click()`,
    )
    await wait(`!document.querySelector('.release-row[data-owned] .release-alert')`)
    assert.equal(singleRequests.length, sendsBeforeRedownload, 'Keeping current files sends nothing')
    await wait(`document.activeElement?.matches('.release-row[data-owned] .release-download-button')`)
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 900, deviceScaleFactor: 1, mobile: true })
    await evaluate(`document.documentElement.style.fontSize='32px'`)
    await pause(150)
    assert.ok(
      await evaluate(
        `(() => { const body = document.querySelector('.anime-details-body'); return body.scrollWidth <= body.clientWidth + 1 && body.clientHeight >= innerHeight * .35 })()`,
      ),
      'Enlarged text keeps a usable reading area without horizontal overflow',
    )
    await evaluate(`document.querySelector('.details-index button').click()`)
    await wait(`document.activeElement.getAttribute('aria-label') === 'Season 2'`)
    assert.ok(
      await evaluate(`document.querySelector('.anime-details-header').getBoundingClientRect().top >= 0`),
      'Season navigation keeps the title and close control in view',
    )
    assert.ok(
      await evaluate(
        `(() => { const season = document.activeElement; return Boolean(season.querySelector('.release-notes').compareDocumentPosition(season.querySelector('.release-row')) & Node.DOCUMENT_POSITION_FOLLOWING) && season.querySelector('[data-ignore-control="season"] button[aria-expanded]').textContent === 'Ignore Season 2' })()`,
      ),
      'Upgrade navigation lands at recommendation evidence and a clear ignore action',
    )
    await key('Escape')
    await evaluate(`document.querySelector('button[aria-label="Details for Fixture movie"]').click()`)
    await wait(`document.querySelector('dialog[open] section[aria-label="Movie"]')`)
    assert.ok(
      await evaluate(
        `document.querySelector('dialog[open] .details-season-name').textContent === 'Movie' && document.querySelector('dialog[open] .details-season-disclosure').open && !document.querySelector('dialog[open]').textContent.includes('Season 0')`,
      ),
      'Movie details use movie terminology',
    )
    await key('Escape')
    fixtureResults = null
    progressMode = progressBeforeDetailsReview
    revision++
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    console.log(
      'PASS enlarged-text details, owned summaries, upgrade navigation, recommendation order, bulk scope, and movie terminology',
    )

    const beforeOverviewProgress = progressMode
    progressMode = 'absent'
    const overviewFields = (number: number, cours = 0): FixtureItem => ({
      ...example,
      key: `Sonarr:overview:${number}`,
      group_id: 1,
      season: number,
      status: 'best',
      have: [number === 1 ? 'FLE' : 'sam'],
      precise_part_ownership: true,
      releases: cours
        ? Array.from({ length: cours }, (_, i) => ({
            ...release('sam', 'a'),
            selected_files: [i === 1 ? '02.mkv' : '01.mkv'],
            part: `Cour ${i + 1}`,
            ownership: 'named' as const,
          }))
        : [{ ...release(number === 1 ? 'FLE' : 'sam', 'a'), ownership: 'named' as const }],
    })
    const overviewSeason = (number: number, cours = 0): FixtureItem =>
      seasonResult({
        ...overviewFields(number, cours),
        parts: (cours ? Array.from({ length: cours }, (_, i) => `Cour ${i + 1}`) : ['']).map(key => ({
          key,
          notes: key ? `Source notes for ${key}` : `Season ${number} notes`,
          settled: true,
          holders: [number === 1 ? 'FLE' : 'sam'],
        })),
      })
    fixtureResults = [overviewSeason(1), overviewSeason(2), overviewSeason(3, 2), overviewSeason(4, 3)]
    revision++
    for (const width of [1920, 1440, 390, 320]) {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: width < 900,
      })
      await reload()
      await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
      await click('Compare')
      await wait(`document.querySelectorAll('.library-comparison .season-badge').length === 4`)
      await evaluate(`document.querySelectorAll('.library-comparison .season-badge')[3].click()`)
      await wait(`document.querySelectorAll('.season-comparison .details-cour').length === 3`)
      assert.equal(await evaluate(`document.querySelectorAll('.season-comparison .release-notes').length`), 0)
      assert.equal(
        await evaluate(
          `document.querySelector('.season-comparison .details-cour .details-current-release strong')?.textContent`,
        ),
        'sam',
      )
      if (width === 1920) {
        assert.equal(
          await evaluate(`document.querySelector('.season-badge[aria-pressed=true] .comparison-status').innerText`),
          'Best owned',
        )
        await evaluate(`document.querySelector('.library-comparison .season-badge').click()`)
        await wait(`document.querySelector('.season-comparison .release-row')?.innerText.includes('FLE')`)
        assert.equal(
          await evaluate(`document.querySelector('.season-comparison .release-notes p').innerText`),
          'Season 1 notes',
        )
        assert.equal(await evaluate(`document.querySelectorAll('.season-comparison .release-row').length`), 1)
        await evaluate(`document.querySelectorAll('.library-comparison .season-badge')[3].click()`)
        await wait(`document.querySelectorAll('.season-comparison .details-cour').length === 3`)
      }
      await evaluate(`document.querySelector('.season-comparison .details-cour > summary').click()`)
      await wait(`document.querySelector('.season-comparison .release-row details > summary')`)
      assert.equal(
        await evaluate(
          `document.querySelector('.season-comparison .details-cour[open] .release-notes[open] p').innerText`,
        ),
        'Source notes for Cour 1',
      )
      if (width === 1920) {
        await evaluate(`document.querySelector('.season-comparison .release-notes summary').focus()`)
        await key('Enter')
        await wait(`!document.querySelector('.season-comparison .release-notes').open`)
        await key('Enter')
        await wait(`document.querySelector('.season-comparison .release-notes').open`)
      }
      await evaluate(`document.querySelector('.season-comparison .release-row details > summary').click()`)
      await wait(
        `document.querySelector('.season-comparison ul[aria-label="sam selected files"] li')?.textContent.includes('01.mkv')`,
      )
      assert.ok(
        await evaluate(
          `['.comparison-layout', '.library-comparison', '.season-comparison', '.season-comparison .release-row'].every(selector => {
            const element = document.querySelector(selector)
            return element.scrollWidth <= element.clientWidth + 1
          }) && !document.querySelector('dialog[open]')`,
        ),
      )
      await capture(`library-comparison-${width}`)
      await click('Browse')
      await click('Details')
      await wait(`document.querySelector('.details-verdict[data-quality="best"]')`)
      assert.equal(
        await evaluate(`document.querySelector('.details-verdict h3').textContent`),
        'Best releases owned for all 4 seasons',
      )
      assert.ok(
        await evaluate(`[...document.querySelectorAll('.details-season-disclosure')].every(details => !details.open)`),
        'Seasons start compact',
      )
      assert.deepEqual(
        await evaluate(
          `(() => { const body = document.querySelector('.anime-details-body'); return { parts: body.querySelectorAll('.details-cour').length, releases: body.querySelectorAll('.release-row').length, files: body.querySelectorAll('.release-row ul[aria-label$=" files"] li').length } })()`,
        ),
        { parts: 0, releases: 0, files: 0 },
        'Collapsed seasons hold none of their parts, releases or files',
      )
      assert.ok(
        await evaluate(
          `[...document.querySelectorAll('.details-season-disclosure > summary')].every(summary => summary.getClientRects().length && summary.textContent.includes('Your release') && summary.querySelector('strong')?.textContent)`,
        ),
        'Every owned group stays visible in the collapsed overview',
      )
      assert.ok(
        await evaluate(
          `(() => { const summary = document.querySelectorAll('.details-season-disclosure > summary')[3]; return summary.textContent.includes('Cour 1: sam') && summary.textContent.includes('Cour 2: sam') && summary.textContent.includes('Cour 3: sam') })()`,
        ),
        'Split summaries retain each cour release',
      )
      assert.ok(
        await evaluate(
          `document.querySelector('.anime-details-body').scrollWidth <= document.querySelector('.anime-details-body').clientWidth + 1`,
        ),
        'Release overview fits the viewport',
      )
      await capture(`details-overview-${width}`)
      await evaluate(`document.querySelectorAll('.details-season-disclosure > summary')[2].focus()`)
      await key('Enter')
      await wait(`document.querySelectorAll('.details-season-disclosure')[2].open`)
      assert.equal(await evaluate(`document.querySelectorAll('.anime-details-body .release-notes').length`), 0)
      await evaluate(`document.querySelector('.details-cour > summary').focus()`)
      await key('Enter')
      await wait(`document.querySelector('.details-cour').open`)
      assert.ok(
        await evaluate(
          `document.querySelectorAll('.details-season-disclosure')[2].open && !document.querySelectorAll('.details-cour')[1].open`,
        ),
        'Cours expand independently without closing their season',
      )
      assert.ok(
        await evaluate(`document.querySelector('.details-cour .release-row').getClientRects().length > 0`),
        'Cour expansion exposes the real release and download controls',
      )
      assert.deepEqual(
        await evaluate(
          `[...document.querySelectorAll('.details-cour')].map(part => ({ releases: part.querySelectorAll('.release-row').length, files: part.querySelectorAll('ul[aria-label$=" files"] li').length }))`,
        ),
        [
          { releases: 1, files: 0 },
          { releases: 0, files: 0 },
        ],
        'An expanded part mounts its releases, a collapsed one none, and file lists wait to be expanded',
      )
      await evaluate(`document.querySelector('.details-cour .release-row details > summary').focus()`)
      await key('Enter')
      await wait(`document.querySelector('.details-cour .release-row details').open`)
      assert.deepEqual(
        await evaluate(
          `[...document.querySelectorAll('.details-cour .release-row ul[aria-label="sam selected files"] li')].map(file => file.textContent)`,
        ),
        ['01.mkv120 B'],
        'Expanding a file list mounts its files',
      )
      await capture(`details-cour-${width}`)
      await evaluate(`document.querySelectorAll('.details-cour > summary')[1].click()`)
      await wait(`document.querySelectorAll('.details-cour[open] .release-row').length === 2`)
      assert.deepEqual(
        await evaluate(
          `[...document.querySelectorAll('.details-cour[open]')].map(part => [
            part.querySelector('summary .cour-episodes')?.innerText,
            part.querySelector('.release-notes[open] p')?.innerText,
            part.querySelector('.release-row').getAttribute('aria-label'),
            part.scrollWidth <= part.clientWidth + 1
          ])`,
        ),
        [
          ['Ep 1', 'Source notes for Cour 1', 'S03 · Cour 1 · sam', true],
          ['Ep 2', 'Source notes for Cour 2', 'S03 · Cour 2 · sam', true],
        ],
        'Both open cours distinguish releases by the same group and fit the panel',
      )
      await key('Escape')
      await wait(`!document.querySelector('dialog[open]')`)
      const landing = await evaluate<{ seasons: number; open: boolean; inView: boolean; focused: boolean }>(
        `new Promise(resolve => {
          const observer = new MutationObserver(() => {
            const body = document.querySelector('.anime-details-body')
            if (!body) return
            observer.disconnect()
            const section = body.querySelectorAll('.details-season')[3]
            const frame = body.getBoundingClientRect()
            const box = section?.getBoundingClientRect()
            resolve({
              seasons: body.querySelectorAll('.details-season').length,
              open: Boolean(section?.querySelector(':scope > .details-season-disclosure').open),
              // At the top of the body, or as near it as the body scrolls.
              inView:
                Boolean(box) &&
                box.top >= frame.top - 1 &&
                box.top < frame.bottom &&
                (box.top - frame.top <= 1 || body.scrollTop >= body.scrollHeight - body.clientHeight - 1),
              focused: document.activeElement === section,
            })
          })
          observer.observe(document.body, { childList: true, subtree: true })
          document.querySelectorAll('.library-card-seasons .season-badge')[3].click()
        })`,
      )
      assert.deepEqual(
        landing,
        { seasons: 4, open: true, inView: true, focused: true },
        'A season badge opens Details on its season, expanded and in view, on the first frame',
      )
      assert.deepEqual(
        await evaluate(
          `(() => { const dialog = document.querySelector('dialog[open]'); const blurred = [dialog, ...dialog.querySelectorAll('*')].filter(element => getComputedStyle(element).backdropFilter !== 'none'); const backdrop = getComputedStyle(document.querySelector('.details-backdrop')); return { blurred: blurred.map(element => element.classList[0]), fades: backdrop.transitionProperty } })()`,
        ),
        { blurred: ['details-backdrop'], fades: 'opacity' },
        'Details have one static backdrop blur, and their backdrop fades by opacity alone',
      )
      await key('Escape')
      await wait(`!document.querySelector('dialog[open]')`)
    }
    progressOverrides = {
      'record-part': {
        ...progressFor(),
        record_id: 'record-part',
        source_hash: 'a'.repeat(40),
        native_id: 'a'.repeat(40),
        season: 4,
        part: 'Cour 2',
        release_group: 'sam',
        associations: [{ key: 'Sonarr:overview:4', release: 1 }],
      },
    }
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    await click('Details')
    await wait(`document.querySelectorAll('.details-season-disclosure')[3]?.querySelectorAll('.details-cour')[1]?.open`)
    assert.deepEqual(
      await evaluate(
        `(() => { const seasons = [...document.querySelectorAll('.details-season-disclosure')]; return { seasons: seasons.map(season => season.open), parts: [...seasons[3].querySelectorAll('.details-cour')].map(part => ({ open: part.open, releases: part.querySelectorAll('.release-row').length, progress: part.querySelectorAll('.release-row [role="progressbar"]').length })) } })()`,
      ),
      {
        seasons: [false, false, false, true],
        parts: [
          { open: false, releases: 0, progress: 0 },
          { open: true, releases: 1, progress: 1 },
          { open: false, releases: 0, progress: 0 },
        ],
      },
      'Download activity opens the season and the part of its release, mounted with their progress',
    )
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    progressOverrides = null
    fixtureResults[2] = seasonResult({
      ...overviewFields(3, 2),
      status: 'partial',
      upgrade_available: true,
      releases: [
        { ...fixtureResults[2].releases[0], target: true },
        { ...fixtureResults[2].releases[1], ownership: 'partial' },
      ],
      parts: [
        { key: 'Cour 1', settled: true, holders: ['sam'] },
        { key: 'Cour 2', holders: [], partialHolders: ['sam'] },
        { key: 'Cour 3', outcome: 'not_listed' },
      ],
    })
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    await click('Details')
    await wait(`document.querySelector('.details-verdict[data-quality="upgrade"]')`)
    assert.ok(
      await evaluate(
        `document.querySelectorAll('.details-season-disclosure > summary')[2].textContent.includes('Partially on SeaDex')`,
      ),
      'Partial coverage stays explicit',
    )
    await evaluate(`document.querySelectorAll('.details-season-disclosure > summary')[2].click()`)
    assert.equal(
      await evaluate(
        `document.querySelectorAll('.details-cour > summary .details-quality')[1].getAttribute('data-quality')`,
      ),
      'upgrade',
      'A group found in incomplete cour files is not presented as fully owned',
    )
    assert.equal(
      await evaluate(`document.querySelectorAll('.details-cour > summary .details-quality')[2].textContent`),
      'Not on SeaDex',
      'Unavailable cours remain in the overview',
    )

    const thirdSeason = `document.querySelectorAll('.details-season-disclosure')[2]`
    const courControl = `${thirdSeason}.querySelector('[data-ignore-control="Cour 1"]')`
    const courToggle = `${courControl}.querySelector('button[aria-expanded]')`
    const courChoices = `[...(${courControl}.querySelector('[role="group"]')?.querySelectorAll('button') ?? [])]`
    const courReads = (text: string) =>
      `${courToggle}.textContent === ${JSON.stringify(text)} && !${courToggle}.disabled`
    const chooseForCour = async (text: string) => {
      await evaluate(`${courToggle}.click()`)
      await wait(`${courChoices}.some(choice => choice.textContent === ${JSON.stringify(text)} && !choice.disabled)`)
      await evaluate(`${courChoices}.find(choice => choice.textContent === ${JSON.stringify(text)}).click()`)
    }
    const toastSays = (text: string) =>
      `[...document.querySelectorAll('[role="status"], [role="alert"]')].some(toast => toast.textContent.includes(${JSON.stringify(text)}))`
    const dismissNotices = () =>
      evaluate(`document.querySelectorAll('[aria-label="Dismiss notification"]').forEach(button => button.click())`)
    const ruleReads = ['/api/exclusions', '/api/results', '/api/download-space']
    const askedSinceRule = (start: number) =>
      ruleReads.map(path => apiRequests.slice(start).filter(request => request.path === path).length)
    await evaluate(
      `(() => { const cour = ${thirdSeason}.querySelector('.details-cour'); if (!cour.open) cour.querySelector('summary').click() })()`,
    )
    await wait(courReads('Ignore Cour 1'))
    await evaluate(`${courToggle}.click()`)
    await wait(`${courChoices}.length > 0`)
    assert.deepEqual(
      await evaluate(`${courChoices}.map(choice => choice.textContent)`),
      ['Ignore until SeaDex changes', 'Ignore always'],
      'Both kinds are offered, until SeaDex changes first, and nothing to restore',
    )
    await evaluate(`${courToggle}.click()`)
    await wait(`${courChoices}.length === 0`)
    const cour2Control = `${thirdSeason}.querySelector('[data-ignore-control="Cour 2"]')`
    const seasonWasOpen = await evaluate(`${thirdSeason}.open`)
    await evaluate(
      `(() => { const season = ${thirdSeason}; if (!season.open) season.querySelector('summary').click(); const cour = season.querySelectorAll('.details-cour')[1]; if (!cour.open) cour.querySelector('summary').click() })()`,
    )
    await wait(`${cour2Control}?.querySelector('button[aria-expanded]')`)
    await evaluate(`${cour2Control}.querySelector('button[aria-expanded]').click()`)
    await wait(`${cour2Control}.querySelector(':scope [role="group"] button')`)
    assert.deepEqual(
      await evaluate(
        `(() => { const choice = ${cour2Control}.querySelector(':scope [role="group"] button'); const reason = document.getElementById(choice.getAttribute('aria-describedby') || ''); return { text: choice.textContent, disabled: choice.disabled, reason: reason?.checkVisibility() ? reason.textContent : null } })()`,
      ),
      {
        text: 'Ignore until SeaDex changes',
        disabled: true,
        reason: 'SeaDex lists no target here to wait on a change of.',
      },
      'A part with no target says why it cannot be ignored until SeaDex changes, in visible text tied to the choice',
    )
    await evaluate(`${cour2Control}.querySelector('button[aria-expanded]').click()`)
    await wait(`!${cour2Control}.querySelector(':scope [role="group"]')`)
    if (!seasonWasOpen) await evaluate(`${thirdSeason}.querySelector('summary').click()`)

    let answerRule!: () => void
    exclusionHeld = new Promise<void>(resolve => {
      answerRule = resolve
    })
    let ruleRequestsBefore = apiRequests.length
    await dismissNotices()
    await chooseForCour('Ignore until SeaDex changes')
    await wait(`${courToggle}.textContent === 'Cour 1 ignored until SeaDex changes'`)
    assert.equal(
      apiRequests.slice(ruleRequestsBefore).find(request => request.path === '/api/exclusions')?.answered,
      false,
      'The cour shows ignored before the server answers',
    )
    answerRule()
    exclusionHeld = null
    await wait(toastSays('Cour 1 ignored until SeaDex changes'))
    assert.deepEqual(exclusionRequests.at(-1), {
      library_key: example.library_key,
      season: 3,
      part: 'Cour 1',
      excluded: true,
      kind: 'until_targets_change',
    })
    await pollStatusNow()
    assert.deepEqual(
      askedSinceRule(ruleRequestsBefore),
      [1, 0, 0],
      'One ignore request, and no results or free-space read, across the next status poll',
    )
    assert.ok(await evaluate(courReads('Cour 1 ignored until SeaDex changes')), 'The cour stays ignored after the poll')
    assert.ok(
      await evaluate(
        `${thirdSeason}.querySelector('.details-cour > summary').textContent.includes('Ignored until SeaDex changes')`,
      ),
      'The cour’s summary says which kind of ignore is set',
    )

    ruleRequestsBefore = apiRequests.length
    await dismissNotices()
    await chooseForCour('Ignore always')
    await wait(`${courReads('Cour 1 ignored')} && ${toastSays('Cour 1 ignored')}`)
    assert.equal(exclusionRequests.at(-1)?.kind, 'always')
    await evaluate(`${courToggle}.click()`)
    await wait(`${courChoices}.length > 0`)
    assert.deepEqual(
      await evaluate(`${courChoices}.map(choice => [choice.textContent, choice.getAttribute('aria-pressed')])`),
      [
        ['Ignore until SeaDex changes', 'false'],
        ['Ignore always', 'true'],
        ['Restore', null],
      ],
      'An ignored cour shows the kind set and offers Restore',
    )
    await evaluate(`${courToggle}.click()`)
    await dismissNotices()
    await chooseForCour('Restore')
    await wait(`${courReads('Ignore Cour 1')} && ${toastSays('Cour 1 restored')}`)
    assert.equal(exclusionRequests.at(-1)?.excluded, false)
    await pollStatusNow()
    assert.deepEqual(
      askedSinceRule(ruleRequestsBefore),
      [2, 0, 0],
      'One request each to switch and restore, and no results or free-space read, across the next status poll',
    )

    failExclusion = true
    ruleRequestsBefore = apiRequests.length
    await chooseForCour('Ignore always')
    await wait(`${toastSays('Could not update the ignore')} && ${courReads('Ignore Cour 1')}`)
    assert.deepEqual(askedSinceRule(ruleRequestsBefore), [1, 0, 0], 'A refused ignore is taken back without a reload')
    failExclusion = false

    statusOverrides = { running: true, message: 'Scanning library' }
    await pollStatusNow()
    ruleRequestsBefore = apiRequests.length
    await chooseForCour('Ignore always')
    await wait(`${courToggle}.textContent === 'Cour 1 ignored'`)
    for (let attempt = 0; attempt < 150 && !askedSinceRule(ruleRequestsBefore)[1]; attempt++) await pause(20)
    assert.ok(askedSinceRule(ruleRequestsBefore)[1] > 0, 'An ignore during a scan reads the results again')
    assert.ok(
      await evaluate(`${courToggle}.textContent === 'Cour 1 ignored'`),
      'The results read again keep the cour ignored',
    )
    statusOverrides = {}
    await pollStatusNow()
    await wait(courReads('Cour 1 ignored'))
    await chooseForCour('Restore')
    await wait(courReads('Ignore Cour 1'))
    await evaluate(`document.querySelector('[aria-label="Dismiss scan completion"]')?.click()`)
    await dismissNotices()
    console.log('PASS The ignore control sets either kind, switches and restores at once with one request each')
    await key('Escape')
    fixtureResults[1] = seasonResult({
      ...overviewFields(2),
      status: 'uncovered',
      releases: [],
      parts: [{ outcome: 'not_listed', holders: ['sam'] }],
    })
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    await click('Details')
    await wait(`document.querySelector('.details-verdict[data-quality="upgrade"]')`)
    await evaluate(`document.querySelectorAll('.details-season-disclosure > summary')[1].click()`)
    assert.ok(
      await evaluate(
        `document.querySelectorAll('.details-season-disclosure')[1].querySelector('.details-season-content').textContent.includes('Not listed on seadex.moe.')`,
      ),
      "A single-part season's unnamed part gives its own outcome in the release details",
    )
    await evaluate(`document.querySelectorAll('.details-season-disclosure > summary')[2].click()`)
    await evaluate(`document.querySelectorAll('.details-cour > summary')[1].click()`)
    await wait(`document.querySelectorAll('.details-cour')[1].querySelector('.release-sizes')`)
    assert.equal(
      await evaluate(
        `[...document.querySelectorAll('.details-cour')[1].querySelectorAll('.release-sizes dt')].find(label => label.textContent === 'Library change')?.nextElementSibling?.textContent`,
      ),
      'Unknown',
      'A cour of unknown local size claims no library change on the card',
    )
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan [title="Current local size"]')`)
    assert.deepEqual(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan [title="Current local size"]')].map(size => size.textContent)`,
      ),
      ['Unknown'],
      'A cour of unknown local size is shown as unknown in bulk review',
    )
    await click('Browse')
    fixtureResults = null
    progressMode = beforeOverviewProgress
    revision++
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    console.log(
      'PASS release overview, per-cour ownership, independent keyboard disclosures, partial coverage, and responsive details at 320/390/1440/1920px',
    )

    config = { ...config, download_mode: 'choose', sabnzbd_url: 'http://sab.local', sabnzbd_key_configured: true }
    progressMode = 'absent'
    preflightMode = 'enough'
    availabilityRequests.length = 0
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    await evaluate(`document.querySelector('button[aria-label="Details for Example anime"]').click()`)
    await wait(`document.querySelector('.details-season-disclosure > summary')`)
    assert.ok(
      await evaluate(`document.querySelector('.details-season-disclosure').open`),
      "A title's only season opens with Details",
    )
    await wait(`document.body.textContent.includes('Usenet source found')`)
    assert.ok(
      await evaluate(
        `document.querySelectorAll('.release-row').length === 2 && [...document.querySelectorAll('.release-row')].every(row => row.textContent.includes('Usenet source found') && row.textContent.includes('· 12 files'))`,
      ),
      'Every release reports its Usenet source with the provider file count',
    )
    await pause(400)
    assert.equal(availabilityRequests.length, 1, 'Opening one season checks Usenet once')
    assert.equal(availabilityRequests[0].refresh, undefined, 'The first lookup uses the cached provider results')
    await evaluate(`document.querySelector('button[aria-label^="Re-check Usenet sources"]').click()`)
    await wait(`Boolean(document.querySelector('button[aria-label^="Re-check Usenet sources"]:not([disabled])'))`)
    assert.equal(availabilityRequests.length, 2, 'Re-check starts a second lookup')
    assert.equal(last(availabilityRequests).refresh, true, 'Re-check bypasses the provider cache')
    await wait(`document.querySelector('[role="radiogroup"][aria-label^="Download method ·"]')`)
    assert.equal(
      await evaluate(`document.querySelectorAll('[role="radiogroup"][aria-label^="Download method ·"]').length`),
      2,
      'Every release offers a protocol choice in choose mode',
    )
    assert.deepEqual(
      await evaluate(
        `[...document.querySelectorAll('[role="radiogroup"][aria-label^="Download method ·"]')[0].querySelectorAll('[role="radio"]')].map(radio => [radio.textContent.trim(), radio.getAttribute('aria-checked')])`,
      ),
      [
        ['Torrent', 'true'],
        ['Usenet', 'false'],
      ],
      'Releases default to the torrent path',
    )
    await evaluate(
      `document.querySelectorAll('[role="radiogroup"][aria-label^="Download method ·"]')[0].querySelectorAll('[role="radio"]')[1].click()`,
    )
    await wait(`document.querySelector('.release-download-button')?.textContent.includes('Download on Usenet')`)
    availabilityRefreshing = true
    availabilityStale = true
    await evaluate(`document.querySelector('button[aria-label^="Re-check Usenet sources"]').click()`)
    await wait(
      `document.querySelector('.release-row')?.textContent.includes('Last-known cached result') && document.querySelector('.release-row')?.textContent.includes('Refreshing…')`,
    )
    holdNextAvailability = true
    for (let attempt = 0; attempt < 100 && !releaseAvailability; attempt++) await pause(20)
    assert.ok(releaseAvailability, 'The cached snapshot appears before the background observation finishes')
    assert.equal(last(availabilityRequests).refresh, undefined, 'Polling never forces another provider refresh')
    assert.ok(
      await evaluate(
        `!document.querySelector('.release-download-button').disabled && document.querySelector('.release-download-button').textContent.includes('Download on Usenet') && !document.querySelector('button[aria-label^="Re-check Usenet sources"]').disabled`,
      ),
      'A cached source and the manual retry remain usable during refresh',
    )
    assert.equal(
      await evaluate(`document.querySelector('.release-row time').dateTime`),
      '2026-11-20T10:00:00.000Z',
      'A cache read retains the actual last provider check',
    )
    availabilityRefreshing = false
    availabilityRefreshError = 'Fixture refresh failed'
    await evaluate(`document.querySelector('button[aria-label^="Re-check Usenet sources"]').click()`)
    await wait(`document.querySelector('.release-row')?.textContent.includes('Fixture refresh failed')`)
    releaseHeldAvailability()
    await advanceClock(1200)
    assert.ok(
      await evaluate(
        `document.querySelector('.release-download-button').textContent.includes('Download on Usenet') && !document.querySelector('.release-download-button').disabled && !document.querySelector('.release-row').textContent.includes('Refreshing…')`,
      ),
      'A failed refresh retains the chosen cached source and stops observation',
    )
    await capture('usenet-cached-refresh-failed-desktop')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    assert.ok(
      await evaluate(
        `document.documentElement.scrollWidth <= innerWidth && document.querySelector('dialog[open]').scrollWidth <= document.querySelector('dialog[open]').clientWidth`,
      ),
      'Cached status, time, and failure copy fit the mobile release review',
    )
    await capture('usenet-cached-refresh-failed-mobile')
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    availabilityRefreshError = null
    availabilityStale = false
    availabilityMode = 'no_match'
    availabilityCheckedAt = '2026-11-22T10:00:00.000Z'
    await evaluate(`document.querySelector('button[aria-label^="Re-check Usenet sources"]').click()`)
    await wait(
      `document.querySelector('.release-row')?.textContent.includes('Not found on Usenet indexers') && document.querySelector('.release-download-button').disabled`,
    )
    assert.equal(
      await evaluate(`document.querySelector('.release-row time').dateTime`),
      availabilityCheckedAt,
      'A successful refresh records its provider observation time',
    )
    availabilityMode = 'available'
    await evaluate(`document.querySelector('button[aria-label^="Re-check Usenet sources"]').click()`)
    await wait(
      `!document.querySelector('.release-download-button').disabled && document.querySelector('.release-download-button').textContent.includes('Download on Usenet')`,
    )
    assert.ok(
      await evaluate(
        `(() => { const row = document.querySelectorAll('.release-row')[0]; return row.querySelector('.release-send-facts').textContent === 'Whole Usenet source · to SABnzbd (category: sonarr-anime)' && !row.querySelector('details > summary') })()`,
      ),
      'Usenet warns that the whole unsplittable source lands in the configured category and drops file scoping',
    )
    const sendsBefore = singleRequests.length
    await evaluate(`document.querySelectorAll('.release-row')[0].querySelector('.release-download-button').click()`)
    await wait(`document.body.textContent.includes('Sent S01 · Example to SABnzbd')`)
    assert.equal(singleRequests.length, sendsBefore + 1, 'A Usenet release is sent with one click')
    assert.deepEqual(
      last(singleRequests).acknowledge,
      { whole_source: true, disk_space: true },
      'A one-click send carries the acknowledgements the dialog used to collect',
    )
    assert.equal(
      await evaluate(`document.querySelector('dialog[open] #single-plan-title')`),
      null,
      'No send review is shown',
    )
    await capture('usenet-release-choice')
    await key('Escape')
    await wait(`!document.querySelector('.anime-details-panel')`)
    availabilityMode = 'cached_missing'
    availabilityRefreshing = true
    availabilityStale = true
    fixtureResults = [{ ...example, releases: [example.releases[0], release('Unchecked alternative', 'f')] }]
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    await evaluate(`document.querySelector('button[aria-label="Details for Example anime"]').click()`)
    await wait(`document.querySelector('.details-season-disclosure > summary')`)
    await evaluate(
      `(details => details.open || details.querySelector(':scope > summary').click())(document.querySelector('.details-season-disclosure'))`,
    )
    await wait(
      `document.querySelectorAll('.release-row')[0]?.textContent.includes('Usenet source found') && document.querySelectorAll('.release-row')[1]?.textContent.includes('Checking Usenet sources')`,
    )
    assert.ok(
      await evaluate(
        `!document.querySelectorAll('.release-row')[0].querySelector('[role=radio]:last-child').disabled && document.querySelectorAll('.release-row')[1].querySelector('[role=radio]:last-child').disabled && !document.querySelectorAll('.release-row')[1].textContent.includes('Not found on Usenet indexers') && !document.querySelectorAll('.release-row')[1].querySelector('time')`,
      ),
      'Mixed cached and unknown sources show cached choices immediately without inventing a no-match or timestamp',
    )
    holdNextAvailability = true
    for (let attempt = 0; attempt < 100 && !releaseAvailability; attempt++) await pause(20)
    assert.ok(releaseAvailability, 'The cheap observation is held before closing details')
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    const closedAvailabilityRequests = availabilityRequests.length
    releaseHeldAvailability()
    await advanceClock(1200)
    assert.equal(
      availabilityRequests.length,
      closedAvailabilityRequests,
      'Closing the review cancels further observation',
    )
    availabilityMode = 'available'
    availabilityRefreshing = false
    availabilityStale = false
    fixtureResults = [{ ...example, releases: [{ ...release('Original release', 'a'), torrent_available: false }] }]
    holdNextAvailability = true
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    await click('Details')
    await wait(`document.querySelector('.details-season-disclosure > summary')`)
    await evaluate(
      `(details => details.open || details.querySelector(':scope > summary').click())(document.querySelector('.details-season-disclosure'))`,
    )
    await wait(`document.querySelector('.release-row')?.textContent.includes('Checking Usenet sources')`)
    for (let attempt = 0; attempt < 100 && !releaseAvailability; attempt++) await pause(20)
    assert.ok(releaseAvailability, 'The stale lookup is held before replacing the release')
    availabilityMode = 'no_match'
    fixtureResults = [{ ...example, releases: [{ ...release('Replacement release', 'c'), torrent_available: false }] }]
    revision++
    await pollStatusNow()
    await wait(
      `document.querySelector('.release-row')?.textContent.includes('Replacement release') && document.querySelector('.release-row')?.textContent.includes('Not found on Usenet indexers')`,
    )
    releaseHeldAvailability()
    await pause(300)
    assert.ok(
      await evaluate(
        `!document.querySelector('.release-row').textContent.includes('Usenet source found') && document.querySelector('.release-download-button').disabled`,
      ),
      'An old response cannot attach availability to a replacement at the same release index',
    )
    assert.equal(
      last(availabilityRequests).selections[0].identity,
      canonicalIdentity(fixtureResults[0].releases[0]),
      'Expanded details request the replacement identity',
    )
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    fixtureResults = null
    availabilityMode = 'available'
    config = { ...config, download_mode: 'torrent_only', sabnzbd_url: '', sabnzbd_key_configured: false }
    progressMode = beforeOverviewProgress
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    console.log(
      'PASS Usenet availability rows, whole-source warnings, cached versus refreshed lookups, and per-release protocol choice',
    )

    const beforeBulkUsenet = { config, fixtureResults, progressMode, preflightMode }
    const bulkAnime = (title: string, hash: string, state: UsenetUnitState, torrentAvailable = true): FixtureItem => ({
      ...example,
      key: `Sonarr:bulk:${title}`,
      group_id: 1000 + Number.parseInt(hash, 16),
      library_key: `Sonarr:bulk:${title}`,
      title,
      releases: [{ ...release(title, hash), torrent_available: torrentAvailable, usenet_state: state }],
    })
    const bulkChoice: FixtureItem = {
      ...bulkAnime('Choice anime', '6', 'available'),
      releases: [
        { ...release('Available first release', '6'), usenet_state: 'available' },
        { ...release('Unavailable alternative', '7'), usenet_state: 'no_match' },
      ],
    }
    fixtureResults = [
      bulkAnime('Available anime', '1', 'available'),
      bulkAnime('Torrent-only anime', '2', 'no_match'),
      bulkAnime('Processing anime', '3', 'processing'),
      bulkAnime('Incomplete anime', '4', 'incomplete'),
      bulkAnime('Failed lookup anime', '5', 'lookup_failed'),
      bulkChoice,
      bulkAnime('Private available anime', '8', 'available', false),
      bulkAnime('Private unavailable anime', '9', 'no_match', false),
    ]
    config = { ...config, download_mode: 'choose', sabnzbd_url: 'http://sab.local', sabnzbd_key_configured: true }
    progressMode = 'absent'
    preflightMode = 'enough'
    availabilityMode = 'mixed'
    availabilityDelay = 1000
    await reload()
    await wait(
      `document.querySelector('h1')?.textContent === 'Anime library' && document.body.textContent.includes('Available anime')`,
    )
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Refreshing Usenet availability')`)
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'All Usenet where available').disabled`,
      ),
      'The preset waits for confirmed availability',
    )
    await evaluate(`document.querySelector('.upgrade-plan button[aria-expanded]').click()`)
    await wait(`document.querySelectorAll('.upgrade-plan input[type=radio]').length === 2`)
    await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1].click()`)
    await wait(`!document.querySelector('.upgrade-plan')?.textContent.includes('Refreshing Usenet availability')`)
    assert.ok(
      await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1].checked`),
      'Availability results preserve a release selected while the lookup was pending',
    )
    await click('Add all upgrades')
    assert.deepEqual(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan [role=radiogroup]')].filter(group => [...group.querySelectorAll('[role=radio]')].some(button => button.textContent.trim() === 'Usenet')).map(group => group.getAttribute('aria-label')).sort()`,
      ),
      ['Download method for Available anime', 'Download method for Private available anime'],
      'Only confirmed Usenet releases expose the Usenet method',
    )
    await click('All Usenet where available')
    await wait(
      `[...document.querySelectorAll('.upgrade-plan dt')].find(label => label.textContent === 'New NZBs')?.nextElementSibling?.textContent === '2'`,
    )
    assert.deepEqual(
      last([...preflightPlans.values()])
        .selections.map(selection => [itemFor(selection).title, selection.protocol])
        .sort(),
      [
        ['Available anime', 'usenet'],
        ['Choice anime', 'torrent'],
        ['Failed lookup anime', 'torrent'],
        ['Incomplete anime', 'torrent'],
        ['Private available anime', 'usenet'],
        ['Processing anime', 'torrent'],
        ['Torrent-only anime', 'torrent'],
      ].sort(),
      'The batch keeps missing, partial, processing, and failed sources on torrents and excludes unavailable private releases',
    )
    const availableMethods = `[...document.querySelectorAll('[role=radiogroup][aria-label="Download method for Available anime"] [role=radio]')]`
    await evaluate(`${availableMethods}[1].focus()`)
    for (const [arrow, chosen, newNzbs] of [
      ['ArrowLeft', 0, '1'],
      ['ArrowRight', 1, '2'],
    ] as const) {
      await key(arrow)
      await wait(
        `${availableMethods}[${chosen}].getAttribute('aria-checked') === 'true' && document.activeElement === ${availableMethods}[${chosen}]`,
      )
      await wait(
        `[...document.querySelectorAll('.upgrade-plan dt')].find(label => label.textContent === 'New NZBs')?.nextElementSibling?.textContent === '${newNzbs}'`,
      )
    }
    await capture('bulk-usenet-mixed-desktop')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    assert.ok(
      await evaluate(
        `document.documentElement.scrollWidth <= innerWidth && document.querySelector('.upgrade-plan').scrollWidth <= document.querySelector('.upgrade-plan').clientWidth`,
      ),
      'Mixed Usenet availability fits the mobile review',
    )
    await capture('bulk-usenet-mixed-mobile')
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[0].click()`)
    await wait(
      `document.querySelector('[role=radiogroup][aria-label="Download method for Choice anime"]')?.textContent.includes('Usenet')`,
    )
    await click('All Usenet where available')
    await wait(
      `[...document.querySelectorAll('.upgrade-plan dt')].find(label => label.textContent === 'New NZBs')?.nextElementSibling?.textContent === '3'`,
    )
    await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1].click()`)
    await wait(
      `[...document.querySelectorAll('.upgrade-plan dt')].find(label => label.textContent === 'New NZBs')?.nextElementSibling?.textContent === '2'`,
    )
    assert.ok(
      await evaluate(
        `!document.querySelector('[role=radiogroup][aria-label="Download method for Choice anime"]')?.textContent.includes('Usenet')`,
      ),
      'Changing to an unavailable alternative removes Usenet and restores the torrent method',
    )
    availabilityRefreshing = true
    availabilityStale = true
    await click('Refresh review')
    await wait(
      `document.querySelector('.upgrade-plan')?.textContent.includes('Refreshing Usenet availability') && document.querySelector('.upgrade-plan')?.textContent.includes('Last-known cached result')`,
    )
    assert.ok(
      await evaluate(
        `document.querySelectorAll('.upgrade-plan input[type=radio]')[1].checked && ![...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'All Usenet where available').disabled && ![...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Refresh review').disabled`,
      ),
      'Manual bulk refresh keeps choices and cached Usenet presets available',
    )
    holdNextAvailability = true
    for (let attempt = 0; attempt < 100 && !releaseAvailability; attempt++) await pause(20)
    assert.ok(releaseAvailability, 'The bulk cached snapshot does not wait for background provider work')
    assert.equal(last(availabilityRequests).refresh, undefined, 'Bulk observations do not force another refresh')
    availabilityRefreshing = false
    availabilityRefreshError = 'Fixture bulk refresh failed'
    await click('Refresh review')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Fixture bulk refresh failed')`)
    releaseHeldAvailability()
    const failedBulkAvailabilityRequests = availabilityRequests.length
    await advanceClock(1200)
    assert.equal(availabilityRequests.length, failedBulkAvailabilityRequests, 'A failed bulk refresh stops observation')
    assert.ok(
      await evaluate(
        `document.querySelectorAll('.upgrade-plan input[type=radio]')[1].checked && ![...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'All Usenet where available').disabled`,
      ),
      'A failed bulk refresh preserves cached availability and the selected alternative',
    )
    await capture('bulk-usenet-cached-failure-desktop')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    assert.ok(
      await evaluate(
        `document.documentElement.scrollWidth <= innerWidth && document.querySelector('.upgrade-plan').scrollWidth <= document.querySelector('.upgrade-plan').clientWidth`,
      ),
      'Cached bulk rows and refresh warnings fit mobile',
    )
    await capture('bulk-usenet-cached-failure-mobile')
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    availabilityRefreshError = null
    availabilityStale = false
    availabilityDelay = 0
    availabilityRefreshing = true
    await click('Refresh review')
    await wait(
      `document.querySelector('.upgrade-plan')?.textContent.includes('Refreshing Usenet availability') && !document.querySelector('.upgrade-plan')?.textContent.includes('Fixture bulk refresh failed')`,
    )
    await setPageHidden(true)
    await evaluate(nextFrames)
    const hiddenAvailabilityRequests = availabilityRequests.length
    await advanceClock(2500)
    assert.equal(
      availabilityRequests.length,
      hiddenAvailabilityRequests,
      'A hidden tab does not observe Usenet availability',
    )
    await setPageHidden(false)
    for (let attempt = 0; attempt < 15 && availabilityRequests.length === hiddenAvailabilityRequests; attempt++)
      await pause(20)
    assert.ok(availabilityRequests.length > hiddenAvailabilityRequests, 'Showing the tab observes availability at once')
    console.log('PASS a hidden tab stops observing Usenet availability and catches up when shown')
    availabilityMode = 'no_match'
    availabilityRefreshing = false
    await wait(
      `!document.querySelector('.upgrade-plan')?.textContent.includes('Refreshing Usenet availability') && document.querySelector('.upgrade-plan')?.textContent.includes('Resolve 2 unavailable Usenet choices')`,
    )
    assert.equal(
      last(availabilityRequests).refresh,
      undefined,
      'A background snapshot delivers the changed availability without another forced refresh',
    )
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'All Usenet where available').disabled`,
      ),
      'No matches disable the preset',
    )
    assert.ok(
      await evaluate(
        `(() => { const methods = document.querySelector('[role=radiogroup][aria-label="Download method for Available anime"]'); return methods.querySelector('[role=radio]:last-child').disabled && methods.querySelector('[role=radio]:last-child').getAttribute('aria-checked') === 'true' && methods.querySelector('[role=radio]:first-child').getAttribute('aria-checked') === 'false' })()`,
      ),
      'A selected Usenet source stays selected and unavailable instead of silently switching to Torrent',
    )
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim().startsWith('Download selected')).disabled`,
      ),
      'An unavailable Usenet choice blocks submission until the user resolves it',
    )
    await evaluate(
      `document.querySelector('[role=radiogroup][aria-label="Download method for Available anime"] [role=radio]:first-child').click()`,
    )
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Resolve 1 unavailable Usenet choice')`)
    assert.ok(
      await evaluate(
        `document.querySelector('[role=radiogroup][aria-label="Download method for Available anime"] [role=radio]:first-child').getAttribute('aria-checked') === 'true'`,
      ),
      'The user can explicitly select Torrent for the same release',
    )
    await evaluate(
      `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim().startsWith('Needs attention')).click()`,
    )
    await wait(
      `document.querySelector('input[aria-label="Include unavailable Usenet choice · Private available anime"]')`,
    )
    await evaluate(
      `document.querySelector('input[aria-label="Include unavailable Usenet choice · Private available anime"]').click()`,
    )
    await wait(`!document.querySelector('.upgrade-plan')?.textContent.includes('Resolve 1 unavailable Usenet choice')`)
    assert.ok(
      await evaluate(
        `document.querySelector('input[aria-label="Include unavailable Usenet choice · Private available anime"]').checked === false`,
      ),
      'An unavailable private choice can be explicitly excluded without changing the other choices',
    )
    await click('Browse')
    const reopenedAvailabilityRequests = availabilityRequests.length
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan')`)
    for (let attempt = 0; attempt < 100 && availabilityRequests.length === reopenedAvailabilityRequests; attempt++)
      await pause(20)
    assert.ok(availabilityRequests.length > reopenedAvailabilityRequests, 'Reopening resumes snapshot observation')
    assert.equal(
      last(availabilityRequests).refresh,
      undefined,
      'A manual refresh is consumed and does not force normal reopens',
    )
    await clearPlan()
    fixtureResults = Array.from({ length: 200 }, (_, index) => {
      const title = `Large review ${String(index).padStart(3, '0')}`
      const item = bulkAnime(title, 'c', 'no_match')
      const hash = (index + 1).toString(16).padStart(40, '0')
      const [first] = item.releases
      return {
        ...item,
        group_id: 5000 + index,
        releases: [
          {
            ...first,
            info_hashes: [hash],
            torrent_files: first.torrent_files?.map(source => ({ ...source, hash })),
          },
        ],
      }
    })
    await reload()
    await wait(`document.body.textContent.includes('Large review 000')`)
    await click('Upgrade plan')
    await wait(`document.querySelectorAll('.upgrade-plan [data-review-row]').length === 200`)
    assert.equal(
      await evaluate(`document.querySelectorAll('.upgrade-plan input[type=checkbox]:checked').length`),
      0,
      'A plan starts empty',
    )
    await click('Add all upgrades')
    await wait(
      `[...document.querySelectorAll('.upgrade-plan dt')].find(label => label.textContent === 'New torrents')?.nextElementSibling?.textContent !== '—' && !document.querySelector('.upgrade-plan').textContent.includes('Refreshing Usenet availability')`,
    )
    const reviewRow = (title: string) =>
      `document.querySelector('.upgrade-plan [data-review-row="Sonarr:bulk:${title}::all"]')`
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan [data-review-row]')].every(row => getComputedStyle(row).contentVisibility === 'auto')`,
      ),
      'Every review row skips its layout while off screen',
    )
    assert.equal(
      await evaluate(
        `${reviewRow('Large review 199')}.firstElementChild.checkVisibility({ contentVisibilityAuto: true })`,
      ),
      false,
      'The last row is not laid out while it is far off screen',
    )
    const rendered = await recordRenders(async () => {
      await evaluate(`${reviewRow('Large review 005')}.querySelector('input[type=checkbox]').click()`)
      await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
    })
    assert.equal(
      await evaluate(`${reviewRow('Large review 005')}.querySelector('input[type=checkbox]').checked`),
      false,
      'The click leaves the row out',
    )
    assert.deepEqual(
      [...new Set(rendered.filter(name => name.startsWith('review-row ')))],
      ['review-row Sonarr:bulk:Large review 005::all'],
      'Leaving one row out re-renders that row alone',
    )
    await evaluate(`${reviewRow('Large review 199')}.scrollIntoView()`)
    await wait(`${reviewRow('Large review 199')}.firstElementChild.checkVisibility({ contentVisibilityAuto: true })`)
    await evaluate(`${reviewRow('Large review 199')}.scrollIntoView({ block: 'center', behavior: 'instant' })`)
    await wait(
      `(() => { const box = ${reviewRow('Large review 199')}.getBoundingClientRect(); return box.height > 0 && box.top < innerHeight && box.bottom > 0 })()`,
    )
    assert.ok(
      await evaluate(
        `(() => { const box = ${reviewRow('Large review 199')}.getBoundingClientRect(); return box.height > 0 && box.top < innerHeight && box.bottom > 0 })()`,
      ),
      'Scrolling to the last row lays it out in view',
    )
    await evaluate(`${reviewRow('Large review 100')}.querySelector('input[type=checkbox]').focus()`)
    for (let presses = 0; presses < 5; presses++) {
      await key('Tab')
      if (
        await evaluate(
          `![null, ${reviewRow('Large review 100')}].includes(document.activeElement.closest('[data-review-row]'))`,
        )
      )
        break
    }
    assert.ok(
      await evaluate(
        `document.activeElement.closest('[data-review-row]') === ${reviewRow('Large review 101')} && document.activeElement.closest('[data-review-row]').firstElementChild.checkVisibility({ contentVisibilityAuto: true })`,
      ),
      'Tab moves from one row to the next, which is laid out once focused',
    )
    console.log('PASS a 200-row bulk review re-renders only the edited row and skips laying out rows off screen')
    await clearPlan()
    fixtureResults = [bulkAnime('Private retry anime', '8', 'lookup_failed', false)]
    availabilityMode = 'mixed'
    await reload()
    await wait(`document.body.textContent.includes('Private retry anime')`)
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Fixture provider timed out')`)
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan button')].some(button => button.textContent.trim() === 'Refresh review' && !button.disabled)`,
      ),
      'A private-only provider failure has a retry outside the eligible section',
    )
    fixtureResults[0].releases[0].usenet_state = 'no_match'
    await click('Refresh review')
    await wait(
      `!document.querySelector('.upgrade-plan')?.textContent.includes('Refreshing Usenet availability') && !document.querySelector('.upgrade-plan')?.textContent.includes('Fixture provider timed out')`,
    )
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan button')].some(button => button.textContent.trim() === 'Refresh review' && !button.disabled)`,
      ),
      'A private-only no-match review still has a retry',
    )
    fixtureResults[0].releases[0].usenet_state = 'available'
    await click('Refresh review')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Upgrades 1')`)
    await evaluate(
      `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Upgrades 1').click()`,
    )
    await click('Add all upgrades')
    await wait(`document.querySelector('.upgrade-plan input[type=checkbox]')?.checked`)
    availabilityGeneration += 1
    availabilityRefreshing = true
    fixtureResults[0].releases[0].usenet_state = 'not_checked'
    await click('Refresh review')
    await wait(
      `document.querySelector('.upgrade-plan')?.textContent.includes('Upgrades 0') && document.querySelector('.upgrade-plan')?.textContent.includes('Refreshing Usenet availability')`,
    )
    await evaluate(
      `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Needs attention 1').click()`,
    )
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Checking Usenet sources')`)
    assert.ok(
      await evaluate(
        `!document.querySelector('.upgrade-plan [role=radio]') && !document.querySelector('.upgrade-plan time') && ![...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Refresh review').disabled`,
      ),
      'A new provider generation cannot inherit old availability or its timestamp, and a private-only unknown source remains retryable',
    )
    holdNextAvailability = true
    for (let attempt = 0; attempt < 100 && !releaseAvailability; attempt++) await pause(20)
    assert.ok(releaseAvailability, 'The previous generation observation is held before rebinding the provider')
    availabilityGeneration += 1
    availabilityRefreshing = false
    fixtureResults[0].releases[0].usenet_state = 'no_match'
    await click('Refresh review')
    await wait(
      `document.querySelector('.upgrade-plan')?.textContent.includes('Upgrades 0') && !document.querySelector('.upgrade-plan')?.textContent.includes('Refreshing Usenet availability')`,
    )
    releaseHeldAvailability()
    const reboundAvailabilityRequests = availabilityRequests.length
    await advanceClock(1200)
    assert.equal(
      availabilityRequests.length,
      reboundAvailabilityRequests,
      'A canceled response from the old generation does not resume polling',
    )
    assert.ok(
      await evaluate(
        `!document.querySelector('.upgrade-plan [role=radio]') && !document.querySelector('.upgrade-plan')?.textContent.includes('Usenet source found')`,
      ),
      'The provider generation replacement discards the held prior response',
    )
    await click('Browse')

    fixtureResults = [bulkAnime('Unsearched anime', '8', 'not_checked', false)]
    fixtureResults[0].releases[0].usenet_verified = 'available'
    const verifyRequests = () => availabilityRequests.filter(request => request.verify)
    const verifiedBefore = verifyRequests().length
    await reload()
    await wait(`document.body.textContent.includes('Unsearched anime')`)
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Upgrades 1')`)
    assert.equal(verifyRequests().length, verifiedBefore, 'Opening the plan spends no Usenet check')
    assert.ok(
      await evaluate(`document.querySelector('.upgrade-plan').textContent.includes('Needs attention 1')`),
      'A pick whose title left the library needs attention',
    )
    await click('Add all upgrades')
    await wait(
      `document.querySelector('.upgrade-plan')?.textContent.includes('On Usenet through Prowlarr: names and sizes match (near-exact)') && [...document.querySelectorAll('.upgrade-plan dt')].find(label => label.textContent === 'New NZBs')?.nextElementSibling?.textContent === '1'`,
    )
    assert.deepEqual(
      verifyRequests()
        .slice(verifiedBefore)
        .map(request => request.verify),
      [[{ key: fixtureResults[0].key, release: 0 }]],
      'The review asks for the check of an unsearched Usenet row exactly once',
    )
    assert.equal(last(preflightRequests).selections[0].protocol, 'usenet', 'The review plans the checked row')
    assert.deepEqual(
      [last(preflightRequests).review, last(preflightRequests).selections.length],
      ['bulk', 1],
      'A bulk review of one row says it is a bulk review',
    )
    await click('Browse')
    ;({ config, fixtureResults, progressMode, preflightMode } = beforeBulkUsenet)
    availabilityMode = 'available'
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    console.log(
      'PASS bulk Usenet cached and missing snapshots, refresh retention, polling cancellation, private retry, and mobile layout',
    )

    preflightMode = 'low'
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan button[aria-expanded]')`)
    await evaluate(`document.querySelector('.upgrade-plan button[aria-expanded]').click()`)
    await wait(`document.querySelector('.upgrade-plan input[type=radio]')`)
    await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1].click()`)
    await wait(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1]?.checked`)
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Low space')`)
    assert.ok(
      await evaluate(`document.querySelector('.upgrade-plan')?.textContent.includes('only 100 B free')`),
      'The low-space line names the client and its free bytes',
    )
    assert.equal(await evaluate(`document.querySelector('[data-testid="bulk-download-size"]').textContent`), '200 B')
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Download selected').disabled`,
      ),
    )
    await evaluate(
      `[...document.querySelectorAll('.upgrade-plan label')].find(label => label.textContent.includes('Continue without confirmed free space')).querySelector('input').click()`,
    )
    assert.ok(
      await evaluate(
        `![...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Download selected').disabled`,
      ),
    )
    await clearPlan()
    const torrentConfigBeforeWhole = config
    config = { ...config, download_mode: 'usenet_only', sabnzbd_url: 'http://sab.local', sabnzbd_key_configured: true }
    preflightMode = 'enough'
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan button[aria-expanded]')`)
    await evaluate(`document.querySelector('.upgrade-plan button[aria-expanded]').click()`)
    await wait(`document.querySelector('.upgrade-plan input[type=radio]')`)
    await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1].click()`)
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Download whole Usenet sources')`)
    assert.ok(
      await evaluate(
        `document.querySelector('.upgrade-plan').textContent.includes('Usenet sources cannot be split per episode') && document.querySelector('.upgrade-plan').textContent.includes('SABnzbd')`,
      ),
      'Whole Usenet sources name their scope and client',
    )
    await evaluate(
      `[...document.querySelectorAll('.upgrade-plan label')].find(label => label.textContent.includes('Download whole Usenet sources')).querySelector('input').click()`,
    )
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Download selected').disabled`,
      ),
      'Approximate space still requires acknowledgement',
    )
    await evaluate(
      `[...document.querySelectorAll('.upgrade-plan label')].find(label => label.textContent.includes('Continue without confirmed free space')).querySelector('input').click()`,
    )
    assert.ok(
      await evaluate(
        `![...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Download selected').disabled`,
      ),
      'Both acknowledgements unlock submission',
    )
    await clearPlan()
    config = torrentConfigBeforeWhole
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan button[aria-expanded]')`)
    await evaluate(`document.querySelector('.upgrade-plan button[aria-expanded]').click()`)
    await wait(`document.querySelector('.upgrade-plan input[type=radio]')`)
    await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1].click()`)
    preflightMode = 'existing'
    await click('Refresh review')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Nothing new to send')`)
    assert.equal(await evaluate(`document.querySelector('[data-testid="bulk-download-size"]').textContent`), '0 B')
    preflightMode = 'unavailable'
    await click('Refresh review')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('free space unknown')`)
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Download selected').disabled`,
      ),
      'Unconfirmed free space needs its own acknowledgement',
    )
    await evaluate(
      `[...document.querySelectorAll('.upgrade-plan label')].find(label => label.textContent.includes('Continue without confirmed free space')).querySelector('input').click()`,
    )
    assert.ok(
      await evaluate(
        `![...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Download selected').disabled`,
      ),
    )
    preflightMode = 'failure'
    await click('Refresh review')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Check unavailable')`)
    preflightMode = 'enough'
    await click('Refresh review')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('1000 B free')`)
    console.log(
      'PASS bulk scoped estimate, disk and whole-source acknowledgements, existing units, and unavailable checks',
    )
    const initialRequests = resultRequests
    await pollStatusNow()
    assert.equal(resultRequests, initialRequests, 'Idle status polling should not reload unchanged results')
    revision++
    example.releases[0] = release('Example', 'd')
    await pollStatusNow()
    for (let attempt = 0; attempt < 100 && resultRequests === initialRequests; attempt++) await pause(20)
    assert.equal(resultRequests, initialRequests + 1, 'A new results revision reloads the results once')
    assert.ok(
      await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1].checked`),
      'Review choice survives new results',
    )
    await evaluate(`document.querySelector('.library-view-toggle button').focus()`)
    assert.ok(
      await evaluate(
        `document.activeElement.textContent === 'Browse' && document.querySelector('.library-view-toggle [aria-pressed=true]').getAttribute('aria-label') === 'Upgrade plan' && !document.querySelector('dialog[open],.library-toolbar')`,
      ),
      'Upgrade plan replaces the results and keeps the library view switcher accessible',
    )

    await clearPlan()
    console.log('PASS stable bulk selections, reduced polling, and library view navigation')

    await click('Configuration')
    await wait(`document.querySelector('input[name=sonarr_url]')`)
    await wait(`document.body.textContent.includes('2 saved results')`)
    const scannedDataReads = () => apiRequests.filter(request => request.path === '/api/scanned-data').length
    const scannedDataReadsBefore = scannedDataReads()
    await fill('input[name=sonarr_url]', 'http://draft.local')
    await wait(`document.body.textContent.includes('Unsaved changes')`)
    await click('Scan history')
    await click('Configuration')
    assert.equal(await evaluate(`document.querySelector('input[name=sonarr_url]').value`), 'http://draft.local')
    await pollStatusNow()
    assert.equal(
      scannedDataReads(),
      scannedDataReadsBefore,
      'Returning to Configuration with the same results reads no scanned-data info',
    )
    revision++
    await pollStatusNow()
    assert.equal(scannedDataReads(), scannedDataReadsBefore + 1, 'New results read the scanned-data info once')
    await click('Save configuration')
    await wait(`document.body.textContent.includes('All configuration changes saved')`)
    assert.equal(last(saved).sonarr_url, 'http://draft.local')
    console.log('PASS settings draft survives navigation and saves')

    await fill('input[name=sonarr_url]', 'http://next.local')
    saveDelay = 500
    await click('Save configuration')
    assert.ok(
      await evaluate(`document.querySelector('input[name=sonarr_url]').matches(':disabled')`),
      'Settings cannot be edited during a pending save',
    )
    await wait(`document.body.textContent.includes('All configuration changes saved')`)
    saveDelay = 0
    console.log('PASS pending settings save protects newer edits')

    const settingsPanelsRendered = (renders: string[]) =>
      [...new Set(renders.filter(where => where.startsWith('settings-panel ')))].sort()
    assert.equal(
      await evaluate(`document.querySelectorAll('[data-settings-tab]').length`),
      7,
      'Every settings panel stays mounted',
    )
    assert.ok(!(await evaluate<boolean>(`document.body.textContent.includes('Unsaved changes')`)))
    const typingRenders = await recordRenders(async () => {
      await fill('input[name=sonarr_url]', 'http://typing.local')
      await wait(`document.body.textContent.includes('Unsaved changes')`)
      await fill('input[name=sonarr_url]', 'http://typing.local/library')
      await pause(100)
    })
    assert.deepEqual(
      settingsPanelsRendered(typingRenders),
      ['settings-panel library'],
      'Typing in a library field, from the first keystroke on, re-renders the library panel alone',
    )
    assert.ok(typingRenders.includes('draft-state'), 'The status-tag removal follows the unsaved draft')
    await openSettingsTab('Notifications')
    const discordSwitch = `[...document.querySelectorAll('[role=switch]')].find(element => document.getElementById(element.getAttribute('aria-labelledby'))?.textContent === 'Discord notifications')`
    const toggleRenders = await recordRenders(async () => {
      await evaluate(`${discordSwitch}.click()`)
      await wait(`${discordSwitch}.getAttribute('aria-checked') === 'true'`)
      await pause(100)
    })
    assert.deepEqual(
      settingsPanelsRendered(toggleRenders),
      ['settings-panel notifications'],
      'Toggling a notification setting re-renders the notifications panel alone',
    )
    await evaluate(`${discordSwitch}.click()`)
    await fill('input[name=sonarr_url]', 'http://next.local')
    await wait(`document.body.textContent.includes('All configuration changes saved')`)

    await openSettingsTab('Automation')
    const scheduleSwitch = `[...document.querySelectorAll('[role=switch]')].find(element => document.getElementById(element.getAttribute('aria-labelledby'))?.textContent === 'Automatic scans')`
    await evaluate(`${scheduleSwitch}.click()`)
    await wait(`[...document.querySelectorAll('select')].some(select => select.value === 'interval')`)
    const scheduleMode = `[...document.querySelectorAll('select')].find(select => select.querySelector('option[value=daily]'))`
    await evaluate(
      `(() => { const select = ${scheduleMode}; select.value = 'daily'; select.dispatchEvent(new Event('change', { bubbles: true })) })()`,
    )
    await wait(`document.querySelector('input[aria-label="Scan time"]')?.value === '03:00'`)
    await evaluate(
      `(() => { window.__scheduleTime = document.querySelector('input[aria-label="Scan time"]'); window.__scheduleTime.focus() })()`,
    )
    await fill('input[aria-label="Scan time"]', '04:30')
    await wait(`document.querySelector('input[aria-label="Scan time"]').value === '04:30'`)
    assert.ok(
      await evaluate(
        `window.__scheduleTime.isConnected && document.activeElement === window.__scheduleTime && document.querySelector('input[aria-label="Scan time"]') === window.__scheduleTime`,
      ),
      'Editing a schedule time keeps focus in the same input',
    )
    await fill('input[aria-label="Scan time"]', '03:00')
    await fill('input[placeholder="America/New_York"]', 'UTC')
    await evaluate(
      `(() => { const select = ${scheduleMode}; select.value = 'interval'; select.dispatchEvent(new Event('change', { bubbles: true })) })()`,
    )
    await evaluate(`${scheduleSwitch}.click()`)
    await wait(`document.body.textContent.includes('All configuration changes saved')`)

    await openSettingsTab('General')
    const savedBeforeEnter = saved.length
    await evaluate(`document.querySelector('input[autocomplete="new-password"]').focus()`)
    await key('Enter')
    await wait(`document.body.textContent.includes('Enter your current password')`)
    assert.equal(saved.length, savedBeforeEnter, 'Enter in a password field changes the password, not the settings')

    await openSettingsTab('Library sources')
    assert.equal(
      await evaluate(`document.querySelectorAll('dialog').length`),
      0,
      'No confirmation dialog is in the page before one is opened',
    )
    await evaluate(`document.querySelector('[aria-label="Clear stored sonarr key"]').click()`)
    await wait(`document.querySelector('dialog[open]')?.textContent.includes('Clear stored credential?')`)
    await click('Cancel')
    await wait(`document.querySelectorAll('dialog').length === 0`)
    console.log(
      'PASS settings typing re-renders only the active panel, schedule times keep focus, and confirmation dialogs mount on demand',
    )

    const configBeforeTabs = config
    config = {
      ...config,
      download_mode: 'choose',
      prowlarr_enabled: true,
      prowlarr_url: 'http://prowlarr.local',
      prowlarr_key_configured: true,
    }
    await reload(`location.hash='config'`)
    await wait(`document.querySelector('.settings-tab-indicator')`)
    const searchStatusReads = () => apiRequests.filter(request => request.path === '/api/prowlarr/search-status').length
    const readsBeforeTabs = searchStatusReads()
    await evaluate(
      `(() => { window.__tabStripObserves = 0; const observe = ResizeObserver.prototype.observe; ResizeObserver.prototype.observe = function (target, options) { if (target.matches?.('[role=tablist], .settings-tabs-scroller')) window.__tabStripObserves += 1; return observe.call(this, target, options) } })()`,
    )
    await openSettingsTab('Downloads')
    for (let attempt = 0; attempt < 100 && searchStatusReads() === readsBeforeTabs; attempt++) await pause(20)
    assert.equal(searchStatusReads(), readsBeforeTabs + 1, 'The Downloads settings read the search status')
    for (const label of ['Library sources', 'Downloads', 'Notifications', 'Downloads']) await openSettingsTab(label)
    await pause(400)
    assert.equal(searchStatusReads(), readsBeforeTabs + 1, 'Switching settings tabs reads the search status once')
    assert.equal(await evaluate(`window.__tabStripObserves`), 0, 'Switching settings tabs keeps the one ResizeObserver')
    const indicator = await evaluate<{
      transition: string
      left: string
      width: string
      transform: string
      gap: number
    }>(
      `(() => { const bar = document.querySelector('.settings-tab-indicator'); const tab = document.querySelector('[role=tab][aria-selected=true]').getBoundingClientRect(); const box = bar.getBoundingClientRect(); const style = getComputedStyle(bar); return { transition: style.transitionProperty, left: bar.style.left, width: style.width, transform: bar.style.transform, gap: Math.max(Math.abs(box.left - tab.left), Math.abs(box.right - tab.right)) } })()`,
    )
    assert.equal(indicator.transition, 'transform', 'The indicator animates its transform only')
    assert.equal(indicator.left, '', 'The indicator is not placed by left')
    assert.match(indicator.transform, /^translateX\([\d.]+px\) scaleX\([\d.]+\)$/, 'The indicator moves by transform')
    assert.ok(indicator.gap <= 1, `The indicator spans the selected tab (${indicator.gap}px off)`)
    await fill('input[name=sonarr_url]', 'http://tabs.local')
    await click('Save configuration')
    await wait(`document.body.textContent.includes('All configuration changes saved')`)
    for (let attempt = 0; attempt < 100 && searchStatusReads() === readsBeforeTabs + 1; attempt++) await pause(20)
    assert.equal(searchStatusReads(), readsBeforeTabs + 2, 'Saving the configuration reads the search status again')
    revision++
    await pollStatusNow()
    for (let attempt = 0; attempt < 100 && searchStatusReads() === readsBeforeTabs + 2; attempt++) await pause(20)
    assert.equal(searchStatusReads(), readsBeforeTabs + 3, 'A results change reads the search status again')
    await pollStatusNow()
    assert.equal(searchStatusReads(), readsBeforeTabs + 3, 'A status poll with the same results reads nothing')
    await click('Refresh search status')
    for (let attempt = 0; attempt < 100 && searchStatusReads() === readsBeforeTabs + 3; attempt++) await pause(20)
    assert.equal(searchStatusReads(), readsBeforeTabs + 4, 'Refreshing reads the search status again')
    config = configBeforeTabs
    await reload(`location.hash='config'`)
    console.log(
      'PASS settings tabs keep one ResizeObserver, slide by transform, and reuse the search status until it changes',
    )

    await wait(`document.querySelector('input[name=download_mode]')`)
    await openSettingsTab('Downloads')
    assert.ok(
      await evaluate(
        `document.querySelector('[role=tab][aria-selected=true]') === document.activeElement && document.activeElement.textContent.trim() === 'Downloads' && !document.querySelector('input[name=sonarr_url]').getClientRects().length`,
      ),
      'A settings tab shows its own section only',
    )
    await key('ArrowRight')
    assert.equal(
      await evaluate(
        `document.activeElement.getAttribute('aria-selected') + document.activeElement.textContent.trim()`,
      ),
      'trueRelease preferences',
      'Arrow keys move between settings tabs',
    )
    await openSettingsTab('Downloads')
    assert.deepEqual(
      await evaluate(
        `[...document.querySelectorAll('input[name=download_mode]')].map(input => [input.closest('label').textContent.trim(), input.checked])`,
      ),
      [
        ['Torrents only (qBittorrent)', true],
        ['Usenet only (SABnzbd)', false],
        ['Choose per release', false],
      ],
      'Download method offers three modes with torrents only selected',
    )
    assert.ok(
      await evaluate(
        `document.querySelector('input[name=download_mode]').closest('[role=radiogroup]').getClientRects().length > 0`,
      ),
      'The download method choice is reachable without extra expansion',
    )
    assert.ok(
      await evaluate(
        `Boolean(document.querySelector('input[name=qbittorrent_url]')) && !document.querySelector('input[name=sabnzbd_url]') && !document.querySelector('input[name=animetosho_url]')`,
      ),
      'Torrents-only mode shows qBittorrent and hides the SABnzbd and Usenet indexer cards',
    )
    await evaluate(`document.querySelectorAll('input[name=download_mode]')[2].click()`)
    await wait(
      `document.querySelector('input[name=sabnzbd_url]') && document.querySelector('input[name=qbittorrent_url]')`,
    )
    assert.ok(
      await evaluate(
        `(() => { const card = [...document.querySelectorAll('section')].find(section => section.querySelector('h3')?.textContent === 'SABnzbd'); return Boolean(card && card.querySelector('input[name=sabnzbd_url]') && card.querySelector('input[name=sabnzbd_key]') && card.querySelector('input[name=sabnzbd_sonarr_category]') && card.querySelector('input[name=sabnzbd_radarr_category]')) })()`,
      ),
      'The SABnzbd card collects its URL, key, and per-app categories',
    )
    await wait(
      `document.body.textContent.includes('Search AnimeTosho for NZBs') && document.body.textContent.includes('Search AmeNZB for NZBs')`,
    )
    assert.ok(
      await evaluate(
        `Boolean(document.querySelector('input[name=animetosho_url]') && document.querySelector('input[name=amenzb_url]') && document.querySelector('input[name=amenzb_key]'))`,
      ),
      'Both Usenet sources are configurable',
    )
    assert.ok(
      await evaluate(`!document.body.textContent.includes('Usenet-only mode needs a working SABnzbd connection.')`),
      'Torrents-only mode shows no Usenet warning',
    )
    await evaluate(`document.querySelectorAll('input[name=download_mode]')[1].click()`)
    await wait(`document.body.textContent.includes('Usenet-only mode needs a working SABnzbd connection.')`)
    assert.ok(
      await evaluate(
        `!document.querySelector('input[name=qbittorrent_url]') && Boolean(document.querySelector('input[name=sabnzbd_url]'))`,
      ),
      'Usenet-only mode hides the qBittorrent card',
    )
    assert.ok(
      await evaluate(
        `document.querySelector('input[name=download_mode]').closest('[role=radiogroup]').parentElement.textContent.includes('Usenet-only mode needs a working SABnzbd connection.')`,
      ),
      'The warning sits with the download method choice',
    )
    await capture('settings-usenet-warning')
    await evaluate(`document.querySelectorAll('input[name=download_mode]')[0].click()`)
    await wait(
      `document.querySelector('input[name=download_mode]').checked && !document.body.textContent.includes('Usenet-only mode needs a working SABnzbd connection.')`,
    )
    assert.ok(
      await evaluate(`!document.body.textContent.includes('Unsaved changes')`),
      'Restoring the saved download method leaves no unsaved draft',
    )
    console.log('PASS download method radios, SABnzbd and Usenet source cards, and the Usenet-only warning')

    const configBefore = structuredClone(config)
    const overridesBefore = statusOverrides
    const savedBefore = saved.length
    await openSettingsTab('Library sources')
    const sonarrScope = `[...document.querySelectorAll('section')].find(section => section.querySelector('h3')?.textContent === 'Sonarr').querySelector('details')`
    assert.ok(
      await evaluate(`${sonarrScope}.querySelector('summary').textContent.includes('All series')`),
      'An empty scope scans every series',
    )
    await evaluate(`${sonarrScope}.querySelector('summary').click()`)
    await wait(
      `[...${sonarrScope}.querySelectorAll('button[aria-pressed]')].some(button => button.textContent === 'fixture-anime')`,
    )
    assert.equal(
      last(optionRequests).service,
      'sonarr',
      'Opening a scope reads the tags and root folders of that instance',
    )
    assert.equal(
      last(optionRequests).config.sonarr_url,
      'http://next.local',
      'The unsaved draft decides which instance is read',
    )
    await evaluate(`${sonarrScope}.querySelector('[role=switch]').click()`)
    await evaluate(
      `[...${sonarrScope}.querySelectorAll('button[aria-pressed]')].find(button => button.textContent === 'fixture-anime').click()`,
    )
    await wait(
      `${sonarrScope}.querySelector('summary').textContent.includes('Only anime series, tagged fixture-anime')`,
    )
    assert.equal(
      await evaluate(`${sonarrScope}.querySelector('input[type=text]').value`),
      'fixture-anime',
      'A picked tag is written into its list',
    )
    assert.equal(
      await evaluate(`[...${sonarrScope}.querySelectorAll('button[aria-pressed=true]')].length`),
      1,
      'The picked tag is marked in the list it was picked for only',
    )
    await click('Add Sonarr instance')
    await wait(`document.querySelector('[id^="instance-"] input')`)
    await pause(100)
    assert.equal(
      await evaluate(
        `document.activeElement === document.querySelector('[id^="instance-"] input') && document.activeElement.value`,
      ),
      'Sonarr 2',
      'A new instance is named and focused',
    )
    await fill('[id^="instance-"] input[type=url]', 'http://sonarr-4k.local')
    await fill('[id^="instance-"] input[type=password]', 'instance-key')
    await wait(
      `[...document.querySelectorAll('input[readonly]')].some(input => input.value.includes('/api/webhooks/sonarr/'))`,
    )
    assert.ok(
      await evaluate(`document.querySelector('[id^="instance-"] header').textContent.includes('Configured')`),
      'The new instance reports its connection state in its card',
    )
    await openSettingsTab('Release preferences')
    await wait(`document.querySelector('input[name=release_target_size]')?.getClientRects().length`)
    assert.deepEqual(
      await evaluate(`[...document.querySelectorAll('input[name=release_target_size]')].map(input => input.checked)`),
      [true, false],
      'The largest release is the default target',
    )
    await evaluate(`document.querySelectorAll('input[name=release_target_size]')[1].click()`)
    await fill('input[placeholder="No limit"]', '4')
    await fill('input[placeholder="Group A, Group B"]', 'BadGroup, Other')
    await wait(
      `document.querySelectorAll('input[name=release_target_size]')[1].checked && document.querySelector('input[placeholder="No limit"]').value === '4'`,
    )
    assert.equal(
      await evaluate(`document.querySelector('input[placeholder="Group A, Group B"]').value`),
      'BadGroup, Other',
      'A typed list keeps its commas while it is edited',
    )
    await openSettingsTab('Library sources')
    await capture('settings-library-sources')
    await openSettingsTab('Automation')
    await evaluate(`document.querySelector('[aria-labelledby="arr-status-tags-label"]').click()`)
    assert.ok(
      await evaluate(`document.getElementById('arr-unmonitor-best-label-hint').textContent.includes('next scan')`),
      'Unmonitoring says when it takes effect',
    )
    assert.ok(
      await evaluate(`document.getElementById('arr-unmonitor-best-label-hint').textContent.includes('Radarr movie')`),
      'Unmonitoring says it covers Radarr movies',
    )
    assert.ok(
      await evaluate(`document.getElementById('arr-unmonitor-best-label-hint').textContent.includes('in part')`),
      'Unmonitoring says a season with an ignored part stays monitored',
    )
    await evaluate(`document.querySelector('[aria-labelledby="arr-unmonitor-best-label"]').click()`)
    await wait(`document.querySelector('input[name=arr_tag_best]')`)
    assert.equal(await evaluate(`document.querySelector('input[name=arr_tag_best]').placeholder`), 'seadex-best')
    await fill('input[name=arr_tag_best]', 'Bad Tag')
    await wait(`document.body.textContent.includes('Use lowercase letters, digits, and hyphens only')`)
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('[role=tab]')].find(tab => tab.textContent.includes('Automation')).textContent.includes('needs attention')`,
      ),
      'A settings tab with an invalid value says it needs attention',
    )
    await openSettingsTab('General')
    await click('Save configuration')
    await wait(`document.body.textContent.includes('Fix the status tag names before saving')`)
    assert.equal(saved.length, savedBefore, 'An invalid tag name is not saved')
    assert.ok(
      await evaluate(`document.querySelector('input[name=arr_tag_best]').getClientRects().length > 0`),
      'Saving with an invalid tag name returns to its section',
    )
    await fill('input[name=arr_tag_best]', 'top-release')
    await click('Save configuration')
    await wait(`document.body.textContent.includes('All configuration changes saved')`)
    assert.ok(
      await evaluate(`document.body.textContent.includes('Scan the library to apply the new scope and preferences')`),
      'Saving scan settings says that a scan applies them',
    )
    const scanSettings = last(saved)
    assert.deepEqual(scanSettings.sonarr_scope, {
      anime_only: true,
      include_tags: ['fixture-anime'],
      exclude_tags: [],
      root_folders: [],
    })
    assert.deepEqual(
      scanSettings.arr_instances?.map(({ id, ...instance }) => [/^[a-f0-9]{8}$/.test(id), instance]),
      [
        [
          true,
          {
            kind: 'sonarr',
            name: 'Sonarr 2',
            url: 'http://sonarr-4k.local',
            key: 'instance-key',
            key_configured: false,
            category: 'sonarr-anime',
            sabnzbd_category: 'sonarr-anime',
            scope: { anime_only: false, include_tags: [], exclude_tags: [], root_folders: [] },
          },
        ],
      ],
    )
    assert.deepEqual(scanSettings.release_preferences, {
      size: 'smallest',
      dual_audio: false,
      max_episode_gb: 4,
      ignored_groups: ['BadGroup', 'Other'],
      ignored_trackers: [],
      accept_alternatives: false,
      strict: false,
    })
    assert.deepEqual([scanSettings.arr_tags_enabled, scanSettings.arr_tag_best], [true, 'top-release'])
    assert.equal(scanSettings.arr_unmonitor_best_owned, true, 'Unmonitoring Best owned seasons and movies is saved')
    assert.equal(
      await evaluate(`document.querySelector('[id^="instance-"] input[type=password]').value`),
      '',
      'A saved instance key is not shown again',
    )
    await evaluate(`document.querySelector('[aria-label="Remove Sonarr 2"]').click()`)
    await wait(
      `!document.querySelector('[id^="instance-"]') && document.body.textContent.includes('Sonarr 2 removed') && document.body.textContent.includes('Unsaved changes')`,
    )
    await click('Undo')
    await wait(`document.querySelector('[id^="instance-"]') && !document.body.textContent.includes('Unsaved changes')`)
    await openSettingsTab('Library sources')
    await capture('settings-instances-desktop')
    config = configBefore
    statusOverrides = { ...overridesBefore, settings_changed: true }
    await reload()
    await wait(`document.querySelector('input[name=sonarr_url]')`)
    await click('Library')
    await wait(
      `[...document.querySelectorAll('[role=status]')].some(notice => notice.getClientRects().length && notice.textContent.includes('Results not scanned since then still reflect the earlier settings'))`,
    )
    statusOverrides = overridesBefore
    await reload()
    await wait(`document.querySelector('.library-grid')`)
    await click('Configuration')
    await wait(`document.querySelector('input[name=sonarr_url]') && !document.querySelector('[id^="instance-"]')`)
    console.log(
      'PASS library scope picking, additional instance, release preferences, status tag validation, and the stale-results notice',
    )

    for (const origin of [base, plainHttpBase]) {
      config = structuredClone(configBefore)
      const savedBeforeAdding = saved.length
      await send('Page.navigate', { url: 'about:blank' })
      await send('Page.navigate', { url: `${origin}/#config` })
      await wait(`document.querySelector('input[name=sonarr_url]')`)
      assert.equal(
        await evaluate(`isSecureContext`),
        origin === base,
        'Only the loopback address is a secure context, not the plain-HTTP host name',
      )
      await openSettingsTab('Library sources')
      for (const kind of ['Sonarr', 'Radarr']) {
        await click(`Add ${kind} instance`)
        await wait(
          `document.activeElement.closest('[id^="instance-"]') && document.activeElement.value === '${kind} 2'`,
        )
        const card = await evaluate<string>(`document.activeElement.closest('[id^="instance-"]').id`)
        await fill(`#${card} input[type=url]`, `http://${kind.toLowerCase()}-4k.local`)
        await fill(`#${card} input[type=password]`, `${kind} key`)
      }
      await click('Save configuration')
      await wait(`document.body.textContent.includes('All configuration changes saved')`)
      assert.equal(saved.length, savedBeforeAdding + 1)
      const added = last(saved).arr_instances ?? []
      assert.deepEqual(
        added.map(({ name, url, key }) => [name, url, key]),
        [
          ['Sonarr 2', 'http://sonarr-4k.local', 'Sonarr key'],
          ['Radarr 2', 'http://radarr-4k.local', 'Radarr key'],
        ],
        `Each Add button adds one instance at ${origin}, and saving keeps both`,
      )
      assert.ok(
        added.every(({ id }) => /^[a-f0-9]{8}$/.test(id)) && added[0].id !== added[1].id,
        'Each new instance gets its own identifier',
      )
      await openSettingsTab('Automation')
      await press('[aria-label="Copy Radarr 2 webhook URL"]')
      await wait(`document.body.textContent.includes('Radarr 2 webhook URL copied')`)
      assert.equal(await pastedText(), `${origin}/api/webhooks/radarr/${added[1].id}`)
    }
    config = configBefore
    await send('Page.navigate', { url: `${base}/#config` })
    await wait(`document.querySelector('input[name=sonarr_url]') && !document.querySelector('[id^="instance-"]')`)
    console.log('PASS instances are added and saved and webhook addresses copied on localhost and over plain HTTP')
  }

  if (runsPart(3)) {
    const configBeforeSaves = config
    const allSaved = `document.body.textContent.includes('All configuration changes saved')`
    const unsaved = `document.body.textContent.includes('Unsaved changes')`
    const saving = `document.body.textContent.includes('Saving…')`
    const openSavedConfig = async (settings: ConfigUpdate = {}) => {
      config = configBeforeSaves
      saveFixtureConfig(settings)
      await reload(`location.hash='config'`)
      await wait(`document.querySelector('input[name=sonarr_url]') && ${allSaved}`)
    }
    const saveChanges = async () => {
      await wait(unsaved)
      await click('Save configuration')
      await wait(allSaved)
    }
    const shown = (selector: string) =>
      evaluate<{ value: string; placeholder: string }>(
        `(({ value, placeholder }) => ({ value, placeholder }))(document.querySelector(${JSON.stringify(selector)}))`,
      )
    const storedKeyShown = { value: '', placeholder: '••••••••  Configured' }

    await openSavedConfig()
    await fill('input[name=sonarr_key]', 'replacement key')
    await saveChanges()
    assert.equal(storedConfig.sonarr_key, 'replacement key')
    assert.deepEqual(await shown('input[name=sonarr_key]'), storedKeyShown, 'A replaced key reads as configured')
    const address = storedConfig.sonarr_url
    await fill('input[name=sonarr_url]', address + '/')
    await saveChanges()
    assert.equal((await shown('input[name=sonarr_url]')).value, address, 'An address shows as it was saved')

    const clearSonarrKey = async () => {
      await openSavedConfig()
      await evaluate(`document.querySelector('[aria-label="Clear stored sonarr key"]').click()`)
      await wait(`document.querySelector('dialog[open]')`)
      await click('Clear credential')
      await wait(`!document.querySelector('dialog[open]')`)
    }
    await clearSonarrKey()
    await fill('input[name=sonarr_key]', 'typed')
    await fill('input[name=sonarr_key]', '')
    await saveChanges()
    assert.equal(storedConfig.sonarr_key, '', 'A cleared key is removed, whatever was typed in between')
    await clearSonarrKey()
    await fill('input[name=sonarr_key]', 'new key')
    await saveChanges()
    assert.equal(storedConfig.sonarr_key, 'new key', 'A key typed after clearing the old one is stored')

    const instanceCard = async () => {
      const key = await shown('#instance-aaaa1111 input[type=password]')
      return {
        badge: await evaluate<string>(`document.querySelector('#instance-aaaa1111 header > span[title]').textContent`),
        key: key.placeholder,
      }
    }
    const storedInstance = {
      id: 'aaaa1111',
      kind: 'sonarr' as const,
      name: 'Sonarr 4K',
      url: 'http://sonarr-4k.local',
      key: 'instance key',
      category: 'sonarr-4k',
      sabnzbd_category: 'sonarr-4k',
      scope: EMPTY_LIBRARY_SCOPE,
    }
    const removeTestedInstance = async () => {
      await openSavedConfig({
        arr_instances: [storedInstance],
      })
      await evaluate(`document.querySelector('#instance-aaaa1111 header ~ div:last-of-type button').click()`)
      await wait(`document.querySelector('#instance-aaaa1111 header').textContent.includes('Connected')`)
      await evaluate(`document.querySelector('[aria-label="Remove Sonarr 4K"]').click()`)
      await wait(`!document.querySelector('#instance-aaaa1111') && ${unsaved}`)
    }
    await removeTestedInstance()
    await click('Undo')
    await wait(`document.querySelector('#instance-aaaa1111') && ${allSaved}`)
    assert.deepEqual(
      await instanceCard(),
      { badge: 'Connected', key: storedKeyShown.placeholder },
      'Undoing a removal before it is saved brings back the instance with its key',
    )

    await removeTestedInstance()
    await saveChanges()
    assert.deepEqual(storedConfig.arr_instances, [])
    await click('Undo')
    await wait(`document.querySelector('#instance-aaaa1111') && ${unsaved}`)
    assert.deepEqual(
      await instanceCard(),
      { badge: 'Not configured', key: 'Enter the Sonarr API key' },
      'Undoing a removal after it was saved asks for the key, which the server no longer has',
    )
    await fill('#instance-aaaa1111 input[type=password]', 'entered again')
    await saveChanges()
    assert.deepEqual(
      storedConfig.arr_instances.map(({ name, url, key }) => [name, url, key]),
      [['Sonarr 4K', 'http://sonarr-4k.local', 'entered again']],
    )

    await removeTestedInstance()
    const save = Promise.withResolvers<void>()
    saveHeld = save.promise
    await click('Save configuration')
    await wait(saving)
    await click('Undo')
    save.resolve()
    saveHeld = null
    await wait(`!${saving}`)
    assert.deepEqual(storedConfig.arr_instances, [])
    await wait(`document.querySelector('#instance-aaaa1111') && ${unsaved}`)
    assert.deepEqual(
      await instanceCard(),
      { badge: 'Not configured', key: 'Enter the Sonarr API key' },
      'Undoing a removal while it is being saved brings the instance back once the save is through',
    )

    await openSavedConfig()
    config = {
      ...config,
      sonarr_key_configured: false,
      arr_instances: [{ ...storedInstance, key: '', key_configured: false }],
      credentials_problem: 'The encryption key file /app/data/.seadex-key is missing.',
      lost_credentials: ['sonarr_key', 'arr:aaaa1111'],
    }
    await reload(`location.hash='config'`)
    const notice = `document.body.textContent.includes('Your saved credentials cannot be read')`
    await wait(`${notice} && document.querySelector('#instance-aaaa1111') && ${allSaved}`)
    assert.equal(
      await evaluate(`document.querySelector('section[aria-label="Connection checklist"]') === null`),
      true,
      'Credentials that cannot be read do not start the guided setup again',
    )
    assert.equal(
      await evaluate(`document.body.textContent.includes('enter these again: Sonarr API key, Sonarr 4K API key.')`),
      true,
    )
    await fill('input[name=sonarr_key]', 'entered again')
    await saveChanges()
    assert.equal(storedConfig.sonarr_key, 'entered again', 'One key can be saved while another instance has none')
    await wait(`!${notice}`)

    config = {
      ...config,
      sonarr_key_configured: false,
      qbittorrent_pass_configured: false,
      lost_credentials: ['sonarr_key', 'qbittorrent_pass', 'arr:aaaa1111'],
    }
    await reload(`location.hash='config'`)
    const lostNotice = `[...document.querySelectorAll('[role=alert]')].find(alert => alert.textContent.includes('credentials were lost'))`
    const lostNames = () =>
      evaluate(`[...(${lostNotice}?.querySelectorAll('li > span') ?? [])].map(name => name.textContent)`)
    await wait(`${lostNotice} && document.querySelector('#instance-aaaa1111') && ${allSaved}`)
    assert.deepEqual(await lostNames(), ['Sonarr API key', 'qBittorrent password', 'Sonarr 4K API key'])
    assert.equal(await evaluate(`document.querySelector('section[aria-label="Connection checklist"]') === null`), true)
    await fill('input[name=sonarr_key]', 'entered again')
    await evaluate(`document.querySelector('[aria-label="qBittorrent password is not needed"]').click()`)
    await saveChanges()
    assert.deepEqual(await lostNames(), ['Sonarr 4K API key'], 'What was entered or not needed is no longer named')
    assert.deepEqual(saved.at(-1)?.clear_secrets, ['qbittorrent_pass'])
    await fill('#instance-aaaa1111 input[type=password]', 'entered again')
    await saveChanges()
    await wait(`!${lostNotice}`)

    const tagSwitch = `document.querySelector('[aria-labelledby="arr-status-tags-label"]')`
    const tagField = 'input[name=arr_tag_best]'
    await openSavedConfig({ arr_tags_enabled: true, arr_tag_best: 'top-release' })
    await openSettingsTab('Automation')
    await fill(tagField, 'Bad Tag')
    await fill('input[name=sonarr_category]', 'series')
    const savesBeforeTags = saved.length
    await click('Save configuration')
    await wait(`document.body.textContent.includes('Fix the status tag names before saving')`)
    assert.equal(saved.length, savesBeforeTags, 'An invalid tag name blocks saving while status tags are on')
    await evaluate(`${tagSwitch}.click()`)
    await wait(`!document.querySelector('${tagField}')`)
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('[role=tab]')].every(tab => !tab.textContent.includes('needs attention'))`,
      ),
      'A tag name nobody sees needs no attention',
    )
    await saveChanges()
    assert.deepEqual(
      [storedConfig.arr_tags_enabled, storedConfig.arr_tag_best, storedConfig.sonarr_category],
      [false, 'top-release', 'series'],
      'Other settings are saved while status tags are off, and the saved tag names stay',
    )
    await evaluate(`${tagSwitch}.click()`)
    await wait(`document.querySelector('${tagField}')`)
    assert.equal((await shown(tagField)).value, 'top-release', 'The saved tag names are back in the form')
    await evaluate(`${tagSwitch}.click()`)
    await wait(allSaved)
    config = configBeforeSaves
    await reload(`location.hash='config'`)
    await wait(`document.querySelector('input[name=sonarr_url]')`)
    console.log(
      'PASS a save shows the saved configuration, cleared keys go, Undo asks for a lost key, and hidden tag names never block it',
    )

    fixtureHistory = readableHistory()
    await click('Scan history')
    await wait(`document.querySelector('article [data-history-row]')?.closest('section')`)
    assert.ok(
      await evaluate(
        `(() => { const row = [...document.querySelectorAll('article [data-history-row]')].find(row => row.textContent.includes('To LOVE-Ru')); return row && row.textContent.includes('unchanged') && !row.textContent.includes('→toUpgrade available') })()`,
      ),
      'History marks an unchanged status instead of showing a transition',
    )
    assert.ok(
      await evaluate(
        `(() => { const row = [...document.querySelectorAll('article [data-history-row]')].find(row => row.textContent.includes('To LOVE-Ru')); return row && row.textContent.includes('Best release changed') && row.textContent.includes('Old group (AB) → New group (Nyaa)') && row.textContent.includes('Season 2') })()`,
      ),
      'Compact history shows the action, season and both release groups',
    )
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('article h4')].map(heading => heading.firstChild.textContent).join('|') === 'Resolved|Updated|Added|Removed'`,
      ),
      'An expanded scan sections its changes by type',
    )
    assert.ok(
      await evaluate(
        `(() => { const digest = document.querySelector('[aria-labelledby="history-digest-title"]')?.textContent || ''; return digest.includes('Nothing new needs your attention') && digest.includes('3 updated') && !digest.includes('Example anime') })()`,
      ),
      'The digest leaves out a resolution the current library no longer shows',
    )
    await evaluate(
      `[...document.querySelectorAll('article details summary')].find(summary => summary.textContent.includes('SeaDex note updated')).focus()`,
    )
    await key('Enter')
    assert.ok(
      await evaluate(
        `(() => { const notes = document.activeElement.closest('details'); return notes.open && notes.innerText.includes('Use the weekly releases') && notes.innerText.includes('Use the season batch') })()`,
      ),
      'History reveals both note versions with the keyboard',
    )
    await evaluate(`document.querySelectorAll('[aria-label="Dismiss notification"]').forEach(button => button.click())`)
    await capture('history-clear-desktop')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    assert.ok(await evaluate(`document.documentElement.scrollWidth <= innerWidth`), 'Readable history fits mobile')
    await evaluate(
      `[...document.querySelectorAll('article [data-history-row]')].find(row => row.textContent.includes('To LOVE-Ru')).scrollIntoView({ block: 'start' })`,
    )
    await capture('history-clear-mobile')
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    console.log('PASS action-first history details and unchanged-status context on desktop and mobile')

    const historyReadsSince = (start: number) =>
      apiRequests.slice(start).filter(request => request.path === '/api/history').length
    const historyDigestShown = `Boolean(document.querySelector('[aria-labelledby="history-digest-title"]')?.getClientRects().length)`
    const historyRowsShown = `[...document.querySelectorAll('article [data-history-row]')].some(row => row.getClientRects().length)`
    let historyRequestsBefore = apiRequests.length
    for (let round = 0; round < 2; round++) {
      await click('Library')
      await click('Scan history')
      assert.ok(
        await evaluate(`${historyDigestShown} && ${historyRowsShown}`),
        'Scan history shows its visit summary and scans as soon as it opens',
      )
    }
    await pause(300)
    assert.equal(
      historyReadsSince(historyRequestsBefore),
      0,
      'Returning to Scan history with no scan in between reads no history',
    )
    await click('Library')
    statusOverrides = { running: true, message: 'Scanning library' }
    await pollStatusNow()
    statusOverrides = { last_run: '2026-10-03 09:00:00' }
    await pollStatusNow()
    let releaseHistoryRead = () => {}
    historyHeld = new Promise(resolve => {
      releaseHistoryRead = resolve
    })
    historyRequestsBefore = apiRequests.length
    await click('Scan history')
    for (let attempt = 0; attempt < 150 && !historyReadsSince(historyRequestsBefore); attempt++) await pause(20)
    assert.equal(historyReadsSince(historyRequestsBefore), 1, 'Returning to Scan history after a scan reads it again')
    assert.ok(
      await evaluate(
        `${historyDigestShown} && ${historyRowsShown} && !document.querySelector('[aria-label="Loading scan history"]')`,
      ),
      'The visit summary and scans stay shown while the history reloads',
    )
    releaseHistoryRead()
    historyHeld = null
    for (
      let attempt = 0;
      attempt < 150 &&
      !apiRequests.slice(historyRequestsBefore).find(request => request.path === '/api/history')?.answered;
      attempt++
    )
      await pause(20)
    await click('Library')
    await click('Scan history')
    await pause(300)
    assert.equal(historyReadsSince(historyRequestsBefore), 1, 'A finished scan reads Scan history again only once')
    statusOverrides = {}
    await pollStatusNow()
    await evaluate(`document.querySelector('[aria-label="Dismiss scan completion"]')?.click()`)
    await wait(
      `[...document.querySelectorAll('button')].some(button => button.getClientRects().length && button.textContent.trim() === 'Refresh')`,
    )
    console.log('PASS Scan history reopens without reading again until a scan finishes, keeping its summary meanwhile')

    const spaceReadsSince = (start: number) =>
      apiRequests.slice(start).filter(request => request.path === '/api/download-space').length
    const showPage = async (route: 'anime' | 'history' | 'config' | 'log') => {
      await evaluate(`location.hash = ${JSON.stringify(route)}`)
      if (route === 'anime')
        await wait(`document.querySelector('[aria-label="Library results"]')?.getClientRects().length`)
      await pause(200)
    }
    const awayAndBack = async (route: 'history' | 'config' | 'log') => {
      await showPage(route)
      await showPage('anime')
    }
    const settleSpaceRead = async (start: number) => {
      for (
        let attempt = 0;
        attempt < 150 && !apiRequests.slice(start).find(request => request.path === '/api/download-space')?.answered;
        attempt++
      )
        await pause(20)
    }
    await showPage('history')
    statusOverrides = { last_run: '2026-10-04 08:00:00' }
    await pollStatusNow()
    let spaceRequestsBefore = apiRequests.length
    await showPage('anime')
    await settleSpaceRead(spaceRequestsBefore)
    for (const route of ['history', 'config', 'log', 'history', 'config'] as const) await awayAndBack(route)
    assert.equal(spaceReadsSince(spaceRequestsBefore), 1, 'Six Library visits within a minute read free space once')

    await showPage('history')
    spaceRequestsBefore = apiRequests.length
    statusOverrides = { last_run: '2026-10-04 09:00:00' }
    await pollStatusNow()
    await showPage('anime')
    await settleSpaceRead(spaceRequestsBefore)
    await awayAndBack('log')
    assert.equal(spaceReadsSince(spaceRequestsBefore), 1, 'A finished scan reads free space again once')

    const finishedBefore = activeFixtureDownloads().finished
    await showPage('history')
    spaceRequestsBefore = apiRequests.length
    statusOverrides = {
      ...statusOverrides,
      active_downloads: { count: 1, revision: 'fixture-download-moving', finished: finishedBefore },
    }
    await pollStatusNow()
    await showPage('anime')
    await pause(200)
    await awayAndBack('history')
    assert.equal(spaceReadsSince(spaceRequestsBefore), 0, 'A download changing phase reads no free space')

    await showPage('history')
    spaceRequestsBefore = apiRequests.length
    statusOverrides = {
      ...statusOverrides,
      active_downloads: { count: 0, revision: 'fixture-download-removed', finished: 'fixture-download-removed' },
    }
    await pollStatusNow()
    await showPage('anime')
    await settleSpaceRead(spaceRequestsBefore)
    await awayAndBack('history')
    assert.equal(
      spaceReadsSince(spaceRequestsBefore),
      1,
      'A download completing or removed reads free space again once',
    )

    spaceRequestsBefore = apiRequests.length
    await showPage('config')
    await wait(`document.querySelector('input[name=sonarr_url]')`)
    const sonarrUrl = await evaluate<string>(`document.querySelector('input[name=sonarr_url]').value`)
    const savesBefore = saved.length
    await fill('input[name=sonarr_url]', 'http://free-space.local')
    await click('Save configuration')
    for (let attempt = 0; attempt < 150 && saved.length === savesBefore; attempt++) await pause(20)
    await wait(`!document.body.textContent.includes('Unsaved changes')`)
    await fill('input[name=sonarr_url]', sonarrUrl)
    await click('Save configuration')
    for (let attempt = 0; attempt < 150 && saved.length === savesBefore + 1; attempt++) await pause(20)
    await wait(`!document.body.textContent.includes('Unsaved changes')`)
    assert.equal(saved.length, savesBefore + 2, 'Both configuration saves reach the server')
    assert.equal(spaceReadsSince(spaceRequestsBefore), 0, 'Saving reads no free space while the Library is not shown')
    await showPage('anime')
    await settleSpaceRead(spaceRequestsBefore)
    await awayAndBack('config')
    assert.equal(spaceReadsSince(spaceRequestsBefore), 1, 'A saved configuration reads free space again once')
    statusOverrides = {}
    await pollStatusNow()
    await evaluate(`document.querySelector('[aria-label="Dismiss scan completion"]')?.click()`)
    await evaluate(`document.querySelectorAll('[aria-label="Dismiss notification"]').forEach(button => button.click())`)
    await showPage('history')
    await wait(
      `[...document.querySelectorAll('button')].some(button => button.getClientRects().length && button.textContent.trim() === 'Refresh')`,
    )
    console.log('PASS Library free space is read once a minute at most, and again after a scan, a download or a save')

    const historyRoot = `[...document.querySelectorAll('h1')].find(heading => heading.textContent === 'Scan history').closest('section')`
    const historyCards = `[...${historyRoot}.querySelectorAll('article')]`
    fixtureHistory = [
      { id: 'long-0', run_at: '2026-11-18 10:35:34', trigger: 'manual', counts: { best: 3 }, changes: [] },
      {
        id: 'long-1',
        run_at: '2026-11-18 10:00:00',
        trigger: 'scheduled',
        counts: { best: 3 },
        change_counts: { upgrade: 1, removed: 9 },
        changes: [
          {
            key: 'u1',
            title: 'Upgrade target',
            arr: 'Sonarr',
            season: 2,
            type: 'upgrade',
            from: 'best',
            to: 'upgrade',
            best_group: 'Group',
          },
          ...Array.from({ length: 6 }, (_, index): ScanHistoryChange => ({
            key: 'r' + index,
            title: 'Removed title ' + index,
            arr: 'Radarr',
            season: 0,
            type: 'removed',
            from: 'best',
            to: null,
            best_group: null,
          })),
        ],
      },
      {
        id: 'long-failed',
        run_at: '2026-11-17 09:00:00',
        outcome: 'failed',
        error: 'Fixture catalog failure',
        counts: {},
        changes: [],
      },
      ...Array.from({ length: 11 }, (_, index): ScanHistoryEntry => ({
        id: 'long-old-' + index,
        run_at: `2026-11-16 08:${String(10 + index)}:00`,
        trigger: 'manual',
        counts: {},
        changes: [
          {
            key: 'o' + index,
            title: 'Older title ' + index,
            arr: 'Sonarr',
            season: 1,
            type: 'changed',
            from: 'best',
            to: 'best',
            best_group: null,
            details: ['Group (Nyaa) · Torrent changed'],
          },
        ],
      })),
    ]
    await evaluate(
      `[...${historyRoot}.querySelectorAll('button')].find(button => button.textContent.trim() === 'Refresh').click()`,
    )
    await wait(`${historyCards}.length === 10`)
    assert.equal(
      await evaluate(`${historyCards}.filter(card => card.querySelector('[aria-expanded="true"]')).length`),
      1,
      'Only the newest scan with changes opens by default',
    )
    assert.ok(
      await evaluate(
        `(() => { const open = ${historyCards}.find(card => card.querySelector('[aria-expanded="true"]')); return open.textContent.includes('Upgrade target') && open.textContent.includes('6 titles removed from your library') && open.querySelectorAll('[data-history-row]').length === 2 })()`,
      ),
      'Six bare removals fold into one group beneath the upgrade',
    )
    assert.ok(
      await evaluate(
        `${historyRoot}.textContent.includes('Scan history lists only the 7 most important of the 10 changes this scan found.')`,
      ),
      'A scan with more changes than history keeps says so',
    )
    assert.ok(
      await evaluate(
        `${historyRoot}.textContent.includes('1upgrade available') && ${historyRoot}.textContent.includes('9removed') && ${historyRoot}.textContent.includes('Fixture catalog failure')`,
      ),
      'Scan headers summarize change types and keep failure reasons visible',
    )
    assert.ok(
      await evaluate(
        `[...${historyRoot}.querySelectorAll('button')].some(button => button.textContent.includes('Show 4 older scans'))`,
      ),
      'Older scans are paged',
    )
    await evaluate(
      `[...${historyRoot}.querySelectorAll('button')].find(button => button.textContent.includes('Show 4 older scans')).click()`,
    )
    await wait(`${historyCards}.length === 14`)
    await fill('[placeholder^="Search titles, release groups"]', 's02')
    await wait(`${historyCards}.length === 1`)
    assert.ok(
      await evaluate(
        `${historyCards}[0].textContent.includes('Upgrade target') && ${historyRoot}.textContent.includes('Showing 1 of 10 changes')`,
      ),
      'A season search narrows scans and rows',
    )
    await evaluate(
      `[...${historyRoot}.querySelectorAll('button')].find(button => button.textContent.trim() === 'Reset filters').click()`,
    )
    await wait(`${historyCards}.length === 10`)
    await evaluate(
      `(() => { const select = ${historyRoot}.querySelector('select[aria-label="Scans shown"]'); select.value = 'attention'; select.dispatchEvent(new Event('change', { bubbles: true })) })()`,
    )
    await wait(`${historyCards}.length === 1 && ${historyCards}[0].textContent.includes('Failed')`)
    assert.ok(
      await evaluate(`document.documentElement.scrollWidth <= innerWidth`),
      'Filtered history fits the viewport',
    )
    console.log(
      'PASS collapsed history cards, change summaries, folded removals, paging, and season, scan and reset filters',
    )

    const historyChange = (
      key: string,
      title: string,
      type: ScanHistoryChange['type'],
      details: string[] = [],
    ): ScanHistoryChange => ({
      key,
      title,
      arr: 'Sonarr',
      season: 1,
      type,
      from: type === 'new' ? null : 'best',
      to: type === 'removed' ? null : type === 'upgrade' ? 'upgrade' : 'best',
      best_group: null,
      details,
    })
    const edited = ['Group (Nyaa) · Torrent changed']
    fixtureHistory = [
      {
        id: 'big-0',
        run_at: '2026-11-19 10:00:00',
        trigger: 'manual',
        counts: { best: 3 },
        changes: [
          historyChange('big-u', 'Big upgrade', 'upgrade'),
          ...Array.from({ length: 60 }, (_, index) =>
            historyChange('big-c' + index, 'Edited ' + index, 'changed', edited),
          ),
          ...Array.from({ length: 100 }, (_, index) => historyChange('big-n' + index, 'Added ' + index, 'new', edited)),
          ...Array.from({ length: 8 }, (_, index) => historyChange('big-r' + index, 'Dropped ' + index, 'removed')),
        ],
      },
      {
        id: 'big-1',
        run_at: '2026-11-19 09:00:00',
        trigger: 'manual',
        counts: { best: 3 },
        changes: [
          ...Array.from({ length: 3 }, (_, index) =>
            historyChange('steady' + index, 'Steady title ' + index, 'upgrade'),
          ),
          ...Array.from({ length: 6 }, (_, index) => historyChange('gone' + index, 'Gone title ' + index, 'removed')),
        ],
      },
      {
        id: 'big-2',
        run_at: '2026-11-19 08:00:00',
        trigger: 'manual',
        counts: { best: 3 },
        change_counts: { upgrade: 1, removed: 2 },
        changes: [historyChange('other', 'Other steady', 'upgrade')],
      },
    ]
    await evaluate(
      `(() => { const root = ${historyRoot}; const select = root.querySelector('select[aria-label="Scans shown"]'); select.value = 'all'; select.dispatchEvent(new Event('change', { bubbles: true })); [...root.querySelectorAll('button')].find(button => button.textContent.trim() === 'Refresh').click() })()`,
    )
    const historyScan = (id: string) => `${historyRoot}.querySelector('[data-history-scan="${id}"]')`
    const scanRows = (id: string) => `${historyScan(id)}?.querySelectorAll('[data-history-row]').length`
    await wait(`${historyCards}.length === 3 && ${scanRows('big-0')} === 40`)
    assert.ok(
      await evaluate(
        `[...${historyRoot}.querySelectorAll('[data-history-row]')].every(row => getComputedStyle(row).contentVisibility === 'auto')`,
      ),
      'Every history row skips its layout while off screen',
    )
    await evaluate(
      `[...${historyScan('big-0')}.querySelectorAll('header button')].find(button => button.textContent.trim() === '100added').click()`,
    )
    await wait(`document.activeElement?.tagName === 'H4' && document.activeElement.textContent.startsWith('Added')`)
    await pause(100)
    assert.equal(
      await evaluate(scanRows('big-0')),
      1 + 60 + 40,
      'A summary count shows the rows before its section and one page of it, not every row',
    )
    assert.ok(
      await evaluate(
        `[...${historyScan('big-0')}.querySelectorAll('button')].some(button => button.textContent.includes('remaining') || button.textContent.startsWith('Show'))`,
      ),
      'The rest of the scan stays behind "Show more"',
    )
    assert.deepEqual(
      await evaluate(
        `(() => { const header = ${historyScan('big-2')}.querySelector('header'); return [header.textContent.includes('2 removed'), [...header.querySelectorAll('p button')].map(button => button.textContent)] })()`,
      ),
      [true, ['1upgrade available']],
      'A count whose changes were all left out of the list is plain text, as there is no section to jump to',
    )
    const steadyToggle = `${historyScan('big-1')}.querySelector('[aria-expanded]')`
    const expandRenders = await recordRenders(async () => {
      await evaluate(`${steadyToggle}.click()`)
      await wait(`${steadyToggle}.getAttribute('aria-expanded') === 'true'`)
      await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
    })
    assert.deepEqual(
      [...new Set(expandRenders.filter(name => name.startsWith('scan ')))],
      ['scan big-1'],
      'Expanding one scan re-renders that scan alone',
    )
    const steadyGroup = `${historyScan('big-1')}.querySelector('details')`
    assert.equal(
      await evaluate(`${steadyGroup}.querySelectorAll('li').length`),
      0,
      'A closed group of library changes mounts none of its titles',
    )
    await evaluate(`${steadyGroup}.querySelector('summary').click()`)
    await wait(`${steadyGroup}.open && ${steadyGroup}.querySelectorAll('li').length === 6`)
    await evaluate(`document.querySelector('[placeholder^="Search titles, release groups"]').focus()`)
    const hashBeforeTyping = await evaluate<string>(`location.hash`)
    assert.equal(hashBeforeTyping, '#history')
    for (const character of 'Steady') {
      await send('Input.insertText', { text: character })
      await pause(40)
      assert.equal(await evaluate(`location.hash`), '#history', 'Typing does not write each keystroke to the address')
    }
    await wait(`location.hash === '#history?q=Steady' && ${historyCards}.length === 2`)
    const narrowRenders = await recordRenders(async () => {
      await send('Input.insertText', { text: ' title' })
      await wait(`${historyCards}.length === 1`)
      await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
    })
    assert.ok(
      narrowRenders.length > 0 && !narrowRenders.includes('scan big-1'),
      "A search that leaves a scan's matching changes alone does not re-render it",
    )
    await wait(`location.hash === '#history?q=Steady+title'`)
    await evaluate(
      `[...${historyRoot}.querySelectorAll('button')].find(button => button.textContent.trim() === 'Reset filters').click()`,
    )
    await wait(`${historyCards}.length === 3`)
    console.log(
      'PASS large history scans mount closed groups lazily, bound summary jumps, re-render only changed scans and debounce the address',
    )
    fixtureHistory = readableHistory()
    await evaluate(
      `(() => { const root = ${historyRoot}; const select = root.querySelector('select[aria-label="Scans shown"]'); select.value = 'all'; select.dispatchEvent(new Event('change', { bubbles: true })); [...root.querySelectorAll('button')].find(button => button.textContent.trim() === 'Refresh').click() })()`,
    )
    await wait(`document.body.textContent.includes('To LOVE-Ru')`)
    fixtureHistory = null
    await click('Example anime')
    await wait(`document.querySelector('dialog[open]')?.textContent.includes('Correct match')`)
    assert.deepEqual(
      await evaluate(
        `[...document.querySelectorAll('dialog[open] button[aria-label^="Pause download"]')].map(button => button.getAttribute('aria-label'))`,
      ),
      ['Pause download · S1 · Alternative'],
      'Only the release the client reports keeps download controls',
    )
    await click('Correct match')
    await wait(`document.querySelectorAll('dialog[open]').length === 2`)
    await key('Tab')
    assert.ok(await evaluate(`[...document.querySelectorAll('dialog[open]')].at(-1).contains(document.activeElement)`))
    await key('Escape')
    assert.equal(await evaluate(`document.querySelectorAll('dialog[open]').length`), 1)
    await key('Escape')
    await wait(`document.querySelectorAll('dialog[open]').length === 0`)
    console.log('PASS history opens current details and nested modal keyboard handling')

    progressMode = 'error'
    await reload()
    await wait(`document.querySelector('[aria-label="Active downloads"]')?.textContent.includes('qBittorrent · Error')`)
    assert.ok(
      await evaluate(
        `document.querySelector('[aria-label="Active downloads"]').textContent.includes('Fixture client error')`,
      ),
      'Rows surface the client error text',
    )
    assert.equal(
      await evaluate(`document.querySelectorAll('[aria-label="Active downloads"] [role="alert"]').length`),
      1,
      'An errored row announces itself',
    )
    progressMode = 'complete'
    await refreshDownloadProgress()
    await wait(`!document.querySelector('[aria-label="Active downloads"]')`)
    progressMode = 'absent'
    await refreshDownloadProgress()
    await click('Scan history')
    await click('Example anime')
    await wait(`document.querySelector('dialog[open]')?.textContent.includes('Correct match')`)
    await wait(
      `document.querySelectorAll('dialog[open] button[title^="Send this release"]').length === 2 && [...document.querySelectorAll('dialog[open] button[title^="Send this release"]')].every(button => !button.disabled)`,
    )
    await key('Escape')
    await wait(`document.querySelectorAll('dialog[open]').length === 0 && !document.querySelector('dialog')`)
    console.log('PASS release identity changes, download errors, and removal of completed torrents')

    {
      const beforeBrowsing = { fixtureResults, progressMode }
      fixtureResults = Array.from({ length: 65 }, (_, index) => ({
        ...example,
        key: `browse-${index}`,
        library_key: `Sonarr:browse${index}`,
        anilist_id: 300 + index,
        group_id: 300 + index,
        title: `Browsing anime ${index}`,
      }))
      const browsingRecord = (progress: number): DownloadProgress => ({
        ...progressFor(),
        record_id: 'record-browsing',
        title: 'Browsing anime 7',
        associations: [{ key: 'browse-7', release: 1 }],
        progress,
        downloaded: progress * 200,
      })
      progressOverrides = { 'record-browsing': browsingRecord(0.5) }
      revision++
      await reload()
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 60`)
      const tiedCard = `[...document.querySelectorAll('[aria-label="Library results"] article')].find(card => card.querySelector('h3')?.textContent === 'Browsing anime 7')`
      const tiedProgress = (percent: number) =>
        `${tiedCard}?.querySelector('[aria-label="Active downloads"] [role="progressbar"]')?.getAttribute('aria-valuenow') === '${percent}'`
      const onlyTiedCardDownloads = `[...document.querySelectorAll('[aria-label="Active downloads"]')].every(region => region.closest('article')?.querySelector('h3')?.textContent === 'Browsing anime 7')`
      if (!(await evaluate(`Boolean(${tiedCard})`))) await click('Next')
      await wait(tiedProgress(50))
      assert.ok(await evaluate(onlyTiedCardDownloads), 'Only the card of the download shows it')
      await evaluate(nextFrames)
      const tiedKey = await evaluate<string>(`${tiedCard}.dataset.libraryKey`)
      const tickRenders = await recordRenders(async () => {
        progressOverrides = { 'record-browsing': browsingRecord(0.75) }
        await refreshDownloadProgress()
        await wait(tiedProgress(75))
        await evaluate(nextFrames)
      })
      assert.ok(tickRenders.includes(`card ${tiedKey}`), 'The card of the download shows its live progress')
      assert.deepEqual(
        [...new Set(tickRenders.filter(where => where !== 'timestamp'))],
        [`card ${tiedKey}`],
        'A progress update re-renders only the card of that download',
      )

      await fill('input[type=search]', 'Browsing anime 7')
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 1`)
      await wait(tiedProgress(75))
      await fill('input[type=search]', '')
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 60`)
      if (!(await evaluate(`Boolean(${tiedCard})`))) await click('Next')
      await wait(tiedProgress(75))
      assert.ok(await evaluate(onlyTiedCardDownloads), 'Searching and paging keep the download on its own card')

      eventStreamServed = true
      await reload()
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 60`)
      if (!(await evaluate(`Boolean(${tiedCard})`))) await click('Next')
      await wait(tiedProgress(75))
      for (let attempt = 0; attempt < 200 && !eventStreams.size; attempt++) await pause(10)
      assert.equal(eventStreams.size, 1, 'The library opens one event stream')
      await evaluate(nextFrames)
      const progressReadsBefore = asked('/api/downloads').length
      progressOverrides = { 'record-browsing': browsingRecord(0.9) }
      sendDownloadsEvent()
      await wait(tiedProgress(90))
      await advanceClock(3500)
      assert.equal(
        asked('/api/downloads').length,
        progressReadsBefore,
        'While the event stream is connected the page polls no download progress',
      )
      eventStreamServed = false
      endEventStreams()
      console.log('PASS a download’s progress arrives over the event stream, with no progress polls')

      progressOverrides = null
      ;({ fixtureResults, progressMode } = beforeBrowsing)
      revision++
      await reload()
      await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
      console.log('PASS browsing the library while a download runs re-renders only the card of that download')
    }

    const beforeSharedProgress = { fixtureResults, progressMode }
    const sharedRelease = { ...release('Shared current acquisition', 'b'), selected_files: ['01.mkv'] }
    const sharedSecondSeason = {
      ...example,
      key: 'Sonarr:1:2:Shared',
      season: 2,
      releases: [{ ...sharedRelease, selected_files: ['02.mkv'] }],
    }
    fixtureResults = [
      { ...example, releases: [sharedRelease, release('Replacement acquisition', 'd')] },
      sharedSecondSeason,
    ]
    const sharedRecord = {
      ...progressFor(),
      record_id: 'record-shared',
      associations: [
        { key: example.key, release: 0 },
        { key: sharedSecondSeason.key, release: 0 },
        { key: example.key, release: 0 },
      ],
      scope: ['01.mkv', '02.mkv'],
      release_group: 'Shared current acquisition',
    }
    const obsoleteRecord = {
      ...progressFor(),
      record_id: 'record-obsolete-original',
      source_hash: 'c'.repeat(40),
      native_id: 'c'.repeat(40),
      associations: [{ key: example.key, release: 1 }],
      release_group: 'Original obsolete acquisition',
    }
    progressOverrides = { [sharedRecord.record_id]: sharedRecord, [obsoleteRecord.record_id]: obsoleteRecord }
    await reload()
    await wait(
      `document.querySelector('[aria-label="Active downloads"]')?.textContent.includes('Original obsolete acquisition')`,
    )
    assert.equal(
      await evaluate(
        `document.querySelectorAll('[aria-label="Active downloads"] button[aria-label^="Pause download"]').length`,
      ),
      2,
      'Shared associations do not duplicate record controls on the card',
    )
    await click('Details')
    await wait(`document.querySelectorAll('.details-season-disclosure[open]').length === 2`)
    assert.equal(
      await evaluate(`document.querySelectorAll('.release-row [role="progressbar"]').length`),
      2,
      'A shared record supplies progress to every covered current season',
    )
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.release-row')].find(row => row.textContent.includes('Replacement acquisition')).querySelector('.release-download-button')?.disabled === false`,
      ),
      'An obsolete acquisition does not block its replacement',
    )
    await key('Escape')
    await wait(`!document.querySelector('dialog')`)
    await evaluate(`document.querySelector('button[aria-label="Details for Example anime"]').click()`)
    await wait(`document.querySelector('dialog[open] h2')?.textContent === 'Example anime'`)
    assert.ok(
      await evaluate(
        `(() => { const dialog = document.querySelector('dialog[open]'); return Boolean(dialog.querySelector('[aria-label="Release quality summary"] h3')?.textContent && dialog.querySelector('[aria-label="Anime links"]')?.textContent.includes('Correct match')) })()`,
      ),
      'Release details show the quality summary and the title links',
    )
    await click('Correct match')
    await wait(
      `document.querySelectorAll('dialog[open]').length === 2 && [...document.querySelectorAll('dialog[open]')].at(-1).querySelector('input')?.value === 'Example anime'`,
    )
    await evaluate(
      `[...document.querySelectorAll('dialog[open]')].at(-1).querySelector('button[aria-label="Close"]').click()`,
    )
    await wait(
      `document.querySelectorAll('dialog').length === 1 && document.querySelector('dialog[open] h2')?.textContent === 'Example anime'`,
    )
    await evaluate(`document.querySelector('dialog[open] button[aria-label="Close details"]').click()`)
    await wait(`!document.querySelector('dialog')`)
    await evaluate(
      `[...document.querySelectorAll('[aria-label="Active downloads"] button')].find(button => button.getAttribute('aria-label')?.includes('Remove download') && button.getAttribute('aria-label')?.includes('Original obsolete acquisition')).click()`,
    )
    await wait(`document.querySelector('dialog[open]')?.textContent.includes('Remove download from qBittorrent')`)
    await click('Cancel')
    await wait(`!document.querySelector('dialog')`)
    console.log('PASS a card opens and closes Release details, manual match and a confirm dialog')
    await evaluate(
      `[...document.querySelectorAll('[aria-label="Active downloads"] button')].find(button => button.getAttribute('aria-label')?.includes('Remove download') && button.getAttribute('aria-label')?.includes('Original obsolete acquisition')).click()`,
    )
    await wait(`document.querySelector('dialog[open]')?.textContent.includes('Remove download from qBittorrent')`)
    await click('Remove from qBittorrent')
    await wait(`!document.querySelector('dialog[open]')`)
    assert.equal(
      last(controlRequests).record_id,
      obsoleteRecord.record_id,
      'Obsolete downloads retain control of the original record',
    )
    assert.equal(last(controlRequests).delete_files, false, 'Original-record cleanup keeps its files by default')
    progressOverrides = null
    ;({ fixtureResults, progressMode } = beforeSharedProgress)
    await reload()
    await wait(`document.querySelector('button[aria-label="Details for Example anime"]')`)
    const sendFirstRelease = () =>
      evaluate(
        `(() => { const button = document.querySelector('dialog[open] button[title^="Send this release"]'); button.focus(); button.click(); return true })()`,
      )
    const dismissToasts = () =>
      evaluate(`document.querySelectorAll('[aria-label="Dismiss notification"]').forEach(button => button.click())`)
    singleSendMode = 'ok'
    preflightMode = 'enough'
    await evaluate(`document.querySelector('button[aria-label="Details for Example anime"]').click()`)
    await wait(
      `(() => { const details = document.querySelector('dialog[open] .details-season-disclosure'); if (details && !details.open) details.querySelector('summary').click(); return Boolean(details?.open && details.querySelectorAll('button[title^="Send this release"]').length === 2) })()`,
    )
    singleSendMode = 'expired'
    await sendFirstRelease()
    await wait(
      `document.body.textContent.includes('This review has expired or was already used. Re-run the review before submitting.')`,
    )
    const afterExpiredSend = singleRequests.length
    await pause(300)
    assert.equal(singleRequests.length, afterExpiredSend, 'A failed send is never replayed automatically')
    await dismissToasts()
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('dialog[open] .release-alert[role="alert"]')].some(alert => alert.textContent.includes('This review has expired'))`,
      ),
      'A failed send is explained in its release row',
    )
    singleSendMode = 'transient'
    preflightMode = 'low'
    const beforeLowSpace = singleRequests.length
    await sendFirstRelease()
    await wait(`document.querySelector('dialog[open] .release-alert')?.textContent.includes('Not enough free space')`)
    await pause(200)
    assert.equal(singleRequests.length, beforeLowSpace, 'A client reporting too little space stops a single send')
    assert.equal(
      await evaluate(
        `document.activeElement?.closest('.release-alert') ? document.activeElement.textContent.trim() : 'outside'`,
      ),
      'Cancel',
      'The low-space alert takes focus on its safe action',
    )
    await evaluate(
      `[...document.querySelectorAll('dialog[open] .release-alert button')].find(button => button.textContent.trim() === 'Send anyway').click()`,
    )
    await wait(`document.body.textContent.includes('Fixture client temporarily unavailable')`)
    assert.deepEqual(
      last(singleRequests).acknowledge,
      { whole_source: true, disk_space: true },
      'Send anyway carries the low-space acknowledgement',
    )
    await dismissToasts()
    singleSendMode = 'ok'
    preflightMode = 'unavailable'
    const beforeUnknownSpace = singleRequests.length
    await sendFirstRelease()
    await wait(
      `document.querySelector('dialog[open] .release-alert')?.textContent.includes('Free space could not be checked')`,
    )
    await pause(200)
    assert.equal(singleRequests.length, beforeUnknownSpace, 'A client that reports no free space pauses a single send')
    assert.ok(
      await evaluate(
        `document.querySelector('dialog[open] .release-alert').textContent.includes('did not report free space')`,
      ),
      'The pause names the client that did not report free space',
    )
    await evaluate(
      `[...document.querySelectorAll('dialog[open] .release-alert button')].find(button => button.textContent.trim() === 'Cancel').click()`,
    )
    await wait(`!document.querySelector('dialog[open] .release-alert')`)
    assert.equal(singleRequests.length, beforeUnknownSpace, 'Cancelling the pause sends nothing')
    singleSendMode = 'unknown'
    preflightMode = 'enough'
    await sendFirstRelease()
    await wait(`document.body.textContent.includes('Check qBittorrent before retrying')`)
    assert.ok(
      await evaluate(
        `document.body.textContent.includes('qBittorrent was asked to start this download but did not confirm it. Check qBittorrent before retrying.')`,
      ),
      'Structured uncertainty names the actual client',
    )
    const afterUnknown = singleRequests.length
    await pause(300)
    assert.equal(singleRequests.length, afterUnknown, 'An ambiguous send is not repeated while its state is unknown')
    await dismissToasts()
    singleSendMode = 'ok'
    preflightMode = 'enough'
    await sendFirstRelease()
    await wait(`document.body.textContent.includes('Sent S01 · Example to qBittorrent · 1000 B free')`)
    await dismissToasts()
    await key('Escape')
    await wait(`document.querySelectorAll('dialog[open]').length === 0`)
    console.log('PASS one-click single-release send, failure and uncertainty reporting')

    logFailure = true
    await click('Server log')
    await wait(`document.body.textContent.includes('Could not update logs')`)
    logFailure = false
    await click('Retry')
    await wait(`document.querySelector('pre')?.textContent.includes('First log entry')`)
    assert.ok(await evaluate(`!document.body.textContent.includes('Could not update logs')`))
    console.log('PASS visible log failure and recovery')

    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await evaluate(`location.hash = 'anime'`)
    await pause(300)
    assert.ok(
      await evaluate(
        `document.querySelector('nav[aria-label="Mobile navigation"]').getBoundingClientRect().width <= 390`,
      ),
    )
    assert.ok(await evaluate(`document.documentElement.scrollWidth <= 390`), 'Mobile page has no horizontal overflow')
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll(${JSON.stringify(`header [title="SeaDex Companion ${appVersion}"]`)})].some(element => element.getClientRects().length && element.textContent.trim() === ${JSON.stringify(appVersion)})`,
      ),
      `The mobile header displays version ${appVersion}`,
    )
    await capture('mobile-library')
    statusFailure = true
    await pollStatusNow()
    await wait(`document.body.textContent.includes('Connection lost')`)
    statusFailure = false
    await click('Retry connection')
    await wait(`!document.body.textContent.includes('Connection lost')`)
    assert.deepEqual(errors, [], 'No unhandled browser exceptions')
    console.log('PASS mobile layout and visible connection failure/recovery')

    configFailure = true
    const configuration = await countReads('/api/config')
    await reload()
    await wait(`document.querySelector('h1')?.textContent === 'Anime library'`)
    await click('Config')
    await wait(`document.body.textContent.includes('Could not load configuration')`)
    configFailure = false
    let releaseSecondRead = () => {}
    configReadsHeld = [null, new Promise<void>(resolve => (releaseSecondRead = resolve))]
    const readsBeforeRetry = await evaluate<number>(configuration.sent)
    await evaluate(
      `(() => { const retry = [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Retry'); retry.click(); retry.click() })()`,
    )
    await wait(`document.querySelector('input[name=sonarr_url]')`)
    const savedAddress = await evaluate<string>(`document.querySelector('input[name=sonarr_url]').value`)
    await fill('input[name=sonarr_url]', 'http://unsaved.local')
    releaseSecondRead()
    await wait(configuration.allAnswered)
    await evaluate(nextFrames)
    assert.equal(await evaluate<number>(configuration.sent), readsBeforeRetry + 2, 'Each retry read the configuration')
    await configuration.stop()
    assert.equal(
      await evaluate(`document.querySelector('input[name=sonarr_url]').value`),
      'http://unsaved.local',
      'A configuration read again unchanged leaves unsaved edits alone',
    )
    assert.ok(await evaluate(`document.body.textContent.includes('Unsaved changes')`))
    await fill('input[name=sonarr_url]', savedAddress)
    console.log('PASS configuration loading failure and retry')

    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
    const priorConfig = structuredClone(config)
    const movie = {
      ...example,
      key: 'Radarr:movie:Movie',
      arr: 'Radarr',
      title: 'Radarr movie',
      season: null,
      group_id: 2,
      anilist_id: 2,
      notes: 'Compare the audio and source before choosing.',
      releases: example.releases.map(rel => ({ ...rel, dual_audio: true, tags: ['BD', 'HEVC'] })),
    }
    const other = {
      ...example,
      key: 'Sonarr:other:1',
      title: 'Other upgrade',
      group_id: 3,
      anilist_id: 3,
      releases: [release('Other group', 'e')],
    }
    fixtureResults = [example, movie, other]
    preflightMode = 'enough'
    revision++
    await reload(`location.hash='anime'`)
    await wait(`document.querySelector('button[aria-label="Details for Other upgrade"]')`)
    await evaluate(`document.querySelector('button[aria-label="Details for Other upgrade"]').click()`)
    await wait(`document.querySelector('dialog[open] button[aria-label^="Add to plan"]')`)
    await evaluate(`document.querySelector('dialog[open] button[aria-label^="Add to plan"]').click()`)
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    const cardOf = (title: string) =>
      `document.querySelector('[aria-label="Library results"] article:has(button[aria-label="Details for ${title}"])')`
    assert.equal(await evaluate(`${cardOf('Other upgrade')}.querySelector('.title-plan').textContent`), 'In plan')
    assert.equal(await evaluate(`${cardOf('Radarr movie')}.querySelector('.title-plan')`), null)
    assert.ok(
      await evaluate(
        `![...document.querySelectorAll('[aria-label="Library results"] article button')].some(button => /plan/i.test(button.textContent + button.ariaLabel))`,
      ),
      'In Browse, only Details adds to the plan',
    )
    await click('Compare')
    await evaluate(
      `[...document.querySelectorAll('.comparison-titles button')].find(button=>button.textContent.includes('Other upgrade')).click()`,
    )
    await wait(`document.querySelector('.season-comparison button[aria-label^="Remove from plan"]')`)
    await click('Browse')
    await evaluate(
      `[...document.querySelectorAll('.library-view-toggle button')].find(button=>button.textContent.includes('Upgrade plan')).click()`,
    )
    await wait(`document.querySelector('[aria-label="Upgrade plan scope"]')?.value === 'saved'`)
    assert.equal(await evaluate(`document.querySelectorAll('[data-review-row]').length`), 1)
    await click('Scan history')
    await wait(`!document.querySelector('.upgrade-plan')`)
    await evaluate(`document.querySelector('[aria-label="Primary navigation"] [aria-label="Library"]').click()`)
    await wait(`document.querySelector('[aria-label="Upgrade plan scope"]')?.value === 'saved'`)
    await fill('.upgrade-plan input[type=search]', 'nothing like it')
    await wait(`document.querySelector('.upgrade-plan').textContent.includes('The search hides 1 selected upgrade')`)
    await fill('.upgrade-plan input[type=search]', 'other')
    await wait(`document.querySelectorAll('[data-review-row]').length === 1`)
    await fill('.upgrade-plan input[type=search]', '')
    await clearPlan()
    await wait(`!document.querySelector('.upgrade-plan')`)
    await chooseViewOption('select[aria-label="Source"]', 'Radarr')
    await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 1`)
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Upgrades 1')`)
    assert.equal(await evaluate(`document.querySelector('[aria-label="Upgrade plan scope"]').value`), 'filtered')
    assert.ok(
      await evaluate(
        `!document.querySelector('.upgrade-plan').textContent.includes('Other upgrade') && !document.querySelector('.upgrade-plan').textContent.includes('Example anime')`,
      ),
      'Current review follows the source filter',
    )
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim().startsWith('Download selected')).disabled`,
      ),
      'Unresolved release choices prevent submission',
    )
    await select('[aria-label="Upgrade plan scope"]', 'all')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Upgrades 3')`)
    assert.ok(
      await evaluate(
        `document.querySelector('.plan-row input[aria-label^="Include Other upgrade"]')?.checked === false`,
      ),
      'The entire library is shown with nothing picked for the person',
    )
    await select('[aria-label="Upgrade plan scope"]', 'filtered')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Upgrades 1')`)
    const movieSelected = `document.querySelector('.plan-row input[type=checkbox]').checked`
    await press('.plan-heading button')
    await wait(`document.querySelector('dialog[open] h2')?.textContent === 'Radarr movie'`)
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    assert.ok(
      await evaluate(`!${movieSelected} && document.activeElement === document.querySelector('.plan-heading button')`),
      'A title in the plan opens its details without selecting it, and gets the focus back',
    )
    await press('.plan-row-summary')
    await wait(movieSelected)
    await press('.plan-change strong')
    await wait(`!${movieSelected}`)
    await press('.plan-row-summary')
    await wait(movieSelected)
    await press('.plan-row input[type=checkbox]')
    await wait(`!${movieSelected}`)
    await press('.plan-row input[type=checkbox]')
    await wait(movieSelected)
    await press('.upgrade-plan button[aria-expanded]')
    await wait(`document.querySelector('.upgrade-plan input[type=radio]')`)
    assert.ok(await evaluate(movieSelected), 'Opening the release picker keeps the row selected')
    assert.ok(
      await evaluate(
        `document.querySelector('.upgrade-plan').textContent.includes('Dual Audio') && document.querySelector('.upgrade-plan').textContent.includes('HEVC') && document.querySelector('.upgrade-plan').textContent.includes('Compare the audio')`,
      ),
      'Choices expose release tags and notes',
    )
    await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1].click()`)
    await wait(
      `[...document.querySelectorAll('.plan-change .release-tag')].map(tag => tag.textContent).join() === 'Dual Audio,BD,HEVC'`,
    )
    await wait(
      `document.querySelectorAll('.upgrade-plan input[type=radio]')[1]?.checked && [...document.querySelectorAll('.upgrade-plan button')].some(button => button.textContent.trim() === 'Download selected' && !button.disabled)`,
    )
    await click('Compare')
    await wait(`document.querySelector('.season-comparison')`)
    await click('Browse')
    await click('Upgrade plan')
    await wait(
      `document.querySelectorAll('.upgrade-plan input[type=radio]')[1]?.checked && [...document.querySelectorAll('.upgrade-plan button')].some(button => button.textContent.trim() === 'Download selected' && !button.disabled)`,
    )
    assert.ok(
      await evaluate(
        `![...document.querySelectorAll('.upgrade-plan button')].some(button => button.textContent.trim() === 'Save plan')`,
      ),
    )
    await reload()
    await wait(`document.querySelector('[aria-label="Upgrade plan scope"]')?.value === 'saved'`)
    await press('.upgrade-plan button[aria-expanded]')
    await wait(
      `document.querySelectorAll('.upgrade-plan input[type=radio]')[1]?.checked && [...document.querySelectorAll('.upgrade-plan button')].some(button => button.textContent.trim() === 'Download selected' && !button.disabled)`,
    )
    assert.equal(bulkRequests.length, 0, 'Restoring the plan does not send downloads')
    await capture('priorities-scoped-review')
    holdBulk = true
    await click('Download selected')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Continue in background')`)
    assert.match(
      await evaluate(`document.querySelector('.upgrade-plan').textContent`),
      /Sending… 0\/1/,
      'An in-flight batch reports the units still waiting on the client',
    )
    assert.equal(bulkRequests.length, 1)
    assert.deepEqual(
      bulkRequests[0].selections.map(item => [item.key, item.release]),
      [[movie.key, 1]],
      'Submitted selection follows the filtered scope and chosen release',
    )
    assert.ok(bulkRequests[0].selections[0].identity, 'Submission retains release identity validation')
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan input[type=checkbox], .upgrade-plan input[type=radio]')].every(input => input.disabled) && document.querySelector('[aria-label="Upgrade plan scope"]').disabled`,
      ),
      'Submitted selections and scope are immutable',
    )
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Remove all').disabled`,
      ),
    )
    await capture('priorities-submitted-batch')
    await press('.plan-change strong')
    assert.ok(await evaluate(movieSelected), 'The submitted row stays selected')
    await click('Continue in background')
    assert.equal(await evaluate(`document.querySelectorAll('.upgrade-plan').length`), 0)
    {
      await chooseViewOption('select[aria-label="Source"]', '')
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 3`)
      await fill('input[type=search]', 'Other')
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 1`)
      await fill('input[type=search]', '')
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 3`)
      await pause(500)
      const banner = `document.querySelector('.sidebar-status').textContent`
      assert.match(await evaluate(banner), /0 sent · 1 pending/, 'The sidebar status shows the running batch')
      const held = bulkState
      const tickRenders = await recordRenders(async () => {
        bulkState = { ...held, pending: [], added: held.pending }
        await wait(`${banner}.includes('1 sent')`)
        await pause(250)
      })
      const indicators = ['div.sidebar-status']
      assert.deepEqual(
        indicators.filter(where => !tickRenders.includes(where)),
        [],
        'The progress tick re-renders the sidebar status',
      )
      assert.deepEqual(
        tickRenders.filter(where => !indicators.includes(where) && where !== 'div.progress-fill'),
        [],
        'A progress tick re-renders neither the app shell, the library page nor its cards',
      )
      bulkState = held
      await wait(`${banner}.includes('0 sent · 1 pending')`)
      await chooseViewOption('select[aria-label="Source"]', 'Radarr')
      await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 1`)
    }
    await click('Configuration')
    await click('Review batch')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Radarr movie')`)
    assert.ok(
      await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1].checked`),
      'Reopened background review retains the submitted choice',
    )
    await click('Browse')
    assert.equal(
      await evaluate(`document.querySelectorAll('.upgrade-plan').length`),
      0,
      'Leaving the page backgrounds an in-flight batch',
    )
    await click('Review batch')
    finishHeldBulk()
    holdBulk = false
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Sent to qBittorrent')`)
    assert.ok(
      await evaluate(
        `document.querySelectorAll('.upgrade-plan input[type=radio]')[1].checked && document.querySelectorAll('.upgrade-plan input[type=radio]')[1].disabled`,
      ),
      'Completed batch keeps an immutable record',
    )
    await capture('priorities-completed-batch')
    await click('Back to library')
    bulkOutcome = 'existing'
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan button[aria-expanded]')`)
    await evaluate(`document.querySelector('.upgrade-plan button[aria-expanded]').click()`)
    await wait(`document.querySelector('.upgrade-plan input[type=radio]')`)
    await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1].click()`)
    await wait(
      `[...document.querySelectorAll('.upgrade-plan button')].some(button => button.textContent.trim() === 'Download selected' && !button.disabled)`,
    )
    await click('Download selected')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Already in qBittorrent')`)
    await click('Back to library')
    bulkOutcome = 'added'
    failBulk = true
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan button[aria-expanded]')`)
    await evaluate(`document.querySelector('.upgrade-plan button[aria-expanded]').click()`)
    await wait(`document.querySelector('.upgrade-plan input[type=radio]')`)
    await evaluate(`document.querySelectorAll('.upgrade-plan input[type=radio]')[1].click()`)
    await wait(
      `[...document.querySelectorAll('.upgrade-plan button')].some(button => button.textContent.trim() === 'Download selected' && !button.disabled)`,
    )
    await click('Download selected')
    await wait(
      `document.querySelector('.upgrade-plan')?.textContent.includes('Could not be added — review the operation error details')`,
    )
    assert.ok(
      await evaluate(
        `document.querySelector('[aria-label="Application operations"]').textContent.includes('1/1') && !document.querySelector('[aria-label="Application operations"]').textContent.includes('2/1')`,
      ),
      'A failed unit is counted once in the completed batch',
    )
    await capture('priorities-failed-batch')
    await click('Back to library')
    await click('Error details')
    assert.ok(
      await evaluate(
        `document.querySelector('[aria-label="Download error details"]').textContent.includes('Radarr movie') && document.querySelector('[aria-label="Download error details"]').textContent.includes('Fixture metadata timeout')`,
      ),
      'Per-item failure details remain available after closing review',
    )
    failBulk = false
    await refreshDownloadProgress()
    await pause(300)
    assert.ok(!(await evaluate(cancelButtonShown)), 'Cancel downloads stays hidden while no download can be cancelled')
    cancelableDownloads = [example, movie].map(cancelableFor)
    await refreshDownloadProgress()
    await wait(cancelButtonShown)
    holdNextCancelable = true
    await evaluate(
      `window.cancelSpinnerShown = false; window.cancelSpinnerWatch = new MutationObserver(records => { if (records.some(record => [...record.addedNodes].some(node => node.textContent?.includes('Loading active downloads')))) window.cancelSpinnerShown = true }); window.cancelSpinnerWatch.observe(document.body, { childList: true, subtree: true })`,
    )
    const cancelDialog = `document.getElementById('bulk-cancel-title')?.closest('dialog')`
    await click('Cancel downloads')
    await wait(`${cancelDialog}?.textContent.includes('Radarr movie')`)
    assert.ok(releaseCancelable, 'The dialog lists the downloads while the server is still reading them')
    assert.ok(
      !(await evaluate(`(window.cancelSpinnerWatch.disconnect(), window.cancelSpinnerShown)`)),
      'A dialog opened on known downloads never shows the loading spinner',
    )
    const movieCheckbox = `[...${cancelDialog}.querySelectorAll('label')].find(label => label.textContent.includes('Radarr movie')).querySelector('input')`
    await evaluate(`${movieCheckbox}.click()`)
    assert.ok(!(await evaluate(`${movieCheckbox}.checked`)), 'A download can be unchecked before the list refreshes')
    const answered = cancelableAnswers
    releaseCancelable()
    releaseCancelable = null
    for (let attempt = 0; attempt < 100 && cancelableAnswers === answered; attempt++) await pause(20)
    await pause(100)
    assert.ok(
      await evaluate(`${cancelDialog}?.textContent.includes('Radarr movie') && !${movieCheckbox}.checked`),
      'The refreshed list keeps its downloads and the selection made before it landed',
    )
    await evaluate(`${movieCheckbox}.click()`)
    assert.ok(
      await evaluate(`document.querySelector('dialog[open]')?.textContent.includes('Cancel downloads')`),
      'The cancellation dialog is titled by its action',
    )
    assert.ok(
      await evaluate(
        `(() => { const dialog = document.querySelector('dialog[open]'); return dialog.textContent.includes('Example anime') && dialog.textContent.includes('qBittorrent') && dialog.textContent.includes('Queued') })()`,
      ),
      'Cancellation lists what the clients report, each with its client and state',
    )
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('dialog[open] button')].some(button => button.textContent.trim() === 'Remove 2 downloads')`,
      ),
      'The action counts the selected downloads',
    )
    assert.ok(
      await evaluate(
        `![...document.querySelectorAll('dialog[open] label')].find(label => label.textContent.includes('Also delete')).querySelector('input').checked`,
      ),
      'Bulk cancellation keeps files by default',
    )
    const reviewedCancelIds = cancelableDownloads.map(item => item.record_id)
    const arrivedAfterReview = { ...cancelableFor(other, 2), record_id: 'record-arrived-after-review' }
    cancelableDownloads.push(arrivedAfterReview)
    await click('Remove 2 downloads')
    await wait(`document.body.textContent.includes('Cancelled 2 downloads; files were kept')`)
    await wait(`document.querySelectorAll('dialog[open]').length === 0 && !document.querySelector('dialog')`)
    assert.deepEqual(
      last(cancelRequests).record_ids,
      reviewedCancelIds,
      'All checked submits the exact reviewed list, never an undefined-as-all command',
    )
    assert.deepEqual(
      cancelableDownloads.map(item => item.record_id),
      [arrivedAfterReview.record_id],
      'A record arriving after review is not removed',
    )
    await dismissToasts()

    const cancelRows = `[...(${cancelDialog}?.querySelectorAll('label:has(input)') ?? [])].filter(label => !label.textContent.includes('Also delete')).map(label => [label.querySelector('span').textContent, label.querySelector('input').checked])`
    const removeButton = `[...${cancelDialog}.querySelectorAll('button')].find(button => button.textContent.trim().startsWith('Remove'))`
    const cancelableNamed = (...names: string[]) =>
      names.map((name, index) => cancelableFor({ title: name, release_group: name }, index))
    cancelableDownloads = cancelableNamed('Gone A', 'Gone B', 'Gone C', 'Stuck')
    unremovable = ['record-cancel-3']
    await refreshDownloadProgress()
    await click('Cancel downloads')
    await wait(`${cancelRows}.length === 4`)
    await click('Remove 4 downloads')
    await wait(`document.body.textContent.includes('Cancelled 3 downloads; files were kept; 1 could not be removed')`)
    await wait(`${cancelRows}.length === 1`)
    assert.deepEqual(
      await evaluate(cancelRows),
      [['Stuck', true]],
      'After a cancellation that partly failed, only the download that is left is listed',
    )
    await wait(`!${removeButton}.disabled`)
    assert.equal(await evaluate(`${removeButton}.textContent.trim()`), 'Remove 1 download')
    await click('Keep')
    await wait(`!document.querySelector('dialog')`)
    await dismissToasts()

    cancelableDownloads = cancelableNamed('Gone', 'Stuck', 'Unchecked')
    unremovable = ['record-cancel-1']
    await refreshDownloadProgress()
    await click('Cancel downloads')
    await wait(`${cancelRows}.length === 3`)
    await evaluate(
      `[...${cancelDialog}.querySelectorAll('label')].find(label => label.textContent.includes('Unchecked')).querySelector('input').click()`,
    )
    const arrivedMeanwhile = { ...cancelableNamed('Arrived')[0], record_id: 'record-arrived-meanwhile' }
    cancelableDownloads.push(arrivedMeanwhile)
    holdNextCancelable = true
    await click('Remove 2 downloads')
    await wait(`document.body.textContent.includes('Cancelled 1 download; files were kept; 1 could not be removed')`)
    const listHeld = () => releaseCancelable
    for (let attempt = 0; attempt < 100 && !listHeld(); attempt++) await pause(20)
    const releaseList = listHeld()
    assert.ok(releaseList, 'The list is read again after a cancellation that partly failed')
    assert.ok(await evaluate(`${removeButton}.disabled`), 'Nothing can be removed again before the list is read')
    releaseList()
    releaseCancelable = null
    await wait(`!${removeButton}.disabled`)
    assert.deepEqual(
      await evaluate(cancelRows),
      [
        ['Stuck', true],
        ['Unchecked', false],
      ],
      'The rows that are left keep their checks, and a download that arrived meanwhile is not added',
    )
    assert.equal(await evaluate(`${removeButton}.textContent.trim()`), 'Remove 1 download')

    cancelableDownloads = [arrivedMeanwhile]
    await click('Remove 1 download')
    await wait(`!document.querySelector('dialog')`)
    assert.deepEqual(
      last(cancelRequests).record_ids,
      ['record-cancel-1'],
      'The dialog closes once none of its downloads is left, even when the last one could not be removed',
    )
    await dismissToasts()

    cancelableDownloads = cancelableNamed('Gone', 'Stuck')
    await refreshDownloadProgress()
    const readsBeforeOpening = cancelableAnswers
    await click('Cancel downloads')
    await wait(`${cancelRows}.length === 2`)
    for (let attempt = 0; attempt < 100 && cancelableAnswers === readsBeforeOpening; attempt++) await pause(20)
    cancelableFailure = true
    await click('Remove 2 downloads')
    await wait(`${cancelDialog}.querySelector('[role=alert]')?.textContent.includes('Fixture client unavailable')`)
    assert.ok(
      await evaluate(
        `${removeButton}.disabled && [...${cancelDialog}.querySelectorAll('input')].every(input => input.disabled)`,
      ),
      'While the list cannot be read after a cancellation, nothing can be chosen or removed',
    )
    await click('Reload list')
    await wait(`${cancelDialog}.querySelector('[role=alert]')?.textContent.includes('Fixture client unavailable')`)
    assert.ok(await evaluate(`${removeButton}.disabled`), 'Another failed read unlocks nothing')
    cancelableFailure = false
    await click('Reload list')
    await wait(`!${removeButton}.disabled`)
    assert.deepEqual(await evaluate(cancelRows), [['Stuck', true]], 'The list read again shows only what is left')
    await click('Keep')
    await wait(`!document.querySelector('dialog')`)
    unremovable = []
    await dismissToasts()
    console.log(
      'PASS filtered/all-library bulk scope, every ready row checked, recommendation evidence, immutable background batches, browsing while a batch runs, and client-scoped cancellation',
    )

    const beforeLargeScope = { config, fixtureResults, preflightMode, progressMode }
    config = {
      ...config,
      download_mode: 'usenet_only',
      sabnzbd_url: 'http://sab.local',
      sabnzbd_key_configured: true,
    }
    fixtureResults = Array.from({ length: 201 }, (_, index) => {
      const hash = (index + 1).toString(16).padStart(40, '0')
      const rel = {
        ...release(`Whole-library release ${index}`, 'a'),
        info_hashes: [hash],
        torrent_files: [
          {
            hash,
            files: [
              { name: '01.mkv', length: 120 },
              { name: '02.mkv', length: 80 },
            ],
          },
        ],
      }
      return {
        ...example,
        key: `Sonarr:large:${index}`,
        group_id: index + 100,
        library_key: `Sonarr:large:${index}`,
        title: `Whole-library anime ${index}`,
        releases: [rel],
      }
    })
    fixtureResults.push({
      ...fixtureResults[0],
      key: 'Sonarr:large:shared',
      group_id: 999,
      title: 'Whole-library shared source',
    })
    progressMode = 'absent'
    preflightMode = 'enough'
    availabilityMode = 'available'
    await reload(`location.hash='anime'`)
    await wait(`document.querySelector('button[aria-label="Details for Whole-library anime 0"]')`)
    await click('Upgrade plan')
    await select('[aria-label="Upgrade plan scope"]', 'all')
    await wait(`document.querySelectorAll('.upgrade-plan [data-review-row]').length === 202`)
    await click('Add all upgrades')
    await wait(
      `[...document.querySelectorAll('.upgrade-plan dt')].find(label => label.textContent === 'Selected releases')?.nextElementSibling?.textContent === '202' && [...document.querySelectorAll('.upgrade-plan dt')].find(label => label.textContent === 'New NZBs')?.nextElementSibling?.textContent === '201'`,
    )
    assert.equal(
      last(preflightRequests).selections.length,
      202,
      'Whole-library review keeps 201+ rows in one preflight',
    )
    assert.ok(
      await evaluate(`document.querySelector('[data-testid="bulk-download-size"]').textContent.startsWith('≈')`),
      'Deduplicated whole-library estimates remain visibly approximate',
    )
    const acknowledgeLarge = (copy: string) =>
      evaluate(
        `[...document.querySelectorAll('.upgrade-plan label')].find(label => label.textContent.includes(${JSON.stringify(copy)})).querySelector('input').click()`,
      )
    await acknowledgeLarge('Download whole Usenet sources')
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Download selected').disabled`,
      ),
      'Approximate space has an explicit acknowledgement separate from source scope',
    )
    await acknowledgeLarge('Continue without confirmed free space')
    assert.ok(
      await evaluate(
        `![...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Download selected').disabled`,
      ),
    )
    await clearPlan()
    ;({ config, fixtureResults, preflightMode, progressMode } = beforeLargeScope)

    const beforePlanFixes = { fixtureResults, preflightMode }
    {
      const seasons = Array.from({ length: 3 }, (_, index) => ({
        ...example,
        key: `Sonarr:plan:${index}`,
        title: 'Planned anime',
        season: index + 1,
        group_id: 7001,
        anilist_id: 7001,
        releases: Array.from({ length: 12 }, (_, at) => ({
          ...release(`Group ${index}-${at}`, String((index * 3 + at) % 10)),
          ...(at ? { kind: 'alt' as const } : {}),
        })),
      }))
      const second = {
        ...example,
        key: 'Sonarr:plan:second',
        title: 'Second planned anime',
        group_id: 7002,
        anilist_id: 7002,
        image: '/fixture-art/poster-1.svg',
        releases: [release('Second group', 'f')],
      }
      fixtureResults = [...seasons, second]
      preflightMode = 'enough'
      await send('Emulation.setDeviceMetricsOverride', {
        width: 1920,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await reload(`location.hash='anime'`)
      await wait(`document.querySelector('button[aria-label="Details for Second planned anime"]')`)
      await evaluate(`document.querySelector('[aria-label="Dismiss download status"]')?.click()`)
      await wait(`document.querySelector('.library-toolbar.sticky')`)
      await click('Compare')
      const pickTitle = (title: string) =>
        evaluate(
          `[...document.querySelectorAll('.comparison-titles button')].find(button => button.querySelector('.text-ink')?.textContent === ${JSON.stringify(title)}).click()`,
        )
      await pickTitle('Planned anime')
      await wait(`document.querySelectorAll('.season-comparison [data-release-index]').length === 12`)
      await capture('library-compare-ratings')
      await evaluate(
        `document.querySelector('.season-comparison [data-release-index="9"]').scrollIntoView({ block: 'center', behavior: 'instant' })`,
      )
      await evaluate(nextFrames)
      assert.deepEqual(
        await evaluate(
          `(() => { const tools = document.querySelector('.library-toolbar').getBoundingClientRect(); return ['.comparison-titles', '.library-comparison .library-card-body'].map(selector => { const box = document.querySelector(selector).getBoundingClientRect(); return box.top >= tools.bottom && box.bottom <= innerHeight + 1 }) })()`,
        ),
        [true, true],
        'The title list and the season column stay in view below the toolbar while the releases scroll',
      )
      await capture('library-compare-scrolled')
      await evaluate(`document.querySelectorAll('.library-comparison .season-badge')[1].click()`)
      await wait(`document.querySelector('.season-comparison h4').textContent === 'Season 2'`)
      assert.ok(
        await evaluate(
          `document.querySelector('.season-comparison h4').getBoundingClientRect().top >= document.querySelector('.library-toolbar').getBoundingClientRect().bottom`,
        ),
        'Another season opens at its start',
      )

      const sentBefore = singleRequests.length
      preflightDelay = 600
      const downloadShown = `[...document.querySelectorAll('.season-comparison [data-release-index="0"] button')].find(button => button.textContent.trim().startsWith('Download')).click()`
      await evaluate(downloadShown)
      await pickTitle('Second planned anime')
      await wait(`document.querySelector('.library-comparison h3')?.textContent === 'Second planned anime'`)
      await wait(`document.body.textContent.includes('Sent Planned anime · S02 · Group 1-0 to qBittorrent')`)
      assert.equal(singleRequests.length, sentBefore + 1, 'Switching titles during the check keeps the download going')
      preflightDelay = 0
      console.log('PASS Compare keeps its columns in view and finishes a download left during its check')

      await click('Browse')
      assert.equal(await evaluate(`document.querySelectorAll('.title-plan').length`), 0)
      await click('Upgrade plan')
      await click('Add all upgrades')
      const planned = (count: number) =>
        wait(`document.querySelectorAll('.upgrade-plan input[type=checkbox]:checked').length === ${count}`)
      await planned(4)
      await press('.upgrade-plan button[aria-label^="Deselect all shown upgrades for Planned anime"]')
      await planned(1)
      await press('.upgrade-plan button[aria-label^="Select all shown upgrades for Planned anime"]')
      await planned(4)
      await press('.upgrade-plan .plan-art')
      await planned(3)
      assert.ok(
        await evaluate(
          `[...document.querySelectorAll('.plan-title:has(.plan-art)')].every(title => title.querySelector('.art-backdrop img'))`,
        ),
        'Planned titles keep their blurred art',
      )
      await capture('upgrade-plan-titles')
      await press('.upgrade-plan button[aria-label="Details for Second planned anime"]')
      await wait(`document.querySelector('dialog[open] button[aria-label^="Add to plan"]')`)
      await pause(300)
      await capture('upgrade-plan-details')
      await evaluate(`document.querySelector('dialog[open] button[aria-label^="Add to plan"]').click()`)
      await wait(`document.querySelector('dialog[open] button[aria-label^="Remove from plan"]')`)
      await key('Escape')
      await wait(`!document.querySelector('dialog[open]')`)
      await planned(4)
      await click('Browse')
      await wait(`document.querySelectorAll('.title-plan').length === 2`)
      assert.deepEqual(
        await evaluate(`[...document.querySelectorAll('.title-plan')].map(marker => marker.textContent).sort()`),
        ['3 in plan', 'In plan'],
      )
      await capture('library-cards-in-plan')

      statusOverrides = { running: true }
      await pollStatusNow()
      await click('Upgrade plan')
      await wait(`document.querySelectorAll('.upgrade-plan input[type=checkbox]:checked').length === 4`)
      await wait(`document.querySelector('.upgrade-plan').textContent.includes('A library scan is running')`)
      const downloadPlan = `[...document.querySelectorAll('.upgrade-plan button')].find(button => button.textContent.trim() === 'Download selected')`
      assert.ok(await evaluate(`${downloadPlan}.disabled`), 'The plan can be edited but not sent during a scan')
      statusOverrides = {}
      await pollStatusNow()
      await wait(`!document.querySelector('.upgrade-plan').textContent.includes('A library scan is running')`)

      fixtureResults = [...seasons, { ...second, releases: [release('Replacement group', 'e')] }]
      revision++
      await pollStatusNow()
      await wait(`document.querySelector('.upgrade-plan').textContent.includes('Needs attention 1')`)
      assert.equal(
        await evaluate(`document.querySelector('.library-view-toggle [aria-label="Upgrade plan"] span').textContent`),
        '3',
        'An outdated pick does not count as planned',
      )
      await evaluate(
        `[...document.querySelectorAll('.plan-tab')].find(button => button.textContent.startsWith('Needs attention')).click()`,
      )
      await wait(`document.querySelector('[aria-label="Outdated picks"]')`)
      await capture('upgrade-plan-outdated')
      await click('Remove')
      await wait(`!document.querySelector('[aria-label="Outdated picks"]')`)
      assert.equal(
        await evaluate(`JSON.parse(localStorage.getItem('seadex-upgrade-plan-v1:Tester')).length`),
        3,
        'Only the outdated pick is removed',
      )

      await wait(`!${downloadPlan}.disabled`)
      preflightPlans.clear()
      const batches = bulkRequests.length
      await click('Download selected')
      await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Submission complete')`)
      assert.equal(bulkRequests.length, batches + 1, 'An expired review is checked again and sent without asking')
      await click('Back to library')
      console.log(
        'PASS cards mark planned titles, plan titles open their details, and the plan survives scans, drops outdated picks and renews an expired review',
      )

      const twoCuts = {
        ...second,
        key: 'Sonarr:plan:cuts',
        title: 'Anime with two cuts',
        releases: [
          {
            ...release('Cut group', 'c'),
            size: 1.4 * 1024 ** 3,
            torrent_files: [
              {
                hash: 'c'.repeat(40),
                files: [
                  { name: '01.mkv', length: 0.8 * 1024 ** 3 },
                  { name: '02.mkv', length: 0.6 * 1024 ** 3 },
                  { name: '02 (Extended).mkv', length: 0.9 * 1024 ** 3 },
                ],
              },
            ],
            cuts: [
              {
                episodes: [2],
                cuts: [
                  { file: '02.mkv', label: 'Standard', size: 0.6 * 1024 ** 3 },
                  { file: '02 (Extended).mkv', label: 'Extended', size: 0.9 * 1024 ** 3 },
                ],
              },
            ],
          },
        ],
      }
      fixtureResults = [twoCuts]
      revision++
      await reload(`location.hash='anime'`)
      const cutsShown = (within: string) =>
        evaluate<[string, boolean][]>(
          `[...document.querySelectorAll('${within} .episode-cuts label')].map(label => [label.textContent, label.querySelector('input').checked])`,
        )
      const chosenCut = (within: string, label: string) =>
        wait(
          `document.querySelector('${within} .episode-cuts label:has(:checked)')?.textContent.startsWith('${label}')`,
        )
      await wait(`document.querySelector('button[aria-label="Details for Anime with two cuts"]')`)
      await evaluate(`document.querySelector('button[aria-label="Details for Anime with two cuts"]').click()`)
      await chosenCut('dialog[open]', 'Standard')
      assert.deepEqual(await cutsShown('dialog[open]'), [
        ['Standard614 MB', true],
        ['Extended922 MB', false],
      ])
      await press('dialog[open] .episode-cuts label:nth-of-type(2)')
      await chosenCut('dialog[open]', 'Extended')
      assert.match(
        await evaluate<string>(`document.querySelector('dialog[open] .release-decision').textContent`),
        /1\.7 GB/,
        'The download size follows the chosen cut',
      )
      await pause(300)
      await capture('episode-cuts-details')
      await evaluate(`document.querySelector('dialog[open] button[aria-label^="Add to plan"]').click()`)
      await wait(`document.querySelector('dialog[open] button[aria-label^="Remove from plan"]')`)
      await key('Escape')
      await wait(`!document.querySelector('dialog[open]')`)
      await click('Upgrade plan')
      await chosenCut('.upgrade-plan', 'Extended')
      await capture('episode-cuts-plan')
      await press('.upgrade-plan .episode-cuts label')
      await chosenCut('.upgrade-plan', 'Standard')
      assert.ok(
        await evaluate(`document.querySelector('.upgrade-plan .plan-row input[type=checkbox]').checked`),
        'Choosing a cut leaves its row in the plan',
      )
      await press('.upgrade-plan .episode-cuts label:nth-of-type(2)')
      await chosenCut('.upgrade-plan', 'Extended')
      await reload(`location.hash='anime'`)
      await chosenCut('.upgrade-plan', 'Extended')
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
      await evaluate(nextFrames)
      assert.ok(await evaluate(`document.documentElement.scrollWidth <= innerWidth`), 'The choice of cut fits a phone')
      await evaluate(`document.querySelector('.upgrade-plan .episode-cuts').scrollIntoView({ block: 'center' })`)
      await capture('episode-cuts-plan-phone')
      await clearPlan()
      console.log('PASS a cut chosen in Details is kept in the plan, across a reload and on a phone')
      ;({ fixtureResults, preflightMode } = beforePlanFixes)
      await send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      })
    }

    config = {
      ...priorConfig,
      sonarr_url: '',
      sonarr_key_configured: false,
      radarr_url: '',
      radarr_key_configured: false,
    }
    fixtureResults = []
    statusOverrides = { last_run: null }
    await reload(`location.hash='config'`)
    await wait(`document.querySelector('[aria-label="Connection checklist"]')`)
    assert.ok(
      await evaluate(
        `document.querySelector('input[name=sonarr_url]') && !document.querySelector('input[name=radarr_url]')`,
      ),
      'First setup starts with one library-source decision',
    )
    await click('Radarr · movies')
    await fill('input[name=radarr_url]', 'http://fixture-radarr.local')
    await fill('input[name=radarr_key]', 'fixture-key')
    await click('Test connection')
    await wait(
      `document.querySelector('[aria-label="Connection checklist"]')?.textContent.includes('Connection tested')`,
    )
    await click('Save configuration')
    await wait(
      `document.querySelector('[aria-label="Connection checklist"]')?.textContent.includes('Connection saved')`,
    )
    assert.ok(
      await evaluate(
        `![...document.querySelector('[aria-label="Connection checklist"]').querySelectorAll('button')].find(button => button.textContent.trim() === 'Scan library').disabled`,
      ),
      'Saved connection enables the first scan',
    )
    await capture('priorities-setup-ready')
    const scansBeforeSetup = scanRequests.length
    await click('Scan library')
    assert.equal(scanRequests.length, scansBeforeSetup + 1)
    await click('Connection checklist')
    await click('Show all settings')
    assert.ok(
      await evaluate(
        `Boolean(document.querySelector('input[name=sonarr_url]') && document.querySelector('input[name=radarr_url]'))`,
      ),
      'Expert configuration remains accessible',
    )
    const saveCount = saved.length
    await fill('input[name=qbittorrent_url]', 'not-a-url')
    await openSettingsTab('Library sources')
    await click('Save configuration')
    assert.ok(
      await evaluate(
        `document.querySelector('input[name=qbittorrent_url]').getClientRects().length > 0 && document.activeElement === document.querySelector('input[name=qbittorrent_url]') && document.querySelector('[role=tab][aria-selected=true]').textContent.trim() === 'Downloads'`,
      ),
      'An invalid field brings its settings tab forward and takes focus',
    )
    assert.equal(saved.length, saveCount, 'Invalid hidden inputs cannot submit configuration')
    await fill('input[name=qbittorrent_url]', priorConfig.qbittorrent_url)
    config = priorConfig
    fixtureResults = null
    statusOverrides = {}
    cancelableDownloads = []
    bulkState = { id: null, ok: true, finished: true, pending: [], added: [], existing: [], failures: [], targets: [] }
    await reload(`location.hash='anime'`)
    await wait(`document.querySelector('h1')?.textContent === 'Anime library'`)
    console.log('PASS optional first-run setup, source choice, test/save/scan sequence, and expert settings access')

    {
      const searchResults = anilistSearchResults
      fixtureResults = Array.from({ length: 60 }, (_, index) => ({
        ...example,
        key: `Sonarr:art${index}:1`,
        library_key: `Sonarr:art${index}`,
        group_id: index + 1,
        anilist_id: index + 1,
        title: `Artwork title ${String(index).padStart(2, '0')}`,
        image: `/fixture-art/poster-${index}.svg`,
        banner: `/fixture-art/banner-${index}.svg`,
        releases: [release('Example', 'd')],
      }))
      anilistSearchResults = [{ ...searchResults[0], cover: '/fixture-art/thumb-1.svg' }]
      progressMode = 'absent'
      revision++
      const posters = `[...document.querySelectorAll('[aria-label="Library results"] .library-card-poster img')]`
      const sized = (selector: string) =>
        `[...document.querySelectorAll(${JSON.stringify(selector)})].every(img => Number(img.getAttribute('width')) > 0 && Number(img.getAttribute('height')) > 0 && img.decoding === 'async')`
      for (const viewport of [
        { width: 1440, height: 1000, mobile: false },
        { width: 390, height: 844, mobile: true },
      ]) {
        await send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1 })
        titleArtRequests.length = 0
        await evaluate(`location.hash = 'anime'`)
        await reload()
        await wait(`${posters}.length === 60`)
        await evaluate(`document.querySelector('main > .app-scrollbar').scrollTop = 0`)
        const onScreen = `${posters}.filter(img => img.getBoundingClientRect().top < innerHeight)`
        await wait(`${onScreen}.length && ${onScreen}.every(img => img.complete)`)
        const loading = await evaluate<{ top: number; loading: string; priority: string }[]>(
          `${posters}.map(img => ({ top: img.getBoundingClientRect().top, loading: img.loading, priority: img.fetchPriority }))`,
        )
        for (const poster of loading.filter(poster => poster.top < viewport.height))
          assert.deepEqual(
            [poster.loading, poster.priority],
            ['eager', 'high'],
            `Posters on screen load first at ${viewport.width}px`,
          )
        const further = loading.filter(poster => poster.top > viewport.height * 2)
        assert.ok(further.length, 'The page has posters further down')
        for (const poster of further)
          assert.deepEqual(
            [poster.loading, poster.priority === 'high'],
            ['lazy', false],
            `Posters further down load lazily at ${viewport.width}px`,
          )
        assert.ok(
          await evaluate(sized('.library-card-poster img')),
          'Posters reserve their size and decode off the main thread',
        )
        assert.deepEqual(
          titleArtRequests.filter(path => path.includes('/banner-')),
          [],
          `Card backdrops fetch no banners at ${viewport.width}px`,
        )
        assert.equal(
          await evaluate(`document.querySelectorAll('.library-grid .art-backdrop img').length`),
          60,
          `Browse cards keep their blurred art at ${viewport.width}px`,
        )
        await capture(`library-artwork-${viewport.width}`)
        await click('Compare')
        await wait(`document.querySelector('.library-comparison .art-backdrop img')`)
        await click('Browse')
        await wait(`${posters}.length === 60`)
      }
      await send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await reload()
      await wait(`${posters}.length === 60`)
      await click('Details')
      await wait(`document.querySelector('dialog[open] .anime-details-banner')`)
      assert.match(
        await evaluate<string>(`document.querySelector('dialog[open] .anime-details-banner').style.backgroundImage`),
        /\/fixture-art\/banner-0\.svg/,
        'Release details still shows the banner',
      )
      assert.ok(await evaluate(sized('dialog[open] .anime-details-cover')), 'The details cover reserves its size')
      await click('Correct match')
      await wait(`document.querySelectorAll('dialog[open]').length === 2`)
      const thumbnail = `[...document.querySelectorAll('dialog[open]')].at(-1).querySelector('button[aria-pressed] img')`
      await wait(thumbnail)
      assert.equal(await evaluate(`${thumbnail}.getAttribute('src')`), '/fixture-art/thumb-1.svg')
      assert.ok(await evaluate(sized('dialog[open] button[aria-pressed] img')), 'Search thumbnails reserve their size')
      await key('Escape')
      await key('Escape')
      await wait(`!document.querySelector('dialog[open]')`)
      anilistSearchResults = searchResults
      console.log('PASS library posters load first, card backdrops skip banners, and artwork reserves its size')
    }
  }

  if (runsPart(4)) {
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
    fixtureResults = Array.from({ length: 1000 }, (_, index) => ({
      ...example,
      key: `Sonarr:${index}:1`,
      library_key: `Sonarr:item${index}`,
      group_id: index + 1,
      anilist_id: index + 1,
      title: `Collection title ${String(index).padStart(4, '0')}`,
      releases: [release('Example', 'd')],
    }))
    const historyTarget = fixtureResults[999]
    fixtureHistory = [
      {
        id: 'scan-pages',
        run_at: '2026-10-02 12:00:00',
        trigger: 'manual',
        counts: { upgrade: 1 },
        changes: [
          {
            key: 'older-key',
            title: historyTarget.title,
            arr: historyTarget.arr,
            season: historyTarget.season ?? 0,
            type: 'upgrade',
            from: 'best',
            to: 'upgrade',
            best_group: null,
          },
        ],
      },
    ]
    progressMode = 'absent'
    revision++
    await reload(`localStorage.setItem('seadex-library-view', 'table'); location.hash = 'anime'`)
    await wait(`document.querySelector('[aria-label="Library page"]')`)
    assert.equal(
      await evaluate(`document.querySelectorAll('[aria-label="Library results"] article').length`),
      60,
      'Large collections have bounded mounted cards',
    )
    assert.ok(
      await evaluate(
        `!document.querySelector('[aria-label="Library results"] table') && document.querySelector('[aria-label="Library view"] [aria-pressed=true]').textContent === 'Browse'`,
      ),
      'An old table preference still opens the card library',
    )
    await click('Next')
    await wait(`document.querySelector('[aria-label="Library page"]').value === '1'`)
    assert.ok(
      await evaluate(
        `document.querySelector('[aria-label="Library results"]').textContent.includes('Collection title 0060')`,
      ),
    )
    await click('Upgrade plan')
    await wait(`document.querySelector('.upgrade-plan')?.textContent.includes('Collection title 0999')`)
    assert.ok(
      await evaluate(`document.querySelectorAll('.upgrade-plan input[type=checkbox]').length >= 1000`),
      'Bulk review still includes the full collection',
    )
    await click('Browse')
    await click('Compare')
    await wait(`document.querySelector('.library-comparison h3')?.textContent === 'Collection title 0060'`)
    await click('Scan history')
    await wait(`document.body?.textContent.includes('Collection title 0999')`)
    await click('Collection title 0999')
    await wait(`document.querySelector('.library-comparison h3')?.textContent === 'Collection title 0999'`)
    await wait(
      `document.querySelector('.season-comparison .details-season') && !document.querySelector('dialog[open]')`,
    )
    assert.equal(
      await evaluate(`document.querySelector('[aria-label="Library page"]').value`),
      '16',
      'History fallback lookup opens an off-page title',
    )
    await click('Browse')
    for (const query of ['  oLD group  ', 'eXample', 's01']) {
      await fill('input[type=search]', query)
      await wait(`document.querySelector('[aria-label="Library page"]')?.value === '0'`)
      assert.equal(
        await evaluate(`document.querySelectorAll('[aria-label="Library results"] article').length`),
        60,
        'Search retains ownership, release-group, and season terms: ' + query,
      )
      assert.ok(
        await evaluate(
          `document.querySelector('[aria-label="Library pages"]').textContent.includes((1000).toLocaleString())`,
        ),
        'Metadata search spans the whole collection',
      )
    }
    await fill('input[type=search]', '0999')
    await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 1`)
    assert.ok(
      await evaluate(`!document.querySelector('[aria-label="Library pages"]')`),
      'Search spans all pages and resets pagination',
    )
    await click('Clear filters')
    await wait(`document.querySelectorAll('[aria-label="Library results"] article').length === 60`)
    await click('Next')
    await wait(`document.querySelector('[aria-label="Library page"]').value === '1'`)
    assert.equal(await evaluate(`document.querySelectorAll('[aria-label="Library results"] article').length`), 60)
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await evaluate(`document.querySelector('main > .app-scrollbar').scrollTop=0`)
    await pause(200)
    const mobileFirstCard = await evaluate<number>(
      `document.querySelector('[aria-label="Library results"] article').getBoundingClientRect().top`,
    )
    assert.ok(mobileFirstCard < 460, 'Mobile chrome leaves useful room for the first card: ' + mobileFirstCard)
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.library-actions > button, .library-view-toggle button, .library-toolbar button')].filter(button => button.getClientRects().length).every(button => button.getBoundingClientRect().height >= 44)`,
      ),
      'Primary mobile actions and filters have 44px targets',
    )
    await capture('priorities-mobile-library')
    await click('Compare')
    await wait(`document.querySelector('.comparison-select')?.getClientRects().length`)
    await select(
      '.comparison-select',
      await evaluate<string>(`document.querySelector('.comparison-select').options[1].value`),
    )
    await wait(`document.querySelector('.library-comparison h3')?.textContent === 'Collection title 0061'`)
    await click('Browse')
    console.log('PASS bounded library pages, full-library search/bulk scope, and off-page history fallback navigation')
    fixtureResults = null
    fixtureHistory = null
    fixtureLogs = Array.from({ length: 100 }, (_, index) => `2026-10-02 12:00:00 [INFO] Log entry ${index}`)
    revision++
    await reload(`location.hash = 'log'`)
    await wait(`document.querySelector('pre')?.textContent.includes('Log entry 99')`)
    await evaluate(`document.querySelector('.log-scrollbar').scrollTop = 0`)
    await wait(
      `document.querySelector('button[aria-pressed]') && [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Follow latest')?.getAttribute('aria-pressed') === 'false'`,
    )
    fixtureLogs.push('2026-10-02 12:00:01 [INFO] New log entry')
    await advanceClock(3100)
    await wait(`document.querySelector('pre')?.textContent.includes('New log entry')`)
    assert.equal(
      await evaluate(`document.querySelector('.log-scrollbar').scrollTop`),
      0,
      'New output preserves the reader position',
    )
    assert.equal(
      await evaluate(`document.querySelector('section.log-view [role="status"].tabular-nums')?.textContent`),
      '1 new',
      'A paused reader is told how much output arrived',
    )
    await click('Follow latest')
    await wait(`document.querySelector('.log-scrollbar').scrollTop > 0`)
    fixtureLogs.shift()
    fixtureLogs.push('2026-10-02 12:00:02 [INFO] Rolling log entry')
    await advanceClock(3100)
    await wait(`document.querySelector('pre')?.textContent.includes('Rolling log entry')`)
    assert.ok(
      await evaluate(
        `(() => { const box = document.querySelector('.log-scrollbar'); return box.scrollHeight - box.clientHeight - box.scrollTop < 2 })()`,
      ),
      'Following works when the capped line count stays unchanged',
    )
    fixtureLogs = Array.from({ length: 500 }, (_, index) => `2026-10-02 12:00:03 [INFO] Log entry ${index}`)
    await advanceClock(3100)
    await wait(`document.querySelectorAll('.log-entry').length === 500`)
    assert.deepEqual(
      await evaluate(
        `(async () => { const input = document.querySelector('input[name="log-search"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'e'); input.dispatchEvent(new Event('input', { bubbles: true })); await Promise.resolve(); await Promise.resolve(); return [Boolean(document.querySelector('section.log-view button[aria-label="Clear search"]')), document.querySelectorAll('.log-output mark').length] })()`,
      ),
      [true, 0],
      'Typing a short query echoes at once without rendering every highlight on the keystroke',
    )
    await wait(`document.querySelectorAll('.log-output mark').length === 500`)
    await evaluate(`document.querySelector('section.log-view button[aria-label="Clear search"]').click()`)
    await wait(`!document.querySelector('.log-output mark')`)
    fixtureLogs = fixtureLogs
      .slice(3)
      .concat(['A', 'B', 'C'].map(name => `2026-10-02 12:00:04 [INFO] Log entry ${name}`))
    await advanceClock(3100)
    await wait(`document.querySelector('pre')?.textContent.includes('Log entry C')`)
    await evaluate(nextFrames)
    assert.ok(
      await evaluate(
        `(() => { const box = document.querySelector('.log-scrollbar'); return box.scrollHeight - box.clientHeight - box.scrollTop < 2 && [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Follow latest').getAttribute('aria-pressed') === 'true' })()`,
      ),
      'Following a long log stays pinned to the newest line',
    )
    await send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 1, mobile: true })
    await pause(250)
    assert.ok(
      await evaluate(
        `(() => { const box=document.querySelector('.log-scrollbar').getBoundingClientRect(); const nav=document.querySelector('[aria-label="Mobile navigation"]').getBoundingClientRect(); return box.height > 60 && box.bottom < nav.top })()`,
      ),
      'Landscape log has a usable scroll region above navigation',
    )
    await capture('follow-up-landscape-log')
    fixtureLogs = [
      '2026-10-02 12:00:00 [INFO] Scan started',
      '2026-10-02 12:00:01 [ERROR] qBittorrent login failed',
      '  at async login (client.mjs:88:14)',
      '2026-10-03 09:15:00 [WARNING] Nyaa rate limit approaching',
    ]
    revision++
    await reload()
    await wait(`document.querySelectorAll('.log-entry').length === 3`)
    assert.equal(
      await evaluate(`document.querySelectorAll('.log-date').length`),
      2,
      'A date divider marks each new day in the window',
    )
    assert.equal(
      await evaluate(`document.querySelector('.log-time').textContent`),
      '12:00:00',
      'Rows show the time; the date stays in the divider',
    )
    const levelButton = (label: string) =>
      `[...document.querySelectorAll('section.log-view [role="group"] button')].find(button => button.textContent.startsWith(${JSON.stringify(label)}))`
    assert.ok(
      await evaluate(
        `(() => { const row = document.querySelector('.log-entry[data-level="error"]'); const info = document.querySelector('.log-entry[data-level="info"]'); return row.textContent.includes('async login') && getComputedStyle(row.querySelector('.log-level')).color !== getComputedStyle(info.querySelector('.log-level')).color && getComputedStyle(row).backgroundColor !== getComputedStyle(info).backgroundColor })()`,
      ),
      'Errors are visually distinct and keep their stack frames',
    )
    assert.equal(
      await evaluate(`${levelButton('Warnings & errors')}.textContent`),
      'Warnings & errors2',
      'Level filters show how many entries they hold',
    )
    await evaluate(`${levelButton('Errors')}.click()`)
    await wait(`document.querySelectorAll('.log-entry').length === 1`)
    await evaluate(`${levelButton('All')}.click()`)
    await evaluate(
      `(() => { const input = document.querySelector('input[name="log-search"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'ASYNC LOGIN'); input.dispatchEvent(new Event('input', { bubbles: true })) })()`,
    )
    await wait(
      `document.querySelectorAll('.log-entry').length === 1 && document.querySelector('.log-output mark')?.textContent === 'async login'`,
    )
    await evaluate(
      `(() => { const input = document.querySelector('input[name="log-search"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'nothing like this'); input.dispatchEvent(new Event('input', { bubbles: true })) })()`,
    )
    await wait(
      `document.body.textContent.includes('No entries match') && [...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Clear search')`,
    )
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('section.log-view header button')].every(button => button.disabled)`,
      ),
      'Copy and Download are disabled when nothing is shown',
    )
    await click('Clear search')
    await wait(`document.querySelectorAll('.log-entry').length === 3`)
    assert.ok(
      await evaluate(
        `(() => { const box = document.querySelector('.log-scrollbar'); return box.scrollWidth <= box.clientWidth + 1 })()`,
      ),
      'Log rows fit the narrow viewport',
    )
    console.log('PASS log severity styling, level counts, search, and recovery from empty results')

    const logRequests = () => apiRequests.filter(request => request.path === '/api/logs')
    await evaluate(`${levelButton('Warnings & errors')}.click()`)
    await evaluate(
      `(() => { const input = document.querySelector('input[name="log-search"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'qbittorrent'); input.dispatchEvent(new Event('input', { bubbles: true })) })()`,
    )
    await wait(`document.querySelectorAll('.log-entry').length === 1`)
    await evaluate(`location.hash = 'anime'`)
    await wait(`document.querySelector('[aria-label="Library results"]')?.getClientRects().length`)
    const logReadsWhileAway = logRequests().length
    await advanceClock(3500)
    assert.equal(logRequests().length, logReadsWhileAway, 'The log does not poll while another page is open')
    await evaluate(
      `(() => { window.__logSkeleton = false; window.__logSkeletonWatch = new MutationObserver(() => { if (document.querySelector('.log-view .skeleton')) window.__logSkeleton = true }); window.__logSkeletonWatch.observe(document.body, { subtree: true, childList: true }) })()`,
    )
    await evaluate(`location.hash = 'log'`)
    await wait(`document.querySelector('section.log-view')?.getClientRects().length`)
    for (let attempt = 0; attempt < 100 && logRequests().length === logReadsWhileAway; attempt++) await pause(20)
    assert.ok(logRequests().length > logReadsWhileAway, 'Returning to the log reads new lines at once')
    await pause(250)
    assert.equal(
      await evaluate(`(() => { window.__logSkeletonWatch.disconnect(); return window.__logSkeleton })()`),
      false,
      'Returning to the log shows the loaded lines, not a loading skeleton',
    )
    assert.equal(
      await evaluate(`${levelButton('Warnings & errors')}.getAttribute('aria-pressed')`),
      'true',
      'The level filter survives the page switch',
    )
    assert.equal(
      await evaluate(`document.querySelector('input[name="log-search"]').value`),
      'qbittorrent',
      'The search survives the page switch',
    )
    assert.equal(await evaluate(`document.querySelectorAll('.log-entry').length`), 1, 'The filtered lines stay shown')
    const answeredLogReads = () => logRequests().filter(request => request.answered).length
    const settled = answeredLogReads()
    await advanceClock(3100)
    for (let attempt = 0; attempt < 250 && answeredLogReads() === settled; attempt++) await pause(10)
    await evaluate(nextFrames)
    const afterTick = logRequests().length
    await evaluate(`document.dispatchEvent(new Event('visibilitychange'))`)
    for (let attempt = 0; attempt < 100 && logRequests().length === afterTick; attempt++) await pause(10)
    assert.ok(logRequests().length > afterTick, 'Showing the browser tab again reads new log lines at once')
    const progressBeforeHidden = progressMode
    const statusBeforeHidden = statusOverrides
    progressMode = 'downloading'
    statusOverrides = { running: true, message: 'Scanning library' }
    await refreshDownloadProgress()
    await pollStatusNow()
    await setPageHidden(true)
    await evaluate(nextFrames)
    const hiddenFrom = apiRequests.length
    await advanceClock(3500)
    assert.deepEqual(
      apiRequests.slice(hiddenFrom).map(request => request.path),
      [],
      'A hidden tab makes no request while a scan runs, a download moves and the log is open',
    )
    await setPageHidden(false)
    const caughtUp = () => new Set(apiRequests.slice(hiddenFrom).map(request => request.path))
    for (
      let attempt = 0;
      attempt < 25 && !['/api/status', '/api/logs', '/api/downloads'].every(path => caughtUp().has(path));
      attempt++
    )
      await pause(20)
    assert.deepEqual(
      ['/api/status', '/api/logs', '/api/downloads'].filter(path => !caughtUp().has(path)),
      [],
      'Showing the tab again reads the status, the log and the download progress at once',
    )
    progressMode = progressBeforeHidden
    statusOverrides = statusBeforeHidden
    await pollStatusNow()
    await refreshDownloadProgress()
    console.log('PASS a hidden tab makes no request and catches up at once when shown')
    await evaluate(`document.querySelector('section.log-view button[aria-label="Clear search"]').click()`)
    await evaluate(`${levelButton('All')}.click()`)
    await wait(`document.querySelectorAll('.log-entry').length === 3`)
    console.log('PASS the log keeps its lines and filters across page switches and catches up when shown again')

    {
      const logFooter = `document.querySelector('section.log-view .log-meta')?.textContent ?? ''`
      eventStreamServed = true
      await reload()
      await wait(`document.querySelectorAll('.log-entry').length === 3`)
      for (let attempt = 0; attempt < 200 && !logEventStreams.size; attempt++) await pause(10)
      assert.equal(logEventStreams.size, 1, 'The open Log page asks the event stream for log lines')
      await wait(`(${logFooter}).includes('updated live')`)
      await evaluate(nextFrames)
      const readsBefore = logRequests().length
      writeLogLine('2026-10-03 09:16:00 [INFO] Streamed log entry')
      await wait(`document.querySelector('pre')?.textContent.includes('Streamed log entry')`)
      assert.equal(await evaluate(`document.querySelectorAll('.log-entry').length`), 4, 'The line is added once')
      await advanceClock(3500)
      assert.equal(logRequests().length, readsBefore, 'While the event stream is connected the log polls nothing')
      assert.ok(!(await evaluate<string>(logFooter)).includes('refreshed every 3s'))

      await evaluate(`location.hash = 'anime'`)
      for (let attempt = 0; attempt < 100 && logEventStreams.size; attempt++) await pause(50)
      assert.equal(logEventStreams.size, 0, 'With no Log page open, the stream asks for no log lines')
      assert.equal(eventStreams.size, 1, 'and stays open for the status')
      await evaluate(`location.hash = 'log'`)
      for (let attempt = 0; attempt < 100 && !logEventStreams.size; attempt++) await pause(50)

      eventStreamServed = false
      endEventStreams()
      fixtureLogs.push('2026-10-03 09:17:00 [INFO] Polled log entry')
      await wait(`document.querySelector('pre')?.textContent.includes('Polled log entry')`)
      await wait(`(${logFooter}).includes('refreshed every 3s')`)
      assert.ok(logRequests().length > readsBefore, 'A dropped event stream resumes log polling')
      console.log(
        'PASS a new log line arrives over the event stream with no log polls, and polling resumes when it drops',
      )
    }
    await evaluate(`location.hash = 'config'`)
    await wait(`document.querySelector('input[name=sonarr_url]')`)
    await capture('follow-up-landscape-config')
    console.log('PASS paused/resumed log following, capped log rollover, and short-height log layout')

    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 700, deviceScaleFactor: 1, mobile: true })
    await evaluate(`location.hash = 'anime'`)
    await wait(`document.querySelector('h1')?.textContent === 'Anime library'`)
    cancelableDownloads = [
      cancelableFor(
        {
          title: '取消対象の長いアニメ名'.repeat(3),
          season: 1,
          release_group: 'VeryLongUnbrokenReleaseGroupName'.repeat(5),
        },
        0,
      ),
    ]
    await refreshDownloadProgress()
    await wait(cancelButtonShown)
    for (const width of [390, 320]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: true })
      await pause(200)
      await capture(`cancel-downloads-mobile-${width}`)
      const [scan, cancel] = await evaluate<{ top: number; width: number; height: number }[]>(
        `[...document.querySelectorAll('.library-actions > button')].map(button => { const { top, width, height } = button.getBoundingClientRect(); return { top, width, height } })`,
      )
      assert.equal(cancel?.top, scan?.top, `Cancel downloads stays beside Scan library at ${width}px`)
      assert.deepEqual([cancel?.width, cancel?.height], [44, 44], `Cancel downloads is a 44px square at ${width}px`)
    }
    await click('Cancel downloads')
    await wait(`document.querySelector('dialog[open]')?.textContent.includes('VeryLongUnbroken')`)
    assert.ok(
      await evaluate(
        `(() => { const body=document.querySelector('dialog[open] .app-scrollbar'); return body.scrollWidth <= body.clientWidth + 1 })()`,
      ),
      'Cancellation metadata wraps without inner horizontal scrolling',
    )
    assert.ok(
      await evaluate(
        `![...document.querySelectorAll('dialog[open] label')].find(label=>label.textContent.includes('Also delete')).querySelector('input').checked`,
      ),
      'Bulk cancellation continues to preserve files by default',
    )
    await capture('follow-up-mobile-bulk-cancel')
    await key('Escape')
    await click('Source & sort')
    await evaluate(
      `(() => { const source=document.querySelector('select[aria-label="Source"]'); source.value='Sonarr'; source.dispatchEvent(new Event('change',{bubbles:true})) })()`,
    )
    await evaluate(
      `[...document.querySelectorAll('button')].find(button=>button.textContent.includes('Source & sort')).click()`,
    )
    assert.ok(
      await evaluate(`document.querySelector('[aria-label="Active library filters"]').textContent.includes('Sonarr')`),
      'Collapsed filters retain visible source state',
    )
    await click('Clear filters')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await evaluate(`document.documentElement.style.fontSize='32px'`)
    await pause(250)
    assert.ok(
      await evaluate(`document.documentElement.scrollWidth <= innerWidth`),
      'Enlarged text does not overflow the document',
    )
    assert.equal(
      await evaluate(`getComputedStyle(document.querySelector('.library-toolbar')).position`),
      'relative',
      'Tall library controls scroll away when enlarged chrome limits the reading area',
    )
    assert.ok(
      await evaluate(
        `(() => { const actions=document.querySelector('.library-actions'); return actions.scrollWidth <= actions.clientWidth + 1 })()`,
      ),
      'Enlarged primary actions do not create implicit overflowing grid columns',
    )
    assert.ok(
      await evaluate(
        `(() => { const nav=document.querySelector('[aria-label="Mobile navigation"]'); const labels=[...nav.querySelectorAll('button')].map(button=>button.getBoundingClientRect()); return labels.every((label,index)=>!index || label.left >= labels[index-1].right-1) })()`,
      ),
      'Enlarged navigation labels do not collide',
    )
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('[aria-label="Mobile navigation"] button')].every(button=>button.scrollWidth<=button.clientWidth+1)`,
      ),
      'Navigation hit areas contain the enlarged labels',
    )
    await capture('follow-up-mobile-enlarged-text')
    await evaluate(`document.querySelector('article').scrollIntoView({block:'center'})`)
    await capture('follow-up-mobile-enlarged-card')
    assert.ok(
      await evaluate(`[...document.querySelectorAll('article')].every(card=>card.scrollWidth<=card.clientWidth+1)`),
      'Enlarged card metadata and controls stay within their card',
    )
    await evaluate(
      `(() => { const card=[...document.querySelectorAll('article')].find(card=>card.textContent.includes(${JSON.stringify(example.title)})); const button=[...card.querySelectorAll('button')].find(button=>button.textContent.trim()==='Details'); button.focus(); button.click() })()`,
    )
    await wait(`document.querySelector('.release-identity')`)
    assert.ok(
      await evaluate(
        `[...document.querySelectorAll('.release-identity')].every(row=>row.scrollWidth<=row.clientWidth+1)`,
      ),
      'Release identities remain readable with enlarged text',
    )
    await evaluate(`document.querySelector('.release-row').scrollIntoView({block:'center'})`)
    await capture('follow-up-mobile-enlarged-details')
    await key('Escape')
    await advanceClock(250)
    await wait(`!document.querySelector('.anime-details-panel')`)
    await evaluate(`location.hash='config'`)
    await wait(`document.querySelector('input[name=sonarr_url]')`)
    await capture('follow-up-mobile-enlarged-config')
    assert.ok(
      await evaluate(`document.documentElement.scrollWidth<=innerWidth`),
      'Configuration fits the enlarged-text viewport',
    )
    await evaluate(`document.documentElement.style.fontSize=''`)
    statusOverrides = {
      error:
        'Sonarr request failed: ' +
        'A library path could not be reached. Check the integration URL and API key. '.repeat(10),
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await reload(`location.hash='config'`)
    await wait(`document.querySelector('.sidebar-status details')`)
    assert.ok(
      await evaluate(`!document.querySelector('.sidebar-status details').open`),
      'Full diagnostics start collapsed',
    )
    await evaluate(`document.querySelector('.sidebar-status summary').click()`)
    await pause(100)
    assert.ok(
      await evaluate(
        `(() => { const details=document.querySelector('.sidebar-status .operation-diagnostics'); return details.clientHeight <= innerHeight*.3+1 && details.textContent.includes('Sonarr request failed') })()`,
      ),
      'Expanded diagnostics are bounded inside the sidebar',
    )
    await capture('follow-up-expanded-diagnostics')
    assert.ok(
      await evaluate(
        `(() => { const box=document.querySelector('.sidebar-status').getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight })()`,
      ),
      'The sidebar keeps scan status visible without scrolling',
    )
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    statusOverrides = {}
    fixtureLogs = ['2026-10-02 12:00:00 [INFO] First log entry']
    await reload(`location.hash='anime'`)
    await wait(`document.querySelector('h1')?.textContent === 'Anime library'`)
    console.log(
      'PASS long cancellation metadata, file-preserving defaults, visible filter state, enlarged navigation, and bounded recovery diagnostics',
    )

    const longGroup = 'A release group with a long name and 日本語 characters'
    example.title = 'Example anime with a longer collection title'
    example.releases = [
      { ...release(longGroup, 'd'), part: 'Cour 1', dual_audio: true, tags: ['HEVC', 'BD'], ownership: 'named' },
      { ...release(longGroup + ' second cour', 'e'), part: 'Cour 2', dual_audio: true, tags: ['HEVC', 'BD'] },
      { ...release('Another public option', 'f'), part: 'Cour 2' },
    ]
    Object.assign(
      example,
      seasonResult({
        ...example,
        have: [longGroup],
        precise_part_ownership: true,
        parts: [
          { key: 'Cour 1', settled: true, holders: [longGroup] },
          { key: 'Cour 2', holders: [] },
        ],
      }),
    )
    progressMode = 'absent'
    await reload(`location.hash = 'anime'`)
    await wait(`document.body.textContent.includes(${JSON.stringify(example.title)})`)
    const uiEvidence: Record<string, unknown>[] = [
      { width: 390, route: 'paginated-library', firstCardTop: mobileFirstCard },
    ]
    fixtureHistory = readableHistory()
    for (const [width, height] of [
      [1440, 1000],
      [900, 900],
      [390, 844],
      [320, 700],
    ]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 901 })
      const routeReady: Record<string, string> = {
        anime: `document.querySelector('[aria-label="Library results"]')?.getClientRects().length`,
        history: `document.body.textContent.includes('Torrent updated')`,
        config: `[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Save configuration')`,
        log: `document.querySelector('section.log-view')?.getClientRects().length`,
      }
      for (const route of ['anime', 'history', 'config', 'log']) {
        await evaluate(`location.hash = ${JSON.stringify(route)}`)
        await wait(routeReady[route])
        await evaluate(nextFrames)
        assert.ok(
          await evaluate(`document.documentElement.scrollWidth <= ${width}`),
          `${route} fits ${width}px viewport`,
        )
        await evaluate(`document.querySelector('main > .app-scrollbar').scrollTop = 0`)
        await capture(`review-${width}-${route}`)
        if (route === 'history') {
          await wait(`document.body.textContent.includes('Torrent updated')`)
          await evaluate(
            `[...document.querySelectorAll('article [data-history-row]')].find(row => row.textContent.includes('To LOVE-Ru')).scrollIntoView({ block: 'start' })`,
          )
          assert.ok(
            await evaluate(
              `(() => { const rows = [...document.querySelectorAll('article [data-history-row]')]; return rows.length === 6 && rows.every(row => row.scrollWidth <= row.clientWidth + 1) && !rows.some(row => row.textContent.includes('Upgrade available → Upgrade available')) })()`,
            ),
            'History details and long names remain readable without clipping',
          )
          await capture(`review-${width}-history-changes`)
        }
        if (route === 'config') {
          const geometry = await evaluate<{
            paneBottom: number
            saveTop: number
            saveBottom: number
            navTop: number | null
          }>(
            `(() => { const pane = document.querySelector('main > .app-scrollbar').getBoundingClientRect(); const save = [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Save configuration').getBoundingClientRect(); const nav = document.querySelector('nav[aria-label="Mobile navigation"]'); return { paneBottom: pane.bottom, saveTop: save.top, saveBottom: save.bottom, navTop: nav?.getClientRects().length ? nav.getBoundingClientRect().top : null } })()`,
          )
          assert.ok(geometry.saveTop >= geometry.paneBottom, 'Save controls never overlay the scrolling configuration')
          if (geometry.navTop !== null)
            assert.ok(geometry.saveBottom < geometry.navTop, 'Save controls clear mobile navigation')
          uiEvidence.push({ width, route, geometry })
          await evaluate(`document.querySelector('main > .app-scrollbar').scrollTop = 100000`)
          await capture(`review-${width}-config-end`)
        }
      }
      await evaluate(`location.hash = 'anime'`)
      await wait(`document.querySelector('[aria-label="Library results"]')?.getClientRects().length`)
      await evaluate(nextFrames)
      await evaluate(`document.querySelector('main > .app-scrollbar').scrollTop = 0`)
      const badgeSelector = '.library-card-seasons .season-badge[title*="Cour 1"]'
      assert.ok(
        await evaluate(
          `(() => { const badge = document.querySelector(${JSON.stringify(badgeSelector)}); return badge && badge.tagName === 'BUTTON' && badge.type === 'button' && !!badge.querySelector('.season-badge-glyphs[aria-hidden="true"] svg') && badge.textContent.includes('Cour 1') && badge.textContent.includes('Cour 2') })()`,
        ),
        'Season pills retain accessible cour statuses, carry decorative status glyphs, and are buttons',
      )
      await evaluate(`document.querySelector(${JSON.stringify(badgeSelector)}).click()`)
      await wait(`document.querySelector('.anime-details-panel') && document.activeElement?.id?.includes('-season-')`)
      assert.ok(
        await evaluate(`document.activeElement.closest('.anime-details-body') !== null`),
        'A season pill opens Details focused on that season',
      )
      await evaluate(`document.querySelector('button[aria-label="Close details"]').click()`)
      await wait(`!document.querySelector('.anime-details-panel')`)
      assert.ok(
        await evaluate(
          `!document.querySelector('.season-status-popover, .season-badge[popovertarget]') && !document.querySelector('[popover]:popover-open')`,
        ),
        'Season pills do not open a popover',
      )
      await capture(`review-${width}-season-pills`)
      await evaluate(
        `(() => { const card = [...document.querySelectorAll('article')].find(card => card.textContent.includes(${JSON.stringify(example.title)})); [...card.querySelectorAll('button')].find(button => button.textContent.trim() === 'Details').click() })()`,
      )
      await wait(`document.querySelector('.release-identity')`)
      await evaluate(
        `document.querySelectorAll('.details-season-disclosure').forEach(details => { details.open = true })`,
      )
      await wait(
        `[...document.querySelectorAll('.details-season-disclosure')].every(details => details.querySelector('.details-season-content'))`,
      )
      await evaluate(`document.querySelectorAll('.details-cour').forEach(details => { details.open = true })`)
      await wait(
        `[...document.querySelectorAll('.details-cour')].every(details => details.querySelector('.details-cour-content'))`,
      )
      const releaseGeometry = await evaluate<
        { width: number; scrollWidth: number; groupWidth: number; groupScrollWidth: number; tagWidths: number[] }[]
      >(
        `(() => { const identities = [...document.querySelectorAll('.release-identity')]; return identities.map(identity => ({ width: identity.clientWidth, scrollWidth: identity.scrollWidth, groupWidth: identity.querySelector('span').clientWidth, groupScrollWidth: identity.querySelector('span').scrollWidth, tagWidths: [...identity.querySelectorAll('.release-tag')].map(tag => tag.getBoundingClientRect().width) })) })()`,
      )
      for (const row of releaseGeometry) {
        assert.ok(row.width > 0 && row.scrollWidth <= row.width + 1, 'Release identity is not clipped')
        assert.ok(row.groupScrollWidth <= row.groupWidth + 1, 'Release group remains fully readable')
        assert.ok(
          row.tagWidths.every(width => width > 24),
          'Release tags retain readable width',
        )
      }
      uiEvidence.push({ width, route: 'release-details', releaseGeometry })
      await capture(`review-${width}-details`)
      await evaluate(`document.querySelector('.release-row').scrollIntoView({ block: 'center' })`)
      assert.ok(
        await evaluate(
          `(() => { const button=document.querySelector('dialog[open] button[aria-label="Close details"]'); const box=button.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight && box.height >= 44 })()`,
        ),
        'Details retain a visible, reachable close control after scrolling',
      )
      await capture(`review-${width}-details-releases`)
      await click('Correct match')
      await wait(`document.querySelectorAll('dialog[open]').length === 2`)
      assert.ok(
        await evaluate(
          `document.querySelector('dialog[open] label input[placeholder="Anime title"]').labels.length > 0`,
        ),
        'Mapping search has a persistent label',
      )
      await key('Tab')
      assert.ok(
        await evaluate(`[...document.querySelectorAll('dialog[open]')].at(-1).contains(document.activeElement)`),
      )
      await capture(`review-${width}-mapping`)
      await key('Escape')
      await key('Escape')
      await click('Upgrade plan')
      await wait(`document.querySelector('.upgrade-plan input[type=checkbox]')`)
      await click('Add all upgrades')
      await wait(`!document.querySelector('.upgrade-plan')?.textContent.includes('Checking…')`)
      await capture(`review-${width}-bulk`)
      await evaluate(`document.querySelector('.upgrade-plan button[aria-expanded]').click()`)
      await wait(`document.querySelector('.upgrade-plan input[type=radio]')`)
      await capture(`review-${width}-bulk-expanded`)
      await evaluate(`document.querySelector('.upgrade-plan button[aria-expanded=true]').click()`)
      await wait(`!document.querySelector('.upgrade-plan input[type=radio]')`)
      await click('Browse')
    }
    console.log(
      'PASS responsive configuration clearance, long release identities, season pill buttons, and nested mapping at 320/390/900/1440px',
    )
    anilistSearchResults = [200, 201].map(id => ({
      id,
      title: `Example anime Season 2${id === 201 ? ' Part 2' : ''}`,
      romaji: null,
      year: 2026,
      format: 'ONA',
      episodes: 6,
      cover: null,
    }))
    progressMode = 'absent'
    for (const width of [320, 1440]) {
      fixtureResults = [
        { ...example, status: 'best' },
        {
          ...example,
          key: 'Sonarr:1:2:missing',
          season: 2,
          anilist_id: null,
          status: 'missing',
          match_status: 'unmatched',
          best_group: null,
          releases: [],
        },
      ]
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: width < 900,
      })
      await reload(`location.hash = 'anime'`)
      await wait(`document.querySelector('article')?.textContent.includes('Example anime')`)
      await click('Details')
      await wait(`document.querySelector('button[aria-label="Correct Season 2 match"]')`)
      await evaluate(`document.querySelector('button[aria-label="Correct Season 2 match"]').click()`)
      await wait(
        `document.querySelector('#mapping-title')?.textContent === 'Correct Season 2 match' &&
          document.querySelector('#mapping-title').closest('dialog').querySelectorAll('button[aria-pressed="false"]').length === 2`,
      )
      assert.ok(
        await evaluate(`document.querySelector('input[placeholder="Anime title"]').value.endsWith(' Season 2')`),
        'Search starts with the affected season',
      )
      assert.ok(await evaluate(`document.querySelectorAll('dialog[open]').length === 2`))
      assert.ok(
        await evaluate(
          `[...document.querySelectorAll('dialog[open]')].at(-1).textContent.includes('Season 2 of Example anime')`,
        ),
      )
      for (const id of [200, 201])
        await evaluate(
          `(() => { const dialog = [...document.querySelectorAll('dialog[open]')].at(-1); [...dialog.querySelectorAll('button[aria-pressed]')].find(button => button.textContent.includes('AniList #${id}')).click() })()`,
        )
      await evaluate(`document.querySelector('button[aria-label="Move AniList 201 earlier"]').click()`)
      assert.ok(
        await evaluate(
          `[...document.querySelectorAll('[aria-label="Selected AniList entries"] li')][0].textContent.includes('Part 2')`,
        ),
      )
      await evaluate(`document.querySelector('button[aria-label="Move AniList 200 earlier"]').click()`)
      assert.ok(
        await evaluate(`document.documentElement.scrollWidth <= innerWidth`),
        'Season mapping fits the viewport',
      )
      assert.ok(
        await evaluate(
          `(() => { const dialog = [...document.querySelectorAll('dialog[open]')].at(-1); return dialog.scrollWidth <= dialog.clientWidth + 1 })()`,
        ),
        'Season mapping dialog has no horizontal overflow',
      )
      await capture(`season-mapping-${width}`)
      const beforeSave = scanRequests.length
      if (width === 320) {
        mappingFailure = true
        await click('Save and rescan')
        await wait(`document.querySelector('[role="alert"]')?.textContent.includes('Fixture match save failed')`)
        assert.equal(scanRequests.length, beforeSave, 'A failed save cannot start a scan')
        assert.equal(
          await evaluate(`document.querySelectorAll('[aria-label="Selected AniList entries"] li').length`),
          2,
          'A failed save preserves selections',
        )
        mappingFailure = false
      }
      await click('Save and rescan')
      await wait(`document.querySelectorAll('dialog[open]').length === 1`)
      assert.deepEqual(mappingRequests.at(-1), { library_key: 'Sonarr:item1', season: 2, anilist_ids: [200, 201] })
      assert.ok(scanRequests.length > beforeSave, 'Saving a season mapping starts a scan')
      assert.deepEqual(scanRequests.at(-1), { library_key: 'Sonarr:item1' }, 'Saving a match rescans only that title')
      await key('Escape')

      fixtureResults[1] = {
        ...fixtureResults[1],
        anilist_id: 200,
        match_status: 'matched',
        season_mapping_override: true,
        parts: [
          partRecord({ key: 'Cour 1', anilistId: 200, outcome: 'not_listed' }),
          partRecord({ key: 'Cour 2', anilistId: 201, outcome: 'not_listed' }),
        ],
      }
      await reload()
      await wait(`document.querySelector('article')?.textContent.includes('Example anime')`)
      await click('Details')
      await wait(`document.querySelector('section[aria-label="Season 2"] .details-season-disclosure > summary')`)
      await evaluate(
        `document.querySelector('section[aria-label="Season 2"] .details-season-disclosure > summary').click()`,
      )
      await wait(`document.querySelector('button[aria-label="Change Season 2 match"]')`)
      assert.ok(await evaluate(`document.querySelector('a[aria-label^="Season 2 on AniList"]').href.endsWith('/200')`))
      await evaluate(`document.querySelector('button[aria-label="Change Season 2 match"]').click()`)
      await wait(`document.querySelector('[aria-label="Selected AniList entries"] li')`)
      assert.equal(await evaluate(`document.querySelectorAll('[aria-label="Selected AniList entries"] li').length`), 2)
      const beforeRestore = scanRequests.length
      await click('Use automatic match')
      await wait(`document.querySelectorAll('dialog[open]').length === 1`)
      assert.deepEqual(mappingRequests.at(-1), { library_key: 'Sonarr:item1', season: 2, anilist_ids: null })
      assert.equal(scanRequests.length, beforeRestore + 1, 'Restoring automatic matching starts a scan')
      assert.deepEqual(
        scanRequests.at(-1),
        { library_key: 'Sonarr:item1' },
        'Restoring a match rescans only that title',
      )
      await key('Escape')
    }
    console.log(
      'PASS season-specific selection, cour ordering, save/rescan, reset, and responsive dialogs at 320/1440px',
    )
    {
      const resultsBefore = fixtureResults
      fixtureResults = [
        { ...example, title: 'Example anime', arr_url: 'http://sonarr.local/series/example' },
        {
          ...example,
          key: 'Radarr:1:0:Example',
          library_key: 'Radarr:item7',
          arr: 'Radarr',
          season: 0,
          title: 'Example film',
          mapping_override: true,
          arr_url: 'http://radarr.local/movie/7',
        },
      ]
      await reload(`location.hash = 'anime?source=Radarr'`)
      await wait(`document.querySelectorAll('article').length === 1`)
      await click('Details')
      const film = `document.querySelector('[aria-label="Anime links"] [aria-label="Example film · Radarr"]')`
      await wait(film)
      assert.deepEqual(
        await evaluate(
          `[...document.querySelectorAll('[aria-label="Anime links"] [role="group"]')].map(group => [group.getAttribute('aria-label'), group.querySelector('a').getAttribute('href'), group.querySelector('button').textContent])`,
        ),
        [
          ['Example anime · Sonarr', 'http://sonarr.local/series/example', 'Correct match'],
          ['Example film · Radarr', 'http://radarr.local/movie/7', 'Change manual match'],
        ],
        'Each title of a shared card has its own library link and match control',
      )
      await capture('shared-card-details')
      await evaluate(`${film}.querySelector('button').click()`)
      await wait(`document.querySelector('input[placeholder="Anime title"]')?.value === 'Example film'`)
      await click('Use automatic match')
      await wait(`document.querySelectorAll('dialog[open]').length === 1`)
      assert.deepEqual(mappingRequests.at(-1), { library_key: 'Radarr:item7', anilist_id: null })
      assert.deepEqual(scanRequests.at(-1), { library_key: 'Radarr:item7' })
      await key('Escape')
      await evaluate(`location.hash = 'anime'`)
      fixtureResults = resultsBefore
      console.log('PASS each title of a shared card is found by its source and corrected on its own')
    }
    {
      const bulkBefore = bulkState
      bulkState = {
        id: 'job-during-correction',
        ok: true,
        finished: false,
        existing: [],
        added: [],
        failures: [],
        pending: [
          {
            unit_id: 'pending-unit',
            protocol: 'torrent',
            source_hash: 'a'.repeat(40),
            label: 'Example anime',
            selections: [{ key: example.key, release: 1 }],
          },
        ],
        targets: [{ key: example.key, release: 1 }],
      }
      await reload()
      const bulkRunning = `document.querySelector('[aria-label="Application operations"]')?.textContent.includes('Downloads · In progress')`
      await wait(bulkRunning)
      await wait(`document.querySelector('article')?.textContent.includes('Example anime')`)
      await click('Details')
      await wait(`document.querySelector('section[aria-label="Season 2"] .details-season-disclosure > summary')`)
      await evaluate(
        `document.querySelector('section[aria-label="Season 2"] .details-season-disclosure > summary').click()`,
      )
      const saveMatch = async (notice: string) => {
        const saves = mappingRequests.length
        await wait(`document.querySelector('button[aria-label="Change Season 2 match"]')`)
        await evaluate(`document.querySelector('button[aria-label="Change Season 2 match"]').click()`)
        await wait(`document.querySelector('[aria-label="Selected AniList entries"] li')`)
        await click('Save and rescan')
        await wait(`document.querySelectorAll('dialog[open]').length === 1`)
        await wait(`document.body.textContent.includes(${JSON.stringify(notice)})`)
        assert.equal(mappingRequests.length, saves + 1, 'The match is saved')
      }
      const scans = scanRequests.length
      await saveMatch('AniList match saved for Season 2; rescanning this title')
      assert.deepEqual(
        scanRequests.slice(scans),
        [{ library_key: 'Sonarr:item1' }],
        'A match corrected during a bulk download rescans its title',
      )
      assert.ok(await evaluate(bulkRunning), 'The bulk download goes on')

      statusOverrides = { running: true, message: 'Scanning library' }
      await pollStatusNow()
      await wait(`document.body.textContent.includes('Scanning library')`)
      await saveMatch('AniList match saved for Season 2; the new match shows after the next scan')
      assert.equal(scanRequests.length, scans + 1, 'A match corrected while a scan runs starts no second scan')

      statusOverrides = {}
      await pollStatusNow()
      await wait(`!document.body.textContent.includes('Scanning library')`)
      scanRefusal = 'Scan already running'
      await saveMatch('Could not rescan this title now: Scan already running')
      assert.equal(scanRequests.length, scans + 2, 'The server was asked for the scan it refused')
      scanRefusal = null
      await key('Escape')
      bulkState = bulkBefore
      console.log('PASS a match corrected during a bulk download, during a scan and with its rescan refused')
    }
    {
      const running: UpdateStatus = {
        current: '1.7.0',
        image: '1.7.0',
        managed: true,
        last_failure: null,
        install_run: null,
      }
      const server = (updateServer = { status: running, latest: '1.8.0' })
      const shown = (text: string) => wait(`document.querySelector('dialog[open]')?.textContent.includes('${text}')`)
      await reload()
      const details = `document.querySelector('aside button[title*="installed — "]')`
      await wait(details)
      await evaluate(`${details}.click()`)
      await shown('Install and restart')
      await click('Install and restart')
      await shown('Downloading and verifying')
      for (let attempt = 0; attempt < 500 && !server.status.install_run; attempt++) await pause(10)
      const { attempt } = server.status.install_run!
      await advanceClock(10 * 60_000)
      await shown('Downloading and verifying')
      server.status = { ...server.status, install_run: { attempt, state: 'restarting', version: '1.8.0' } }
      await advanceClock(2_000)
      await shown('Restarting into v1.8.0')
      await evaluate(`window.__seadexBeforeReload = true`)
      server.status = { ...server.status, current: '1.8.0', install_run: null }
      await advanceClock(2_000).catch(() => {})
      await wait(`!window.__seadexBeforeReload && document.body.textContent.includes('was updated to v1.8.0')`)
      updateServer = null
      await reload()
      console.log('PASS an update goes on in its dialog after a proxy drops the install request')
    }
    bulkState = {
      ...bulkState,
      id: 'recovered-existing-job',
      ok: true,
      finished: true,
      pending: [],
      added: [],
      failures: [],
      existing: [
        {
          unit_id: 'recovered-unit',
          protocol: 'torrent',
          record_id: 'record-recovered',
          native_id: 'a'.repeat(40),
          source_hash: 'a'.repeat(40),
          label: 'Example anime',
          selections: [{ key: example.key, release: 1 }],
        },
      ],
      targets: [{ key: example.key, release: 1 }],
    }
    await reload()
    await wait(
      `document.querySelector('[aria-label="Application operations"]')?.textContent.includes('1 already in qBittorrent')`,
    )
    assert.ok(
      await evaluate(`document.querySelector('[aria-label="Application operations"]').textContent.includes('1/1')`),
      'Recovered batches count existing units as settled',
    )
    console.log('PASS failed and recovered-existing batch progress counts')
    assert.ok(
      await evaluate(
        `(() => { const button = document.querySelector('[aria-label="Dismiss download status"]'); if (!button) return false; button.click(); return true })()`,
      ),
      'Finished bulk banner offers dismissal',
    )
    await wait(`!document.querySelector('[aria-label="Dismiss download status"]')`)
    await reload()
    await wait(`document.querySelector('h1')`)
    await advanceClock(1200)
    assert.ok(
      !(await evaluate(`Boolean(document.querySelector('[aria-label="Dismiss download status"]'))`)),
      'Dismissed bulk banners must not return after reload',
    )
    bulkState = { ...bulkState, id: 'newer-bulk-job' }
    statusOverrides = { cancelled: true }
    await reload()
    await wait(
      `document.querySelector('.sidebar-status')?.textContent.includes('1 already in qBittorrent') && document.querySelector('.sidebar-status')?.textContent.includes('Scan cancelled')`,
    )
    assert.ok(
      await evaluate(`!document.querySelector('.operation-center')`),
      'Desktop keeps scan and bulk notifications in the sidebar and mounts no top banner',
    )
    assert.ok(
      await evaluate(
        `(() => { const box = document.querySelector('.sidebar-status').getBoundingClientRect(); return box.width > 0 && box.top >= 0 && box.bottom <= innerHeight })()`,
      ),
      'Combined scan and bulk notifications stay visible inside the sidebar',
    )
    statusOverrides = {}
    console.log('PASS dismissed bulk download banners stay dismissed across reloads while newer jobs still restore')
    const configBeforeNzb = config
    config = { ...config, download_mode: 'choose', sabnzbd_url: 'http://sab.local', sabnzbd_key_configured: true }
    progressMode = 'absent'
    preflightMode = 'enough'
    singleSendMode = 'transient'
    fixtureResults = [
      {
        ...example,
        parts: [partRecord({}, example.local_size)],
        releases: [
          {
            ...release('Private group', 'e'),
            tracker: 'AB',
            torrent_available: false,
            info_hashes: [],
            torrent_files: [],
            private_sources: [{ id: 'files:' + 'e'.repeat(40), files: [{ name: '01.mkv', length: 200 }] }],
          },
        ],
      },
    ]
    availabilityOverride = selection => ({
      key: selection.key,
      release: selection.release,
      identity: selection.identity ?? '',
      aggregate: 'unverified',
      search: 'prowlarr',
      checked_at: availabilityCheckedAt,
      stale: false,
      refreshing: false,
      hashes: [
        {
          hash: '',
          state: 'unverified',
          provider: 'prowlarr',
          candidates: [
            {
              entry_id: 'nzb-7',
              title: 'Example S01 Private group 1080p',
              indexer: 'NZBgeek',
              size: 1_400_000_000,
              files_matched: 1,
              names_matched: 1,
              files_expected: 1,
              sizes_known: true,
              checked: true,
            },
          ],
        },
      ],
    })
    revision++
    await reload()
    await wait(`document.querySelector('button[aria-label^="Details for"]')`)
    await evaluate(`document.querySelector('button[aria-label^="Details for"]').click()`)
    await wait(`document.querySelector('.release-nzb-candidates button')`)
    await capture('nzb-candidates')
    const preflightsBeforeNzb = preflightRequests.length
    await evaluate(`document.querySelector('.release-nzb-candidates button').click()`)
    await wait(`document.activeElement?.textContent.trim() === 'Download anyway'`)
    assert.equal(
      preflightRequests.length,
      preflightsBeforeNzb,
      'Choosing an unproven NZB asks before reviewing anything',
    )
    await capture('nzb-unproven-prompt')
    await evaluate(
      `[...document.querySelectorAll('dialog[open] .release-alert button')].find(button => button.textContent.trim() === 'Download anyway').click()`,
    )
    await wait(
      `document.querySelector('dialog[open] .release-alert-bad')?.textContent.includes('Could not send this release')`,
    )
    assert.equal(last(preflightRequests).selections[0].nzb, 'nzb-7', 'The confirmed NZB is what is reviewed')
    singleSendMode = 'ok'
    await evaluate(
      `[...document.querySelectorAll('dialog[open] .release-alert button')].find(button => button.textContent.trim() === 'Try again').click()`,
    )
    await wait(`document.body.textContent.includes('Sent S01')`)
    await capture('nzb-sent')
    assert.equal(last(preflightRequests).selections[0].nzb, 'nzb-7', 'Try again repeats the NZB, not the season')
    assert.equal(last(preflightRequests).selections[0].protocol, 'usenet', 'Try again keeps the NZB on Usenet')

    const uploadIds = ['e', 'f'].map(digit => 'files:' + digit.repeat(40))
    fixtureResults = [
      {
        ...fixtureResults[0],
        releases: [
          {
            ...fixtureResults[0].releases[0],
            private_sources: uploadIds.map((id, index) => ({
              id,
              files: [{ name: `Example - 0${index + 1}.mkv`, length: 200 }],
            })),
          },
        ],
      },
    ]
    const oneUpload = availabilityOverride
    availabilityOverride = selection => {
      const answer = oneUpload(selection)
      const found = answer.hashes[0].candidates![0]
      const candidates = ['nzb-1', 'nzb-2'].map((entry_id, index) => ({
        ...found,
        entry_id,
        title: `Example S01 Private group part ${index + 1}`,
      }))
      return { ...answer, hashes: uploadIds.map(hash => ({ ...answer.hashes[0], hash, candidates })) }
    }
    revision++
    await reload()
    await wait(`document.querySelector('button[aria-label^="Details for"]')`)
    await evaluate(`document.querySelector('button[aria-label^="Details for"]').click()`)
    await wait(`document.querySelectorAll('.release-nzb-candidates input[type=radio]').length === 4`)
    const sendChosen = `document.querySelector('.release-nzb-candidates button')`
    assert.ok(await evaluate(`${sendChosen}.disabled`), 'Nothing is sent before each upload has an NZB')
    const pickNzb = (at: number) =>
      evaluate(`document.querySelectorAll('.release-nzb-candidates input[type=radio]')[${at}].click()`)
    await pickNzb(0)
    await wait(
      `document.querySelector('.release-nzb-candidates [role=status]').textContent === 'Choose an NZB for upload 2.'`,
    )
    await capture('nzb-uploads')
    await pickNzb(3)
    await wait(`!${sendChosen}.disabled`)
    await evaluate(`${sendChosen}.click()`)
    await wait(`document.activeElement?.textContent.trim() === 'Download anyway'`)
    await capture('nzb-uploads-prompt')
    await evaluate(`document.activeElement.click()`)
    await wait(`document.body.textContent.includes('Sent S01')`)
    assert.deepEqual(
      last(preflightRequests).selections[0].nzb,
      { [uploadIds[0]]: 'nzb-1', [uploadIds[1]]: 'nzb-2' },
      'Each upload is reviewed with its own NZB',
    )
    availabilityOverride = null
    fixtureResults = null
    config = configBeforeNzb
    console.log(
      'PASS unproven NZB choice: confirmed before review, reviewed exactly, and retried exactly after a failure',
    )
    if (process.env.SCREENSHOT_DIR)
      writeFileSync(join(process.env.SCREENSHOT_DIR, 'ui-evidence.json'), JSON.stringify(uiEvidence, null, 2))
    authMode = 'login'
    let releaseLiveArtwork = () => {}
    liveArtworkHeld = new Promise<void>(resolve => (releaseLiveArtwork = resolve))
    signInArtRequests.length = 0
    liveArtworkRequests = 0
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await reload()
    await wait(`document.querySelector('input[name=password]')`)
    await advanceClock(3000)
    assert.deepEqual([...signInArtRequests], [], 'A phone downloads no fallback sign-in art')
    assert.equal(liveArtworkRequests, 0, 'A phone does not ask for live sign-in art')
    assert.ok(await evaluate(`!document.querySelector('.auth-gallery')`), 'A phone shows no artwork gallery')
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
    await wait(`document.querySelector('.auth-gallery')`)
    await advanceClock(500)
    assert.equal(liveArtworkRequests, 1, 'The desktop gallery asks for live sign-in art once')
    assert.ok(
      await evaluate(`!document.querySelector('.auth-gallery img')`),
      'The desktop gallery waits for live art before showing fallback art',
    )
    const fallbackShown = `(() => { const images = [...document.querySelectorAll('.auth-gallery img')]; return images.length > 0 && images.every(image => image.getAttribute('src').startsWith('/auth-art/') && image.getAttribute('src').endsWith('.webp') && image.complete && image.naturalWidth > 0) })()`
    await advanceClock(2100)
    await wait(fallbackShown)
    console.log('PASS sign-in fallback art appears once live art has not arrived within the grace period')
    releaseLiveArtwork()
    liveArtworkHeld = null
    await reload()
    await wait(`document.querySelector('.auth-gallery')`)
    const unavailableAt = performance.now()
    while (!(await evaluate(fallbackShown))) {
      assert.ok(performance.now() - unavailableAt < 1500, 'Fallback art replaces unavailable live art without waiting')
      await pause(50)
    }
    assert.ok(
      signInArtRequests.length > 0 && signInArtRequests.every(path => path.endsWith('.webp')),
      'Fallback sign-in art is WebP',
    )
    console.log('PASS sign-in art: none on a phone, live art first on desktop, compact WebP fallback')
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 700, deviceScaleFactor: 1, mobile: true })
    for (const mode of ['login', 'setup'] as const) {
      authMode = mode
      await reload()
      await wait(`document.querySelector('input[name=password]')`)
      await capture(`review-320-${mode}`)
      await send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await capture(`review-1440-${mode}`)
      await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 700, deviceScaleFactor: 1, mobile: true })
    }
  }
  assert.deepEqual(errors, [], 'No unhandled browser exceptions')
} catch (error) {
  console.error(error)
  if (browserStderr.trim()) console.error('Browser stderr:\n' + browserStderr.trimEnd())
  if (ws?.readyState === WebSocket.OPEN)
    console.error(await evaluate(`({ text: document.body?.innerText, url: location.href })`).catch(() => null))
  console.error('Browser exceptions:', errors)
  throw error
} finally {
  finishHeldBulk({ required: false })
  if (ws?.readyState === WebSocket.OPEN) await send('Browser.close').catch(() => {})
  ws?.close()
  if (browser.pid !== undefined && browser.exitCode === null && browser.signalCode === null) {
    browser.kill()
    await once(browser, 'exit')
  }
  browser.stderr.destroy()
  endEventStreams()
  await new Promise(resolve => server.close(resolve))
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch {
    if (
      process.platform !== 'win32' ||
      dirname(profile) !== resolve(tmpdir()) ||
      !basename(profile).startsWith('seadex-browser-')
    )
      // oxlint-disable-next-line no-unsafe-finally -- never delete anything outside this run's own profile
      throw new Error('Unexpected browser profile cleanup target')
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Remove-Item -LiteralPath '${profile.replaceAll("'", "''")}' -Recurse -Force -ErrorAction Stop`,
      ],
      { windowsHide: true },
    )
  }
}
