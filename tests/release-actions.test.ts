import assert from 'node:assert/strict'
import { replayCase } from './support/seadex-replay.js'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import type { LibraryResult, PartOutcome, Release, ResultItem, TitleFiles } from '../shared/contracts.js'
import type { UsenetAvailabilityResult, UsenetCandidate, UsenetUnitState } from '../shared/usenet-contracts.js'
import { DEFAULT_CONFIG, publicConfig } from '../server/config.js'
import { releaseIdentity } from '../shared/releases.js'
import { browserSendRoutes } from '../frontend/src/send-routes.js'
import { sendRouteWording } from '../shared/send-routes.js'
import type { DiskSpaceCheck, DownloadMode, DownloadPreflight, DownloadProgress } from '../shared/download-contracts.js'
import type { SelectionInput, SendOutcome } from '../frontend/src/api.js'
import { availabilityKey } from '../frontend/src/usenet-observation.js'
import { createReleaseActions, type ReleaseActionsPorts, type RowView } from '../frontend/src/release-actions.js'
import type { DownloadEntry } from '../frontend/src/download-entry.js'
import { indexDownloadsBySeason, type DownloadsBySeason } from '../frontend/src/download-store.js'
import type { Config, GroupedCard } from '../frontend/src/types.js'
import { titleStatus } from '../shared/season-status.js'
import { seasonResult, type SeasonFields } from './support/results.js'
import { titleFiles } from '../server/title-files.js'
import type { TitleFilesState } from '../frontend/src/title-files.js'
import { libraryResults } from '../server/results-view.js'
import { currentResults } from '../server/current-results.js'
import { downloadClients } from '../server/download-clients.js'
import { consumePlan } from '../server/download-plans.js'
import { buildDownloadPlan } from '../server/download-preflight.js'
import { collectDownloadProgress } from '../server/download-progress.js'
import { acceptDownloadPlan } from '../server/download-submit.js'
import { baseConfig, installRouter } from './support/download-fixtures.js'
import { downloadProgress } from './support/download-rows.js'
import { isolateScans, scannedLibrary, seasonCandidate } from './support/scanned-library.js'

const SAB = { sabnzbd_url: 'http://sab.test', sabnzbd_key: 'sab-key' }

const config = (mode: DownloadMode, changes: Partial<typeof DEFAULT_CONFIG> = {}): Config =>
  publicConfig({ ...DEFAULT_CONFIG, ...SAB, download_mode: mode, sonarr_category: 'anime', ...changes })

const publicRelease: Release = {
  kind: 'best',
  releaseGroup: 'Group A',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 1000,
  info_hashes: ['a'.repeat(40)],
  torrent_available: true,
  torrent_files: [{ hash: 'a'.repeat(40), files: [{ name: 'Show - 01.mkv', length: 1000 }] }],
}
const privateRelease: Release = {
  ...publicRelease,
  tracker: 'AB',
  info_hashes: [],
  torrent_files: [],
  torrent_available: false,
  private_sources: [{ id: 'files:' + 'b'.repeat(40), files: [{ name: 'Show - 01.mkv', length: 500 }] }],
}
const secondBest: Release = { ...publicRelease, releaseGroup: 'Group B', dual_audio: true, size: 3000 }

const season = (releases: Release[], changes: Partial<ResultItem> = {}): ResultItem => ({
  key: 'show',
  library_key: 'Sonarr:show',
  group_id: 1,
  arr: 'Sonarr',
  title: 'Show',
  season: 1,
  status: 'upgrade',
  have: [],
  local_size: 0,
  best_group: 'Group A',
  best_size: 1000,
  releases,
  url: null,
  notes: null,
  image: null,
  banner: null,
  anilist_id: 1,
  arr_url: null,
  ...changes,
})

const cardOf = (seasons: ResultItem[]): GroupedCard => cardShowing(libraryResults(seasons))

const cardShowing = (seasons: LibraryResult[]): GroupedCard => ({
  key: 'card',
  title: 'Show',
  arr: 'Sonarr',
  source: 'Sonarr',
  image: null,
  banner: null,
  anilist_id: 1,
  arr_url: null,
  seasons,
  titles: [{ title: 'Show', source: 'Sonarr', arr_url: null, seasons }],
  titleStatus: titleStatus(seasons),
})

const usenetRow = (
  aggregate: UsenetUnitState,
  changes: Partial<UsenetAvailabilityResult> = {},
): UsenetAvailabilityResult => ({
  key: 'show',
  release: 0,
  identity: 'identity:show',
  hashes: [{ hash: 'a'.repeat(40), state: aggregate, provider: 'animetosho', total_bytes: 2000 }],
  aggregate,
  checked_at: '',
  stale: false,
  refreshing: false,
  ...changes,
})

const everyRelease =
  (answer: UsenetAvailabilityResult | ((selection: SelectionInput) => UsenetAvailabilityResult | undefined)) =>
  (selection: SelectionInput) => {
    const found = typeof answer === 'function' ? answer(selection) : answer
    return found && { ...found, key: selection.key, release: selection.release, identity: selection.identity ?? '' }
  }

const candidate = (entry_id: string, changes: Partial<UsenetCandidate> = {}): UsenetCandidate => ({
  entry_id,
  title: 'Show S01 Group A',
  indexer: 'NZBgeek',
  files_matched: 1,
  names_matched: 1,
  files_expected: 1,
  sizes_known: true,
  checked: true,
  ...changes,
})

const searched = (...candidates: UsenetCandidate[]) =>
  usenetRow('unverified', {
    search: 'prowlarr',
    hashes: [{ hash: '', state: 'unverified', provider: 'prowlarr', candidates }],
  })

const disk = (changes: Partial<DiskSpaceCheck> = {}): DiskSpaceCheck => ({
  client: 'qbittorrent',
  path: '/downloads',
  categories: ['anime'],
  required_bytes: 1000,
  unknown_units: 0,
  free_bytes: 5000,
  sufficient: true,
  ...changes,
})

const preflight = (changes: Partial<DownloadPreflight> = {}): DownloadPreflight => ({
  ok: true,
  plan_id: 'plan-1',
  units: [{ unit_id: 'torrent:a' } as unknown as DownloadPreflight['units'][number]],
  new_torrents: 1,
  new_nzbs: 0,
  existing_units: 0,
  blocked: [],
  requires_whole_ack: false,
  requires_space_ack: false,
  total_new_bytes: 1000,
  unknown_bytes: 0,
  approximate_bytes: false,
  disk_space: [disk()],
  ...changes,
})

const progress = (changes: Partial<DownloadProgress> = {}) =>
  downloadProgress('r1', {
    release_group: 'Group A',
    size: 1000,
    associations: [{ key: 'show', release: 0 }],
    downloaded: 500,
    total_size: 1000,
    ...changes,
  })

interface WorldOptions {
  review?: () => DownloadPreflight
  outcome?: () => SendOutcome
  availability?: (selection: SelectionInput) => UsenetAvailabilityResult | undefined
  downloads?: DownloadProgress[]
  files?: FilesMode
}

type FilesMode = 'answer' | 'hold' | 'fail'

function memoryWorld(options: WorldOptions = {}) {
  let review = options.review ?? (() => preflight())
  let outcome = options.outcome ?? ((): SendOutcome => ({ kind: 'sent', client: 'qbittorrent' }))
  let answer = options.availability ?? (() => undefined)
  let revision = 0
  let index: DownloadsBySeason = new Map()
  let reloads = 0
  let failControl: string | null = null
  let holdObservations = false
  const revisionListeners = new Set<() => void>()
  const downloadListeners = new Set<() => void>()
  const fileListeners = new Set<() => void>()
  let filesMode: FilesMode = options.files ?? 'answer'
  let served: ResultItem[] = []
  const fileStates = new Map<string, TitleFilesState>()
  const setFiles = (libraryKey: string, state: TitleFilesState) => {
    fileStates.set(libraryKey, state)
    for (const listener of [...fileListeners]) listener()
  }
  const answerFiles = (libraryKey: string) => {
    if (filesMode === 'hold') return setFiles(libraryKey, { state: 'loading' })
    if (filesMode === 'fail') return setFiles(libraryKey, { state: 'failed', error: 'Manifest unavailable' })
    const files = titleFiles(served, libraryKey)
    setFiles(libraryKey, files ? { state: 'ready', files } : { state: 'failed', error: 'Library title not found' })
  }
  const calls = {
    preflight: [] as Parameters<ReleaseActionsPorts['review']['preflightDownload']>[],
    send: [] as Parameters<ReleaseActionsPorts['review']['sendDownload']>[],
    observed: [] as {
      selections: SelectionInput[]
      refresh: boolean
      signal: AbortSignal
      search?: unknown
      verify?: unknown
    }[],
    controls: [] as unknown[][],
    filesLoaded: [] as string[],
    filesRetried: [] as string[],
  }
  const notes: { message: string; tone: string }[] = []
  const removals: DownloadEntry[] = []
  const setDownloads = (list: DownloadProgress[]) => {
    index = indexDownloadsBySeason(Object.fromEntries(list.map(item => [item.record_id, item])))
    for (const listener of downloadListeners) listener()
  }
  setDownloads(options.downloads ?? [])
  const ports: ReleaseActionsPorts = {
    review: {
      preflightDownload: async (...args) => {
        calls.preflight.push(args)
        return review()
      },
      sendDownload: async (...args) => {
        calls.send.push(args)
        return outcome()
      },
    },
    usenet: {
      revision: () => revision,
      subscribe: listener => {
        revisionListeners.add(listener)
        return () => void revisionListeners.delete(listener)
      },
      observe: async (selections, observation) => {
        calls.observed.push({
          selections,
          refresh: observation.refresh === true,
          signal: observation.signal,
          search: observation.search,
          verify: observation.verify,
        })
        const rows = Object.fromEntries(
          selections.flatMap(selection => {
            const found = answer(selection)
            return found ? [[availabilityKey(selection), found]] : []
          }),
        )
        observation.onSnapshot({ rows, configGeneration: 1, loading: false, error: null })
        if (holdObservations)
          await new Promise(resolve => observation.signal.addEventListener('abort', resolve, { once: true }))
      },
    },
    downloads: {
      bySeason: () => index,
      subscribe: listener => {
        downloadListeners.add(listener)
        return () => void downloadListeners.delete(listener)
      },
      control: async (...args) => {
        calls.controls.push(args)
        if (failControl) throw new Error(failControl)
      },
      reload: async () => {
        reloads++
      },
    },
    files: {
      get: libraryKey => fileStates.get(libraryKey),
      load: libraryKey => {
        if (fileStates.has(libraryKey)) return
        calls.filesLoaded.push(libraryKey)
        answerFiles(libraryKey)
      },
      retry: libraryKey => {
        if (fileStates.get(libraryKey)?.state !== 'failed') return
        calls.filesRetried.push(libraryKey)
        answerFiles(libraryKey)
      },
      subscribe: listener => {
        fileListeners.add(listener)
        return () => void fileListeners.delete(listener)
      },
    },
    host: {
      notify: (message, tone) => void notes.push({ message, tone }),
      confirmRemove: entry => void removals.push(entry),
    },
  }
  return {
    ports,
    calls,
    notes,
    removals,
    reloads: () => reloads,
    revisionListeners,
    setDownloads,
    setReview: (next: () => DownloadPreflight) => void (review = next),
    setOutcome: (next: () => SendOutcome) => void (outcome = next),
    setAvailability: (next: WorldOptions['availability'] & {}) => void (answer = next),
    failControls: (message: string | null) => void (failControl = message),
    holdObservations: () => void (holdObservations = true),
    serve: (results: ResultItem[]) => void (served = results),
    serving: () => served.length > 0,
    setFilesMode: (mode: FilesMode) => void (filesMode = mode),
    answerHeldFiles() {
      filesMode = 'answer'
      for (const [libraryKey, state] of fileStates) if (state.state === 'loading') answerFiles(libraryKey)
    },
    deliverFiles: (libraryKey: string, files: TitleFiles) => setFiles(libraryKey, { state: 'ready', files }),
    bumpRevision() {
      revision++
      for (const listener of [...revisionListeners]) listener()
    },
  }
}

async function openCard(settings: Config, seasons: ResultItem[], world = memoryWorld(), group = cardOf(seasons)) {
  if (!world.serving()) world.serve(seasons)
  const card = createReleaseActions(world.ports, { group, config: settings })
  await card.dispatch({ type: 'sync', group, config: settings, detailsOpen: true })
  for (const item of seasons) await card.dispatch({ type: 'season', key: item.key, open: true })
  const rowAt = (index = 0, key = seasons[0].key): RowView => card.getSnapshot().details!.seasons[key].rows[index]
  const close = () => card.dispatch({ type: 'sync', group, config: settings, detailsOpen: false })
  const reopen = () => card.dispatch({ type: 'sync', group, config: settings, detailsOpen: true })
  return { card, world, row: rowAt, close, reopen }
}

const verdictFor = async (settings: Config, result: ResultItem, world?: ReturnType<typeof memoryWorld>, index = 0) =>
  (await openCard(settings, [result], world)).row(index).send

const wholeOf = (view: RowView) => {
  if (!view.whole) return null
  const { complete: _complete, everyHeld: _everyHeld, ...verdict } = view.whole
  return verdict
}

test('a public torrent release sends the whole release to qBittorrent', async () => {
  assert.deepEqual(await verdictFor(config('torrent_only'), season([publicRelease])), {
    protocol: 'torrent',
    label: 'Download release',
    enabled: true,
    reason: 'Send this release to qBittorrent (category: anime)',
    facts: 'Whole release · Ep 1 · to qBittorrent',
  })
})

test('a single review can still send a release of an ignored season or part', async () => {
  const settings = config('torrent_only')
  const ignoredSeason = seasonResult({ ...season([publicRelease]), excluded: true, parts: [{ ignored: true }] })
  assert.equal((await verdictFor(settings, ignoredSeason)).enabled, true)

  const ignoredCour = seasonResult({
    ...season([
      { ...publicRelease, part: 'Cour 1' },
      { ...publicRelease, releaseGroup: 'Group C', part: 'Cour 2', info_hashes: ['c'.repeat(40)] },
    ]),
    parts: [{ key: 'Cour 1' }, { key: 'Cour 2', ignored: true }],
  })
  assert.equal((await verdictFor(settings, ignoredCour, undefined, 1)).enabled, true)
})

test('a release names the category of the instance it came from, or that it has none', async () => {
  const settings = config('choose', {
    sabnzbd_sonarr_category: 'anime-nzb',
    arr_instances: [
      {
        id: 'uhd4k',
        kind: 'sonarr',
        name: 'Sonarr 4K',
        url: 'http://sonarr4k',
        key: 'second-key',
        category: 'sonarr-4k',
        sabnzbd_category: 'nzb-4k',
        scope: { anime_only: false, include_tags: [], exclude_tags: [], root_folders: [] },
      },
    ],
  })
  const additional = season([publicRelease], { instance: 'uhd4k', instance_name: 'Sonarr 4K' })
  assert.equal(
    (await verdictFor(settings, additional)).reason,
    'Send this release to qBittorrent (category: sonarr-4k)',
  )
  const viaUsenet = await openCard(
    settings,
    [additional],
    memoryWorld({ availability: everyRelease(usenetRow('available')) }),
  )
  await viaUsenet.card.dispatch({ type: 'pick', ref: { key: 'show', release: 0 }, protocol: 'usenet' })
  assert.equal(viaUsenet.row().send.reason, 'Send this release to SABnzbd (category: nzb-4k)')

  const blank = config('torrent_only', { sonarr_category: '' })
  assert.equal(
    (await verdictFor(blank, season([publicRelease]))).reason,
    'Send this release to qBittorrent without a category',
    'The server sends no category, so the row does not name the application instead',
  )
  const removed = season([publicRelease], { instance: 'gone', instance_name: 'Gone' })
  assert.equal((await verdictFor(settings, removed)).reason, 'Send this release to qBittorrent without a category')
})

test('a release neither protocol can send names why in its verdict', async () => {
  const torrentOnly = await verdictFor(config('torrent_only'), season([privateRelease]))
  assert.equal(torrentOnly.enabled, false)
  assert.equal(torrentOnly.label, 'Unavailable')
  assert.equal(torrentOnly.reason, sendRouteWording('private_tracker', 'AB'))
  assert.equal(torrentOnly.facts, '', 'Nothing is sent, so nothing is said about what a send covers')

  const noMatch = () => memoryWorld({ availability: everyRelease(usenetRow('no_match')) })
  const either = await verdictFor(config('choose'), season([privateRelease]), noMatch())
  assert.equal(
    either.reason,
    `${sendRouteWording('private_tracker', 'AB')}; ${sendRouteWording('prowlarr_usenet_missing')}`,
  )
  const ruledOut = await verdictFor(config('usenet_only'), season([publicRelease]), noMatch())
  assert.equal(ruledOut.reason, sendRouteWording('no_usenet_copy'))
})

test('a public release with no hash indexer enabled says Usenet needs one, and still sends its torrent', async () => {
  const noIndexer = { animetosho_enabled: false, amenzb_enabled: false }
  const world = () => memoryWorld({ availability: everyRelease(usenetRow('not_configured')) })
  const usenetOnly = await verdictFor(config('usenet_only', noIndexer), season([publicRelease]), world())
  assert.equal(usenetOnly.enabled, false)
  assert.equal(usenetOnly.reason, sendRouteWording('hash_indexer_missing'))
  const choose = await verdictFor(config('choose', noIndexer), season([publicRelease]), world())
  assert.equal(choose.protocol, 'torrent')
  assert.equal(choose.enabled, true)
})

test('a proven Usenet copy sends the whole source to SABnzbd', async () => {
  const settings = config('usenet_only', { sabnzbd_sonarr_category: 'anime-nzb' })
  const world = memoryWorld({ availability: everyRelease(usenetRow('available')) })
  assert.deepEqual(await verdictFor(settings, season([privateRelease]), world), {
    protocol: 'usenet',
    label: 'Download on Usenet',
    enabled: true,
    reason: 'Send this release to SABnzbd (category: anime-nzb)',
    facts: 'Whole Usenet source · to SABnzbd (category: anime-nzb)',
  })
})

test('a send right after a fresh Usenet answer reviews without refreshing it; a stale, old or missing one refreshes', async () => {
  const settings = config('choose')
  const fresh = usenetRow('available', { checked_at: '2026-12-07T10:00:00.000Z' })
  const refreshOf = async (answer: UsenetAvailabilityResult | WorldOptions['availability'], wait = 0) => {
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-07T10:00:00.000Z') })
    try {
      const availability = typeof answer === 'function' ? answer : answer && everyRelease(answer)
      const world = memoryWorld({ availability })
      const { card } = await openCard(settings, [season([publicRelease])], world)
      mock.timers.tick(wait)
      await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
      assert.equal(world.calls.preflight.length, 1)
      return world.calls.preflight[0][2]
    } finally {
      mock.timers.reset()
    }
  }
  assert.equal(await refreshOf(fresh), false, 'Availability observed fresh moments ago is not asked again')
  assert.equal(await refreshOf(fresh, 5 * 60_000), true, 'An answer observed minutes ago is asked again')
  assert.equal(await refreshOf({ ...fresh, stale: true }), true, 'A stale answer is asked again')
  assert.equal(await refreshOf({ ...fresh, refreshing: true }), true, 'An answer still refreshing is asked again')
  assert.equal(await refreshOf({ ...fresh, checked_at: '' }), true, 'A release never checked is asked about')
  assert.equal(await refreshOf(() => undefined), true, 'A release with no answer yet is asked about')
  assert.equal(
    await refreshOf(() => ({ ...fresh, identity: releaseIdentity(privateRelease) })),
    true,
    'An answer about another release is no observation of this one',
  )
})

test('availability answers only for the release it was asked about', async () => {
  const stale = memoryWorld({
    availability: () => usenetRow('available', { identity: releaseIdentity(publicRelease) }),
  })
  const { row: replaced } = await openCard(config('usenet_only'), [season([privateRelease])], stale)
  assert.equal(replaced().send.enabled, false)
  assert.equal(replaced().usenet?.label, 'Usenet: not checked')
  const current = memoryWorld({ availability: everyRelease(usenetRow('available')) })
  assert.equal((await openCard(config('usenet_only'), [season([privateRelease])], current)).row().send.enabled, true)
})

test('a release already in a client or already owned is not the next step', async () => {
  const world = memoryWorld({ downloads: [progress()] })
  const { row } = await openCard(config('torrent_only'), [season([publicRelease])], world)
  assert.equal(row().send.enabled, false)
  assert.equal(row().send.label, 'Downloading')
  assert.equal(row().send.reason, 'Downloading in qBittorrent')
  assert.equal(row().status, 'Downloading in qBittorrent')
  assert.equal(row().action, null, 'A release in a client has no download button')

  world.setDownloads([progress({ phase: 'complete' })])
  assert.equal(row().send.label, 'Download completed')
  assert.equal(row().send.reason, 'Download completed in qBittorrent')

  const owned = await verdictFor(config('torrent_only'), season([{ ...publicRelease, ownership: 'verified' }]))
  assert.equal(owned.enabled, true)
  assert.equal(owned.label, 'Re-download')
})

const twoTorrents: Release = {
  ...publicRelease,
  info_hashes: ['a'.repeat(40), 'b'.repeat(40)],
  torrent_files: ['a', 'b'].map(hash => ({ hash: hash.repeat(40), files: [{ name: 'Show - 01.mkv', length: 1000 }] })),
}

test('a row with several torrents sums their progress and names each one', async () => {
  const world = memoryWorld({
    downloads: [
      progress({ record_id: 'r1', downloaded: 250, total_size: 1000, speed: 10 }),
      progress({
        record_id: 'r2',
        source_hash: 'b'.repeat(40),
        phase: 'error',
        downloaded: 0,
        total_size: 0,
        title: 'Show - 01.mkv',
      }),
    ],
  })
  const { row } = await openCard(config('torrent_only'), [season([twoTorrents])], world)
  assert.deepEqual(row().overall, {
    downloaded: 250,
    total: 2000,
    speed: 10,
    unknown: 0,
    attention: 1,
    phaseSummary: '1 downloading · 1 error',
    percent: 12.5,
    anyBar: true,
  })
  assert.deepEqual(
    row().transfers.map(transfer => transfer.name?.label ?? null),
    ['Show - 01.mkv', 'Show - 01.mkv'],
  )
})

const failedNzb = progress({
  record_id: 'nzb',
  protocol: 'usenet',
  client: 'sabnzbd',
  phase: 'error',
  downloaded: 100,
  error: 'Aborted, cannot be completed',
})

test('a release whose download failed can be sent again, and keeps the failed download until it is removed', async () => {
  const world = memoryWorld({ downloads: [failedNzb] })
  const { row, card } = await openCard(config('choose'), [season([publicRelease])], world)
  assert.equal(row().send.enabled, true)
  assert.equal(row().status, null)
  assert.deepEqual(row().action, { kind: 'button' })
  const shown = () => row().transfers.map(({ entry }) => [entry.client, entry.phase])
  assert.deepEqual(shown(), [['sabnzbd', 'error']])

  world.setDownloads([failedNzb, progress({ downloaded: 400 })])
  assert.equal(row().send.enabled, false)
  assert.equal(row().status, 'Downloading in qBittorrent')
  assert.deepEqual(shown(), [
    ['sabnzbd', 'error'],
    ['qbittorrent', 'downloading'],
  ])
  const { downloaded, total, attention } = row().overall!
  assert.deepEqual([downloaded, total, attention], [400, 1000, 1], 'The bytes of the failed download are not counted')

  world.setDownloads([failedNzb, progress({ phase: 'complete' })])
  assert.equal(row().status, 'Download completed in qBittorrent')
  assert.equal(card.getSnapshot().downloads.active.length, 1, 'The card still lists the failed download')
})

test('a failed torrent can be sent again only over Usenet', async () => {
  const failed = [progress({ phase: 'error' })]
  const { row } = await openCard(config('torrent_only'), [season([publicRelease])], memoryWorld({ downloads: failed }))
  assert.equal(row().send.enabled, false)
  assert.equal(row().status, 'Error in qBittorrent')

  const availability = everyRelease(usenetRow('available'))
  const choice = await openCard(
    config('choose'),
    [season([publicRelease])],
    memoryWorld({ downloads: failed, availability }),
  )
  assert.equal(choice.row().status, null)
  assert.equal(choice.row().method?.usenet?.disabled, false)
})

test('a release of several torrents with a failed one can be sent again though the others go on', async () => {
  const world = memoryWorld({
    downloads: [progress(), { ...failedNzb, source_hash: 'b'.repeat(40) }],
  })
  const { row } = await openCard(config('choose'), [season([twoTorrents])], world)
  assert.equal(row().send.enabled, true)
  assert.equal(row().transfers.length, 2)
})

test('selected files and a preferred target shape the verdict', async () => {
  const selected = { ...publicRelease, kind: 'alt' as const, target: true, selected_files: ['Show - 01.mkv'] }
  const verdict = await verdictFor(config('torrent_only'), season([selected, publicRelease]))
  assert.equal(verdict.label, 'Download 1 file')
  assert.equal(verdict.facts, '1 selected file · Ep 1 · to qBittorrent')
  const best = await openCard(config('torrent_only'), [season([publicRelease, selected])])
  assert.equal(best.row(1).recommended, true, 'The target leads over the best release')
  assert.equal(best.row(0).recommended, false, 'A best release steps aside for a target')
  assert.equal(best.row(0).leader?.why, 'preferences')
  assert.equal(best.row(1).targeted, true)
})

test("a release names the bundled specials it downloads by Sonarr's titles", async () => {
  const bundled = async (release: Release) =>
    (await openCard(config('torrent_only'), [season([release])])).row().bundledSpecials
  assert.equal(await bundled(publicRelease), null)
  const eris = { episode: 1, title: 'Eris the Goblin Slayer', file: 'Show - 17.5 (S00E01).mkv' }
  assert.equal(
    await bundled({ ...publicRelease, bundled_specials: [eris] }),
    'Includes the special S00E01 Eris the Goblin Slayer, counted in the download size.',
  )
  assert.equal(
    await bundled({ ...publicRelease, bundled_specials: [eris, { episode: 12, file: 'Show - S00E12.mkv' }] }),
    'Includes the specials S00E01 Eris the Goblin Slayer and S00E12, counted in the download size.',
  )
})

test('one release leads each season or cour, even when SeaDex lists several best releases', async () => {
  const recommended = async (releases: Release[], settings = config('torrent_only')) => {
    const { row } = await openCard(settings, [season(releases)])
    return releases.map((_, index) => row(index).recommended)
  }
  assert.deepEqual(await recommended([publicRelease, secondBest]), [true, false], 'SeaDex order breaks a tie')
  const tie = await openCard(config('torrent_only'), [season([publicRelease, secondBest])])
  assert.equal(tie.row(1).leader?.group, 'Group A', 'The second best release says which one leads')
  assert.equal(tie.row(1).leader?.why, 'order')

  const sendable = await openCard(config('torrent_only'), [season([privateRelease, secondBest])])
  assert.equal(sendable.row(1).recommended, true, 'A release that can be sent leads over one that cannot')
  assert.equal(sendable.row(0).leader?.why, 'sendable')

  const cours = [
    { ...publicRelease, part: 'Cour 1' },
    { ...secondBest, part: 'Cour 1' },
    { ...publicRelease, releaseGroup: 'Group C', part: 'Cour 2' },
  ]
  assert.deepEqual(await recommended(cours), [true, false, true], 'Each cour has its own leader')
  assert.deepEqual(
    await recommended([{ ...publicRelease, ownership: 'verified' }, secondBest]),
    [false, true],
    'An owned release never leads',
  )
})

test("a cour's library change is measured against that cour's own files, and is unknown when their size is", async () => {
  const cours = seasonResult({
    ...season([
      { ...publicRelease, part: 'Cour 1' },
      { ...publicRelease, releaseGroup: 'Group C', part: 'Cour 2' },
    ]),
    local_size: 900,
    precise_part_ownership: true,
    parts: [{ key: 'Cour 1', localSize: 400 }, { key: 'Cour 2' }],
  })
  const { row } = await openCard(config('torrent_only'), [cours])
  assert.equal(row(0).sizes.libraryChange, '+600 B')
  assert.equal(row(1).sizes.libraryChange, 'Unknown', 'No size change is claimed for files of unknown size')
})

test('a release names what sets it apart from the one recommended over it', async () => {
  const second: Release = { ...secondBest, quality: '2160p' }
  const difference = async (releases: Release[]) =>
    (await openCard(config('torrent_only'), [season(releases)])).row(1).leader?.difference
  assert.equal(await difference([publicRelease, second]), 'Dual Audio · 2160p vs 1080p · 2.9 KB vs 1000 B')
  assert.equal(await difference([second, publicRelease]), 'no Dual Audio · 1080p vs 2160p · 1000 B vs 2.9 KB')
  assert.equal(await difference([publicRelease, { ...publicRelease, releaseGroup: 'Twin' }]), null)
})

const show = season([publicRelease, privateRelease])
const ref = (release: number) => ({ key: 'show', release })

test('an unproven NZB is sent only after the person confirms it, and too little space asks once more', async () => {
  const world = memoryWorld({
    review: () => preflight({ disk_space: [disk({ free_bytes: 100, sufficient: false })] }),
    outcome: () => ({ kind: 'sent', client: 'sabnzbd' }),
    availability: everyRelease(selection => (selection.release === 1 ? searched(candidate('nzb-7')) : undefined)),
  })
  const { card, row } = await openCard(config('choose'), [show], world)
  await card.dispatch({ type: 'send', ref: ref(1), payload: { kind: 'nzb', nzb: 'nzb-7' } })
  assert.equal(row(1).prompt?.kind, 'nzb')
  assert.equal(world.calls.preflight.length, 0, 'Nothing is reviewed before the person confirms the NZB')

  await card.dispatch({ type: 'confirm', prompt: row(1).prompt!.id })
  assert.equal(world.calls.send.length, 0, 'Nothing is sent while the fit on disk is not established')
  const held = row(1).prompt
  assert.equal(held?.kind, 'low_space')
  assert.deepEqual(held?.kind === 'low_space' && [held.reason, held.checks], [
    'low',
    [disk({ free_bytes: 100, sufficient: false })],
  ])
  assert.deepEqual(world.notes, [])

  assert.deepEqual(
    world.calls.preflight.map(call => [call[0], call[1]]),
    [
      [
        [{ key: 'show', release: 1, identity: releaseIdentity(privateRelease), protocol: 'usenet', nzb: 'nzb-7' }],
        'single',
      ],
    ],
    'The chosen NZB is reviewed once, as a single review',
  )

  await card.dispatch({ type: 'confirm', prompt: held.id })
  assert.equal(row(1).prompt, null)
  assert.equal(world.calls.preflight.length, 1, 'Send anyway sends the plan already reviewed, without a second review')
  assert.deepEqual(world.calls.send, [['plan-1', 'usenet', { whole_source: true, disk_space: true }]])
  assert.deepEqual(world.notes, [{ message: 'Sent S01 · Group A to SABnzbd · 100 B free', tone: 'success' }])
})

const uploadId = (digit: string) => `files:${digit.repeat(40)}`
const twoUploads: Release = {
  ...privateRelease,
  private_sources: [
    { id: uploadId('b'), files: [{ name: 'Show - 01.mkv', length: 500 }] },
    { id: uploadId('c'), files: [{ name: 'Show - 02.mkv', length: 700 }] },
  ],
}
const usenetCopies = (...hashes: UsenetAvailabilityResult['hashes']) =>
  everyRelease(usenetRow('no_match', { search: 'prowlarr', hashes }))
const unprovenUpload = (digit: string, ...candidates: UsenetCandidate[]) => ({
  hash: uploadId(digit),
  state: 'no_match' as const,
  provider: 'prowlarr' as const,
  candidates,
})

test('a release of two uploads takes an NZB for each and never one for both', async () => {
  const first = candidate('nzb-1', { title: 'Part 1' })
  const second = candidate('nzb-2', { title: 'Part 2' })
  const world = memoryWorld({
    outcome: () => ({ kind: 'sent', client: 'sabnzbd' }),
    availability: usenetCopies(unprovenUpload('b', first, second), unprovenUpload('c', first, second)),
  })
  const { card, row } = await openCard(config('usenet_only'), [season([twoUploads])], world)
  const send = (nzb: string | Record<string, string>) =>
    card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'nzb', nzb } })
  const pick = (digit: string, nzb: string) => card.dispatch({ type: 'nzb', ref: ref(0), source: uploadId(digit), nzb })
  const chooser = () => row(0).usenet!.candidates!

  assert.deepEqual(
    chooser().uploads.map(upload => upload.label),
    ['Upload 1 · Ep 1 · 1 file · 500 B', 'Upload 2 · Ep 2 · 1 file · 700 B'],
  )
  assert.deepEqual(chooser().choice, { nzbs: {}, waits: 'Choose an NZB for upload 1 and upload 2.' })
  assert.equal(await send('nzb-1'), false)
  assert.equal(await send({ [uploadId('b')]: 'nzb-1', [uploadId('c')]: 'nzb-1' }), false)

  await pick('b', 'nzb-1')
  assert.equal(chooser().choice!.waits, 'Choose an NZB for upload 2.')
  assert.equal(await send(chooser().choice!.nzbs), false)
  await pick('c', 'nzb-1')
  assert.deepEqual(chooser().choice, { nzbs: { [uploadId('c')]: 'nzb-1' }, waits: 'Choose an NZB for upload 1.' })
  await pick('b', 'nzb-2')
  const nzb = { [uploadId('b')]: 'nzb-2', [uploadId('c')]: 'nzb-1' }
  assert.deepEqual(chooser().choice, { nzbs: nzb, waits: null })

  assert.equal(await send(nzb), true)
  const asked = row(0).prompt
  assert.deepEqual(asked?.kind === 'nzb' && asked.findings.map(finding => finding.label), [
    'Upload 1: Part 2',
    'Upload 2: Part 1',
  ])
  await card.dispatch({ type: 'confirm', prompt: asked!.id })
  assert.deepEqual(
    world.calls.preflight.map(([selections]) => selections[0].nzb),
    [nzb],
  )
})

test('changing the NZB or the cut takes back Send anyway for the one chosen before', async () => {
  const short = () => preflight({ disk_space: [disk({ free_bytes: 100, sufficient: false })] })
  const [first, second, third] = ['nzb-1', 'nzb-2', 'nzb-3'].map(entry => candidate(entry))
  const nzbs = memoryWorld({
    review: short,
    availability: usenetCopies(unprovenUpload('b', first, second, third), unprovenUpload('c', first, second, third)),
  })
  const { card, row } = await openCard(config('usenet_only'), [season([twoUploads])], nzbs)
  const pick = (digit: string, nzb: string) => card.dispatch({ type: 'nzb', ref: ref(0), source: uploadId(digit), nzb })
  await pick('b', 'nzb-1')
  await pick('c', 'nzb-2')
  await card.dispatch({
    type: 'send',
    ref: ref(0),
    payload: { kind: 'nzb', nzb: row().usenet!.candidates!.choice!.nzbs },
  })
  await card.dispatch({ type: 'confirm', prompt: row().prompt!.id })
  const held = row().prompt!
  assert.equal(held.kind, 'low_space')
  await pick('b', 'nzb-3')
  assert.equal(row().prompt, null)
  assert.equal(await card.dispatch({ type: 'confirm', prompt: held.id }), false)
  assert.equal(nzbs.calls.send.length, 0)

  const cutFiles = ['Show - 01.mkv', 'Show - 01 (Extended).mkv']
  const withCut: Release = {
    ...publicRelease,
    selected_files: [cutFiles[0]],
    cuts: [{ episodes: [1], cuts: cutFiles.map((file, index) => ({ file, label: `Cut ${index}`, size: 1000 })) }],
  }
  const cut = await openCard(config('torrent_only'), [season([withCut])], memoryWorld({ review: short }))
  await cut.card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  assert.equal(cut.row().prompt?.kind, 'low_space')
  await cut.card.dispatch({ type: 'cuts', ref: ref(0), files: [cutFiles[1]] })
  assert.equal(cut.row().prompt, null)
})

test('the method cannot change while a send runs, and the running text names the client it goes to', async () => {
  const world = memoryWorld({ availability: everyRelease(usenetRow('available')) })
  const { card, row } = await openCard(config('choose'), [season([publicRelease])], world)
  const torrent = card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  assert.deepEqual([row().method?.torrent.disabled, row().method?.usenet?.disabled], [true, true])
  assert.equal(await card.dispatch({ type: 'pick', ref: ref(0), protocol: 'usenet' }), false)
  assert.deepEqual([row().sending, row().destination], ['season', 'qBittorrent'])
  await torrent
  assert.equal(row().method?.usenet?.disabled, false)

  world.setAvailability(everyRelease(searched(candidate('nzb-7'))))
  world.bumpRevision()
  await Promise.resolve()
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'nzb', nzb: 'nzb-7' } })
  const nzb = card.dispatch({ type: 'confirm', prompt: row().prompt!.id })
  assert.deepEqual([row().send.protocol, row().sending, row().destination], ['torrent', 'season', 'SABnzbd'])
  await nzb
})

test('a release waits while one of its uploads has no NZB to choose', async () => {
  const world = memoryWorld({
    availability: usenetCopies(
      unprovenUpload('b', candidate('nzb-1')),
      unprovenUpload('c', candidate('nzb-2', { checked: false })),
    ),
  })
  const { card, row } = await openCard(config('usenet_only'), [season([twoUploads])], world)
  await card.dispatch({ type: 'nzb', ref: ref(0), source: uploadId('b'), nzb: 'nzb-1' })
  assert.equal(
    row(0).usenet!.candidates!.choice!.waits,
    'This release cannot be downloaded from here yet: there is no NZB to choose for upload 2.',
  )
})

test('the only upload without a copy is sent in one step, but not as the copy of the other upload', async () => {
  const world = memoryWorld({
    availability: usenetCopies(unprovenUpload('b', candidate('nzb-1'), candidate('nzb-2')), {
      hash: uploadId('c'),
      state: 'available',
      provider: 'prowlarr',
      entry_id: 'nzb-2',
      proof: 'exact',
    }),
  })
  const { card, row } = await openCard(config('usenet_only'), [season([twoUploads])], world)
  const { choice, uploads } = row(0).usenet!.candidates!
  assert.equal(choice, null)
  assert.deepEqual(
    uploads.map(({ label, list }) => [label, list.map(item => [item.choosable, item.finding.text])]),
    [
      [
        null,
        [
          [true, '1 of 1 episode file match by name and size'],
          [false, 'This is the copy of another upload of this release'],
        ],
      ],
    ],
  )
  const send = (nzb: string) => card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'nzb', nzb } })
  assert.equal(await send('nzb-2'), false)
  assert.equal(await send('nzb-1'), true)
  assert.equal(row(0).prompt?.kind, 'nzb')
})

test('a client that reports no free space holds the send as unknown, and a cancelled hold cannot be sent', async () => {
  const world = memoryWorld({ review: () => preflight({ disk_space: [disk({ free_bytes: null, sufficient: null })] }) })
  const { card, row } = await openCard(config('torrent_only'), [show], world)
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  const held = row(0).prompt
  assert.equal(held?.kind === 'low_space' && held.reason, 'unknown')
  assert.deepEqual(held?.kind === 'low_space' && held.checks.map(check => check.client), ['qbittorrent'])
  assert.equal(world.calls.send.length, 0)
  await card.dispatch({ type: 'cancel', prompt: held!.id })
  assert.equal(row(0).prompt, null)
  assert.equal(await card.dispatch({ type: 'confirm', prompt: held!.id }), false)
  assert.equal(world.calls.send.length, 0, 'A cancelled hold cannot be sent anyway')
})

test('Send anyway on a plan that expired reviews the release afresh, asking again while space is still short', async () => {
  let plans = 0
  const low = () =>
    preflight({ plan_id: `plan-${++plans}`, disk_space: [disk({ free_bytes: 100, sufficient: false })] })
  const world = memoryWorld({ review: low })
  const { card, row } = await openCard(config('torrent_only'), [show], world)
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  const held = row(0).prompt!
  assert.equal(held.kind, 'low_space')

  world.setOutcome(() => ({ kind: 'expired', reason: 'This review has expired or was already used.' }))
  await card.dispatch({ type: 'confirm', prompt: held.id })
  assert.deepEqual(
    world.calls.send.map(call => call[0]),
    ['plan-1'],
    'Only the expired plan was submitted',
  )
  assert.equal(world.calls.preflight.length, 2, 'The release is reviewed afresh')
  const again = row(0).prompt
  assert.equal(again?.kind, 'low_space', 'Its acknowledgements are reset, so short space asks again')
  assert.notEqual(again?.id, held.id)
  assert.equal(row(0).failure, null)
  assert.equal(world.reloads(), 0, 'Nothing reached a client, so progress is not read again')

  world.setOutcome(() => ({ kind: 'sent', client: 'qbittorrent' }))
  await card.dispatch({ type: 'confirm', prompt: again.id })
  assert.deepEqual(
    world.calls.send.map(call => call[0]),
    ['plan-1', 'plan-2'],
    'Send anyway then sends the fresh plan',
  )
  assert.equal(world.calls.preflight.length, 2)
  assert.equal(world.reloads(), 1)
})

test('an expired plan reviewed afresh with enough space sends without asking', async () => {
  let plans = 0
  const world = memoryWorld({
    review: () =>
      preflight({
        plan_id: `plan-${++plans}`,
        disk_space: [plans === 1 ? disk({ free_bytes: 100, sufficient: false }) : disk()],
      }),
  })
  const { card, row } = await openCard(config('torrent_only'), [show], world)
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  let expire = true
  world.setOutcome(() =>
    expire ? ((expire = false), { kind: 'expired', reason: 'expired' }) : { kind: 'sent', client: 'qbittorrent' },
  )
  await card.dispatch({ type: 'confirm', prompt: row(0).prompt!.id })
  assert.deepEqual(
    world.calls.send.map(call => call[0]),
    ['plan-1', 'plan-2'],
  )
  assert.equal(row(0).prompt, null)
  assert.deepEqual(world.notes, [{ message: 'Sent S01 · Group A to qBittorrent · 4.9 KB free', tone: 'success' }])
  assert.equal(world.reloads(), 1)
})

test('a send a tracked download already covers names the client that has it and says nothing was sent', async () => {
  const world = memoryWorld({ review: () => preflight() })
  world.setOutcome(() => ({ kind: 'covered', client: 'sabnzbd' }))
  const { card, row } = await openCard(config('torrent_only'), [show], world)
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  assert.equal(row(0).prompt, null)
  assert.deepEqual(world.notes, [
    { message: 'S01 · Group A is already in SABnzbd. Nothing new was sent.', tone: 'info' },
  ])
})

test('progress is read again only after a send reached the client, not when it was blocked or held', async () => {
  const world = memoryWorld({
    review: () =>
      preflight({
        blocked: [{ key: 'show', release: 0, code: 'invalid', reason: 'Excluded by your release preferences' }],
      }),
  })
  const { card, row } = await openCard(config('torrent_only'), [show], world)
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  assert.equal(row(0).failure?.message, 'Excluded by your release preferences')
  assert.equal(world.reloads(), 0, 'A blocked send reaches no client')

  world.setReview(() => preflight({ disk_space: [disk({ free_bytes: 100, sufficient: false })] }))
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  const held = row(0).prompt!
  assert.equal(world.reloads(), 0, 'A send held for a decision reaches no client')
  await card.dispatch({ type: 'cancel', prompt: held.id })
  assert.equal(world.reloads(), 0, 'Nor does one cancelled before it was submitted')

  world.setReview(() => preflight())
  world.setOutcome(() => ({ kind: 'rejected', reason: 'qBittorrent refused it' }))
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  assert.equal(row(0).failure?.message, 'qBittorrent refused it')
  assert.equal(world.reloads(), 1, 'A submitted send that failed still reads progress again')

  world.setOutcome(() => ({ kind: 'sent', client: 'qbittorrent' }))
  await card.dispatch({ type: 'retry', ref: ref(0) })
  assert.equal(world.reloads(), 2, 'So does one that succeeded')

  const sends = world.calls.send.length
  world.setOutcome(() => ({ kind: 'expired', reason: 'This review has expired.' }))
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  assert.match(row(0).failure!.message, /expired/)
  assert.equal(world.calls.send.length, sends + 1, 'An expired plan is not sent again by itself')
  assert.equal(world.reloads(), 2, 'and reached no client')
})

test('a send the client never confirmed asks the person to check that client, and Try again repeats it', async () => {
  const world = memoryWorld({
    outcome: () => ({
      kind: 'acceptance_unknown',
      client: 'qbittorrent',
      reason: 'qBittorrent did not confirm acceptance.',
    }),
  })
  const { card, row } = await openCard(config('torrent_only'), [show], world)
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  assert.deepEqual(row(0).failure, {
    message: 'qBittorrent did not confirm acceptance. Check qBittorrent before retrying.',
    retryable: true,
  })
  assert.deepEqual(world.notes, [], 'Open details show the failure in the row, not as a notification')
  assert.equal(row(0).sending, null)
  assert.equal(row(0).locked, false)
  assert.equal(world.reloads(), 1, 'Progress is refreshed after every send')

  world.setOutcome(() => ({ kind: 'sent', client: 'qbittorrent' }))
  await card.dispatch({ type: 'retry', ref: ref(0) })
  assert.equal(row(0).failure, null, 'A retry clears the failure')
  assert.deepEqual(world.notes, [{ message: 'Sent S01 · Group A to qBittorrent · 4.9 KB free', tone: 'success' }])
})

test('a send still running when Details close settles, and its failure is a notification', async () => {
  const world = memoryWorld({
    review: () =>
      preflight({
        blocked: [{ key: 'show', release: 0, code: 'invalid', reason: 'Excluded by your release preferences' }],
      }),
  })
  const { card, row, close, reopen } = await openCard(config('torrent_only'), [show], world)
  const sent = card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  await close()
  await sent
  assert.deepEqual(world.notes, [
    { message: 'Could not send Show · S01 · Group A: Excluded by your release preferences', tone: 'error' },
  ])
  await reopen()
  assert.equal(row(0).failure?.message, 'Excluded by your release preferences')
  await card.dispatch({ type: 'dismiss', ref: ref(0) })
  assert.equal(row(0).failure, null)
})

test('the card waits on one decision at a time, and a newer one replaces it', async () => {
  const owned = (release: Release): Release => ({ ...release, ownership: 'verified' })
  const world = memoryWorld()
  const { card, row } = await openCard(
    config('torrent_only'),
    [season([owned(publicRelease), owned(secondBest)])],
    world,
  )
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  const first = row(0).prompt
  assert.equal(first?.kind, 'redownload')
  assert.equal(first?.kind === 'redownload' && first.what, 'whole release · 1000 B')
  await card.dispatch({ type: 'send', ref: ref(1), payload: { kind: 'season' } })
  assert.equal(row(0).prompt, null, 'Opening a prompt replaces the earlier one')
  assert.equal(row(1).prompt?.kind, 'redownload')
  assert.equal(
    await card.dispatch({ type: 'confirm', prompt: first.id }),
    false,
    'A replaced prompt cannot be answered',
  )
  await card.dispatch({ type: 'confirm', prompt: row(1).prompt!.id })
  assert.deepEqual(
    world.calls.preflight.map(call => call[0][0].release),
    [1],
  )
})

test('a prompt goes away once its question does: the release entered a client, or Details closed', async () => {
  const world = memoryWorld()
  const { card, row, close, reopen } = await openCard(
    config('torrent_only'),
    [season([{ ...publicRelease, ownership: 'verified' }])],
    world,
  )
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  assert.equal(row(0).prompt?.kind, 'redownload')
  world.setDownloads([progress()])
  assert.equal(row(0).prompt, null, 'A release that entered a client is not asked about again')

  world.setDownloads([])
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  assert.equal(row(0).prompt?.kind, 'redownload')
  await close()
  assert.equal(row(0).prompt, null, 'The view kept for the way out has no prompt')
  await reopen()
  assert.equal(row(0).prompt, null)
})

test('closing Details keeps the view it showed, without rebuilding it, and clears only the open prompt', async () => {
  const other = season([publicRelease], { key: 'other', title: 'Other' })
  const prompted = season([{ ...publicRelease, ownership: 'verified' }, secondBest])
  const { card, close } = await openCard(config('torrent_only'), [prompted, other])
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  const before = card.getSnapshot().details!
  assert.equal(before.seasons.show.rows[0].prompt?.kind, 'redownload')

  await close()
  const after = card.getSnapshot().details!
  assert.equal(after.seasons.other, before.seasons.other, 'A season without the prompt is the very view it was')
  assert.equal(after.seasons.show.rows[1], before.seasons.show.rows[1], 'Rows beside the prompt are kept as they were')
  assert.equal(after.seasons.show.rows[0].prompt, null, 'The prompt is gone from the view kept for the way out')
  assert.deepEqual(
    { ...after.seasons.show.rows[0], prompt: before.seasons.show.rows[0].prompt },
    before.seasons.show.rows[0],
    'The row that held the prompt is otherwise unchanged',
  )
})

test('Try again repeats the NZB that failed only while that NZB can still be chosen', async () => {
  const world = memoryWorld({
    outcome: () => ({ kind: 'rejected', reason: 'SABnzbd refused it' }),
    availability: everyRelease(selection => (selection.release === 1 ? searched(candidate('nzb-7')) : undefined)),
  })
  const { card, row } = await openCard(config('choose'), [show], world)
  await card.dispatch({ type: 'send', ref: ref(1), payload: { kind: 'nzb', nzb: 'nzb-7' } })
  await card.dispatch({ type: 'confirm', prompt: row(1).prompt!.id })
  assert.deepEqual(row(1).failure, { message: 'SABnzbd refused it', retryable: true })

  await card.dispatch({ type: 'retry', ref: ref(1) })
  assert.equal(world.calls.preflight.length, 2)
  assert.equal(world.calls.preflight.at(-1)![0][0].nzb, 'nzb-7', 'Try again sends the NZB, not the season')

  world.setAvailability(
    everyRelease(selection => (selection.release === 1 ? searched(candidate('nzb-7', { rejected: true })) : undefined)),
  )
  world.bumpRevision()
  await Promise.resolve()
  assert.equal(row(1).failure?.retryable, false, 'A rejected NZB cannot be sent again')
  assert.equal(await card.dispatch({ type: 'retry', ref: ref(1) }), false)
  assert.equal(world.calls.preflight.length, 2)
})

test('a closed card shows its downloads and asks nothing about Usenet until Details open', async () => {
  const world = memoryWorld({ downloads: [progress()], availability: everyRelease(usenetRow('available')) })
  const group = cardOf([show])
  const settings = config('choose')
  const card = createReleaseActions(world.ports, { group, config: settings })
  await card.dispatch({ type: 'sync', group, config: settings, detailsOpen: false })
  await card.dispatch({ type: 'season', key: 'show', open: true })
  assert.deepEqual(
    card.getSnapshot().downloads.active.map(entry => entry.record_id),
    ['r1'],
  )
  assert.equal(card.getSnapshot().details, null)
  assert.equal(world.calls.observed.length, 0)
  assert.equal(world.revisionListeners.size, 0)
  assert.equal(await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } }), false)

  await card.dispatch({ type: 'sync', group, config: settings, detailsOpen: true })
  assert.equal(world.calls.observed.length, 1)
  assert.deepEqual(
    world.calls.observed[0].selections.map(selection => selection.release),
    [0, 1],
  )
})

test('an open season is observed again when availability goes stale; closing Details stops it', async () => {
  const world = memoryWorld({ availability: everyRelease(usenetRow('available')) })
  world.holdObservations()
  const group = cardOf([show, season([publicRelease], { key: 'other', season: 2 })])
  const settings = config('choose')
  const card = createReleaseActions(world.ports, { group, config: settings })
  void card.dispatch({ type: 'sync', group, config: settings, detailsOpen: true })
  void card.dispatch({ type: 'season', key: 'show', open: true })
  void card.dispatch({ type: 'season', key: 'show', open: true })
  assert.equal(world.calls.observed.length, 1, 'Reporting an open season twice observes it once')
  assert.equal(card.getSnapshot().details?.seasons.show.rows[0].send.protocol, 'torrent')

  world.bumpRevision()
  assert.equal(world.calls.observed.length, 2, 'The open season is observed again; the collapsed one is not')
  assert.equal(world.calls.observed[0].signal.aborted, true, 'The stale observation stops')

  void card.dispatch({ type: 'usenet', ref: ref(1), work: 'search' })
  assert.deepEqual(world.calls.observed.at(-1)?.search, [{ key: 'show', release: 1 }])

  await card.dispatch({ type: 'sync', group, config: settings, detailsOpen: false })
  assert.ok(
    world.calls.observed.every(call => call.signal.aborted),
    'Closing Details stops every observation',
  )
  assert.equal(world.revisionListeners.size, 0)
})

test('switching seasons in Compare drops the old confirmation and stops observing that season', async () => {
  const world = memoryWorld({ availability: everyRelease(usenetRow('available')) })
  world.holdObservations()
  const owned = season([{ ...publicRelease, ownership: 'verified' }])
  const group = cardOf([owned, season([secondBest], { key: 'other', season: 2 })])
  const settings = config('choose')
  const card = createReleaseActions(world.ports, { group, config: settings })
  await card.dispatch({ type: 'sync', group, config: settings, detailsOpen: true })
  void card.dispatch({ type: 'season', key: owned.key, open: true })
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  const prompt = card.getSnapshot().details!.seasons[owned.key].rows[0].prompt
  assert.equal(prompt?.kind, 'redownload')
  await card.dispatch({ type: 'leave-season', key: owned.key })
  assert.equal(world.calls.observed[0].signal.aborted, true)
  void card.dispatch({ type: 'season', key: 'other', open: true })
  assert.equal(await card.dispatch({ type: 'confirm', prompt: prompt.id }), false)
  world.bumpRevision()
  assert.deepEqual(
    world.calls.observed.map(call => call.selections[0].key),
    [owned.key, 'other', 'other'],
  )
  card.dispose()
})

test('a download goes on when its season or title is left during the check, and says how it ended', async () => {
  for (const leave of ['season', 'title'] as const) {
    const world = memoryWorld()
    const { card } = await openCard(config('choose'), [season([publicRelease])], world)
    const send = card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
    if (leave === 'season') void card.dispatch({ type: 'leave-season', key: 'show' })
    else card.dispose()
    await send
    assert.equal(world.calls.send.length, 1, `Leaving the ${leave} does not drop the download`)
    assert.equal(world.notes.length, 1)
    assert.match(world.notes[0].message, /^Sent Show · S01 · Group A to qBittorrent/, 'The message names the title')
  }
})

test('a failure stays with its release when a scan changes the results, and is reported when its row is gone', async () => {
  const key = (group: string) => `sonarr:1:1:${group}`
  const before = season([publicRelease], { key: key('Group A') })
  const moved = season([secondBest, publicRelease], { key: key('Group B') })
  const replaced = season([secondBest], { key: key('Group A') })
  const settings = config('torrent_only')
  const failing = async (next: ResultItem, during: boolean) => {
    const world = memoryWorld({ outcome: () => ({ kind: 'rejected', reason: 'qBittorrent refused it' }) })
    const { card } = await openCard(settings, [before], world)
    const scanned = () => card.dispatch({ type: 'sync', group: cardOf([next]), config: settings, detailsOpen: true })
    const send = card.dispatch({ type: 'send', ref: { key: before.key, release: 0 }, payload: { kind: 'season' } })
    if (during) await scanned()
    await send
    if (!during) await scanned()
    const { rows } = card.getSnapshot().details!.seasons[next.key]
    return { shown: rows.map(row => row.failure?.message ?? null), notes: world.notes.length }
  }
  assert.deepEqual(await failing(moved, false), { shown: [null, 'qBittorrent refused it'], notes: 0 })
  assert.deepEqual(await failing(moved, true), { shown: [null, 'qBittorrent refused it'], notes: 1 })
  assert.deepEqual(await failing(replaced, true), { shown: [null], notes: 1 })
})

test('a download left during its check asks to be sent again when it needs a confirmation', async () => {
  const world = memoryWorld()
  world.setReview(() => preflight({ disk_space: [disk({ sufficient: false })] }))
  const { card, row } = await openCard(config('choose'), [season([publicRelease])], world)
  const send = card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'season' } })
  void card.dispatch({ type: 'leave-season', key: 'show' })
  await send
  assert.equal(world.calls.send.length, 0)
  assert.match(world.notes[0].message, /Could not send Show · S01 · Group A: there is not enough free space/)
  await card.dispatch({ type: 'season', key: 'show', open: true })
  assert.equal(row().failure?.retryable, true)
  await card.dispatch({ type: 'retry', ref: ref(0) })
  assert.equal(row().prompt?.kind, 'low_space', 'Back on the season, the same check asks for confirmation')
})

test('the protocol a row picked holds for both of its sends until availability changes', async () => {
  const world = memoryWorld({ availability: everyRelease(usenetRow('available')) })
  const { card, row } = await openCard(config('choose'), [season([publicRelease])], world)
  assert.equal(row().send.protocol, 'torrent')
  assert.equal(row().method?.torrent.checked, true)
  await card.dispatch({ type: 'pick', ref: ref(0), protocol: 'usenet' })
  assert.equal(row().send.protocol, 'usenet')
  assert.equal(row().destination, 'SABnzbd')
  world.bumpRevision()
  await Promise.resolve()
  assert.equal(row().send.protocol, 'torrent', 'A new availability revision forgets the pick')
})

test('picking a protocol rebuilds only the season of that row; every other season keeps its view', async () => {
  const world = memoryWorld({ availability: everyRelease(usenetRow('available')) })
  const other = season([publicRelease], { key: 'other', title: 'Other', season: 2 })
  const { card, row } = await openCard(config('choose'), [season([publicRelease]), other], world)
  const before = card.getSnapshot().details!

  await card.dispatch({ type: 'pick', ref: ref(0), protocol: 'usenet' })
  const after = card.getSnapshot().details!
  assert.equal(row().send.protocol, 'usenet')
  assert.notEqual(after.seasons.show, before.seasons.show, 'The picked season shows the pick')
  assert.equal(after.seasons.other, before.seasons.other, 'An untouched season is the very view it was')
})

test("a season's live Usenet answer rebuilds only that season; every other season keeps its view", async () => {
  const world = memoryWorld({ availability: everyRelease(usenetRow('available')) })
  const other = season([publicRelease], { key: 'other', title: 'Other', season: 2 })
  const { card, row } = await openCard(config('choose'), [season([publicRelease]), other], world)
  const before = card.getSnapshot().details!

  world.setAvailability(everyRelease(usenetRow('no_match')))
  await card.dispatch({ type: 'usenet', ref: ref(0), work: 'refresh' })
  const after = card.getSnapshot().details!
  assert.notEqual(row().usenet?.label, before.seasons.show.rows[0].usenet?.label, 'The refreshed season shows it')
  assert.equal(after.seasons.other, before.seasons.other, 'An untouched season is the very view it was')
})

test("a download's progress rebuilds only the season it belongs to; every other season keeps its view", async () => {
  const other = season([publicRelease], { key: 'other', title: 'Other', season: 2 })
  const otherDownload = progress({ record_id: 'r2', associations: [{ key: 'other', release: 0 }] })
  const world = memoryWorld({ downloads: [progress(), otherDownload] })
  const { card, row } = await openCard(config('torrent_only'), [season([publicRelease]), other], world)
  const before = card.getSnapshot().details!

  world.setDownloads([progress({ progress: 0.75, downloaded: 750 }), otherDownload])
  const after = card.getSnapshot().details!
  assert.equal(row().transfers[0].entry.downloaded, 750, 'The season of the download shows its progress')
  assert.equal(after.seasons.other, before.seasons.other, 'An untouched season is the very view it was')
})

test('pause, resume and remove go to the download client, one at a time', async () => {
  const world = memoryWorld({ downloads: [progress()] })
  const { card } = await openCard(config('torrent_only'), [show], world)
  const [entry] = card.getSnapshot().downloads.active
  const pausing = card.dispatch({ type: 'pause', entry })
  assert.equal(card.getSnapshot().downloads.busy, 'r1')
  assert.equal(await card.dispatch({ type: 'resume', entry }), false, 'A second control waits for the first')
  assert.equal(await pausing, true)
  assert.deepEqual(world.calls.controls, [['r1', 'pause', false]])

  await card.dispatch({ type: 'ask-remove', entry })
  assert.deepEqual(world.removals, [entry], 'The card confirms a removal first')
  await card.dispatch({ type: 'remove', entry, deleteFiles: true })
  assert.deepEqual(world.notes.at(-1), { message: 'Download and files removed from qBittorrent', tone: 'success' })

  const forgotten = { ...entry, capabilities: { ...entry.capabilities, stop_tracking: true as const } }
  await card.dispatch({ type: 'remove', entry: forgotten, deleteFiles: true })
  assert.deepEqual(world.calls.controls.at(-1), ['r1', 'stop_tracking', false])
  assert.deepEqual(world.notes.at(-1), {
    message: 'Download no longer tracked; qBittorrent was not changed',
    tone: 'success',
  })

  world.failControls('Client offline')
  await assert.rejects(card.dispatch({ type: 'remove', entry, deleteFiles: false }), {
    message: 'Could not remove this download. Please retry or open qBittorrent to manage it.',
  })
  assert.deepEqual(world.notes.at(-1), { message: 'Could not remove the download: Client offline', tone: 'error' })
})

test("a download's progress reaches only the card it belongs to; every other card keeps the snapshot it had", async () => {
  const other = season([publicRelease], { key: 'other', title: 'Other' })
  const otherDownload = progress({ record_id: 'r2', associations: [{ key: 'other', release: 0 }], progress: 1 })
  const world = memoryWorld({ downloads: [progress(), otherDownload] })
  const settings = config('torrent_only')
  const cardFor = async (seasons: ResultItem[]) => {
    const group = cardOf(seasons)
    const card = createReleaseActions(world.ports, { group, config: settings })
    await card.dispatch({ type: 'sync', group, config: settings, detailsOpen: false })
    const renders = { count: 0 }
    card.subscribe(() => {
      renders.count++
    })
    return { card, renders }
  }
  const tied = await cardFor([show])
  const unrelated = await cardFor([other])
  const tiedBefore = tied.card.getSnapshot()
  const unrelatedBefore = unrelated.card.getSnapshot()

  world.setDownloads([progress({ progress: 0.75, downloaded: 750 }), otherDownload])

  assert.equal(unrelated.card.getSnapshot(), unrelatedBefore, 'An unrelated card keeps the very same snapshot')
  assert.equal(unrelated.renders.count, 0, 'An unrelated card is not told anything changed')
  assert.ok(tied.renders.count > 0, 'The card of the download is told about its progress')
  assert.notEqual(tied.card.getSnapshot(), tiedBefore)
  assert.equal(tied.card.getSnapshot().downloads.active[0].downloaded, 750, 'The card shows live progress')
})

const GiB = 1024 ** 3
const splitFiles = [1, 2, 3, 4, 5, 6].map(number => ({
  name: `Bleach - ${String(number).padStart(3, '0')}.mkv`,
  length: GiB,
}))
const splitRelease = (held: number[] = []): Release => ({
  ...publicRelease,
  size: 2 * GiB,
  selected_files: [splitFiles[2].name, splitFiles[3].name],
  torrent_files: [{ hash: 'a'.repeat(40), files: splitFiles }],
  whole_release: { seasons: [1, 2, 3], held },
})
const splitSeason = (release: Release) => season([release], { season: 2, split_seasons: [1, 2, 3] })

test('a split season offers the whole release beside its own files', async () => {
  const { row } = await openCard(config('torrent_only'), [splitSeason(splitRelease())])
  assert.deepEqual(wholeOf(row()), {
    protocol: 'torrent',
    label: 'Download whole release',
    enabled: true,
    reason: 'Send the whole release, Seasons 1–3, to qBittorrent (category: anime)',
    facts: 'Eps 1–6 · 6 files · 6.0 GB · Seasons 1–3 · to qBittorrent',
  })
  assert.equal(row().send.label, 'Download 2 files')
  assert.equal((await openCard(config('torrent_only'), [season([splitRelease()])])).row().whole, null)
  const alone = splitSeason({ ...splitRelease(), whole_release: undefined })
  assert.equal((await openCard(config('torrent_only'), [alone])).row().whole, null)
})

test('a whole release that labels its files with several seasons gives the number of episodes, not a range', async () => {
  const files = [1, 2].flatMap(label =>
    [1, 2, 3].map(episode => ({ name: `Fairy Tail - S0${label}E0${episode}.mkv`, length: GiB })),
  )
  const release: Release = {
    ...splitRelease(),
    selected_files: files.slice(3).map(file => file.name),
    torrent_files: [{ hash: 'a'.repeat(40), files }],
    whole_release: { seasons: [1, 2], held: [] },
  }
  const { row } = await openCard(config('torrent_only'), [season([release], { season: 2, split_seasons: [1, 2] })])
  assert.equal(wholeOf(row())?.facts, '6 episodes · 6 files · 6.0 GB · Seasons 1–2 · to qBittorrent')
  assert.equal(row().send.facts, '3 selected files · Eps 1–3 · to qBittorrent', "the season's own files keep a range")
})

test('the whole release reads as a re-download only when every season it covers holds it, and then asks first', async () => {
  const some = (await openCard(config('torrent_only'), [splitSeason(splitRelease([1, 2]))])).row().whole
  assert.equal(some?.label, 'Download whole release')
  assert.equal(
    some?.facts,
    'Eps 1–6 · 6 files · 6.0 GB · Seasons 1–3 · Seasons 1–2 already hold this release and will be downloaded again · to qBittorrent',
  )
  const world = memoryWorld()
  const { card, row } = await openCard(config('torrent_only'), [splitSeason(splitRelease([1, 2, 3]))], world)
  assert.equal(row().whole?.label, 'Re-download whole release')
  assert.equal(row().whole?.enabled, true)
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'whole' } })
  const prompt = row().prompt
  assert.deepEqual(prompt?.kind === 'whole' && prompt.destination, 'qBittorrent')
  assert.equal(world.calls.preflight.length, 0)
  await card.dispatch({ type: 'confirm', prompt: prompt!.id })
  assert.equal(world.calls.preflight[0][0][0].whole_release, true)
})

test('the whole release shows its own download state, not a season-only one', async () => {
  const world = memoryWorld({ downloads: [progress({ title: 'Bleach', season: 2 })] })
  const { row } = await openCard(config('torrent_only'), [splitSeason(splitRelease())], world)
  assert.equal(row().whole?.label, 'Downloading')
  assert.equal(row().whole?.enabled, false)
  world.setDownloads([progress({ title: 'Bleach', season: 2, scope: [splitFiles[2].name, splitFiles[3].name] })])
  assert.equal(row().whole?.label, 'Download whole release')
  assert.equal(row().whole?.enabled, true)
})

test('the whole release goes to Usenet as one NZB, which a season alone cannot', async () => {
  const availability = everyRelease(
    usenetRow('available', {
      hashes: [{ hash: 'a'.repeat(40), state: 'available', provider: 'animetosho', total_bytes: 7 * GiB }],
    }),
  )
  const { row: split } = await openCard(
    config('usenet_only'),
    [splitSeason(splitRelease())],
    memoryWorld({ availability }),
  )
  assert.deepEqual(wholeOf(split()), {
    protocol: 'usenet',
    label: 'Download whole release on Usenet',
    enabled: true,
    reason: 'Send the whole release, Seasons 1–3, to SABnzbd (category: sonarr-anime)',
    facts: '~7.0 GB · Seasons 1–3 · to SABnzbd',
  })
  assert.equal(split().send.enabled, false)
  assert.equal(split().send.label, 'Season alone not on Usenet', 'The label names the constraint, not a dead end')
  assert.equal(split().send.reason, sendRouteWording('split_season'))
  const ordinary = await openCard(config('usenet_only'), [season([splitRelease()])], memoryWorld({ availability }))
  assert.equal(ordinary.row().send.label, 'Download on Usenet')
})

test('a whole-release send asks for the whole release, also when it is sent anyway', async () => {
  const world = memoryWorld({ review: () => preflight({ disk_space: [disk({ free_bytes: 100, sufficient: false })] }) })
  const result = splitSeason(splitRelease())
  const { card, row } = await openCard(config('torrent_only'), [result], world)
  await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'whole' } })
  assert.equal(row().prompt?.kind, 'low_space')
  await card.dispatch({ type: 'confirm', prompt: row().prompt!.id })
  const asked = {
    key: 'show',
    release: 0,
    identity: releaseIdentity(result.releases[0]),
    protocol: 'torrent',
    whole_release: true,
  }
  assert.deepEqual(
    world.calls.preflight.map(call => call[0]),
    [[asked]],
  )
  assert.deepEqual(world.calls.send, [['plan-1', 'torrent', { whole_source: true, disk_space: true }]])
})

test('an unproven NZB is sent as the whole release where Usenet cannot fetch the row alone, or not offered', async () => {
  const narrowed = (scope: 'narrowed' | 'inseparable'): Release => ({
    ...privateRelease,
    selected_files: ['Show - 01.mkv'],
    episode_selection: { covered: [1, 2], held: [2], target: [1], wanted: [1], scope },
  })
  const split: Release = { ...privateRelease, whole_release: { seasons: [1, 2], held: [] } }
  const inSplitSeason = { split_seasons: [1, 2] }
  const cases: { result: ResultItem; whole: boolean }[] = [
    { result: season([split], inSplitSeason), whole: true },
    { result: season([narrowed('narrowed')]), whole: true },
    { result: season([privateRelease]), whole: false },
  ]
  for (const { result, whole } of cases) {
    const world = memoryWorld({ availability: everyRelease(searched(candidate('nzb-7'))) })
    const { card, row } = await openCard(config('choose'), [result], world)
    const { sendable, whole: asWhole, intro } = row().usenet!.candidates!
    assert.deepEqual([sendable, asWhole], [true, whole])
    assert.match(intro, /you can still download it/)
    await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'nzb', nzb: 'nzb-7' } })
    await card.dispatch({ type: 'confirm', prompt: row().prompt!.id })
    const [[[asked]]] = world.calls.preflight
    assert.deepEqual([asked.nzb, asked.whole_release], ['nzb-7', whole || undefined])
  }

  const world = memoryWorld({ availability: everyRelease(searched(candidate('nzb-7'))) })
  const { card, row } = await openCard(config('choose'), [season([narrowed('narrowed')], inSplitSeason)], world)
  assert.deepEqual(
    { ...row().usenet!.candidates!, uploads: [] },
    {
      intro: `Found but not proven. ${sendRouteWording('episode_selection')}.`,
      ready: true,
      sendable: false,
      whole: false,
      refused: sendRouteWording('episode_selection'),
      uploads: [],
      choice: null,
    },
  )
  assert.equal(await card.dispatch({ type: 'send', ref: ref(0), payload: { kind: 'nzb', nzb: 'nzb-7' } }), false)
})

const misfitRelease: Release = {
  ...publicRelease,
  releaseGroup: 'NAN0',
  excluded_by:
    "Doesn't fit your episode order: NAN0 numbers Season 2 as 30 episodes, but your series uses DVD order, which has 13. Sonarr would import its files onto the wrong episodes.",
  excluded_kind: 'episode_order',
  episode_misfit: { release_episodes: 30, series_episodes: 13, episode_order: 'dvd' },
}

test('a release excluded for its episode order offers no torrent or Usenet download and is never recommended', async () => {
  const settings = config('choose')
  const sendRoutes = browserSendRoutes(settings)
  const result = season([misfitRelease], { season: 2 })
  assert.equal(sendRoutes.usenetSearchable(misfitRelease), false)
  const world = memoryWorld({ availability: everyRelease(usenetRow('available')) })
  const { card, row: misfit } = await openCard(settings, [result], world)
  assert.equal(world.calls.observed[0].selections.length, 0, 'Its Usenet availability is never asked')
  for (const chosen of ['torrent', 'usenet'] as const) {
    const sendRoute = sendRoutes.release(result, misfitRelease, usenetRow('available'), chosen)
    assert.equal(sendRoute.torrent.open, false)
    assert.equal(sendRoute.usenet.sendable, false)
    assert.equal(sendRoute.usenet.pending, false)
    await card.dispatch({ type: 'pick', ref: ref(0), protocol: chosen })
    assert.equal(misfit().send.enabled, false)
    assert.equal(misfit().recommended, false)
    assert.equal(misfit().send.reason, misfitRelease.excluded_by)
    assert.equal(misfit().decision, 'forbidden')
    assert.equal(misfit().method, null, 'No download method is offered')
    assert.equal(misfit().files, null, 'No files to download are listed')
  }
})

test('the episode-order warning names the series’ episode order when Sonarr reported one, and only counts otherwise', async () => {
  const exclusion = async (release: Release) =>
    (await openCard(config('torrent_only'), [season([release], { season: 2 })])).row().exclusion
  assert.deepEqual(await exclusion(misfitRelease), {
    title: "Doesn't fit your episode order",
    detail:
      'NAN0 numbers Season 2 as 30 episodes, but your series uses DVD order, which has 13. Sonarr would import its files onto the wrong episodes.',
    downloadable: false,
  })
  const v3: Release = {
    ...misfitRelease,
    releaseGroup: 'GetItTwisted',
    episode_misfit: { release_episodes: 13, series_episodes: 30 },
  }
  assert.equal(
    (await exclusion(v3))?.detail,
    'GetItTwisted numbers Season 2 as 13 episodes, but your series has 30. Sonarr would import its files onto the wrong episodes.',
  )
})

test('a release the preferences exclude still offers its single download, but is not recommended', async () => {
  const excluded: Release = { ...publicRelease, excluded_by: 'Ignored release group', excluded_kind: 'preferences' }
  const { row } = await openCard(config('torrent_only'), [season([excluded])])
  assert.equal(row().send.enabled, true)
  assert.equal(row().recommended, false)
  assert.deepEqual(row().exclusion, {
    title: 'Excluded by your release preferences: Ignored release group.',
    detail: 'The upgrade plan skips it.',
    downloadable: true,
  })
  const older: Release = { ...publicRelease, excluded_by: 'Ignored tracker' }
  assert.equal(
    (await openCard(config('torrent_only'), [season([older])])).row().exclusion?.title,
    'Excluded by your release preferences: Ignored tracker.',
  )
})

const withSpecial: Release = {
  ...publicRelease,
  bundled_specials: [{ episode: 1, title: 'Recap', file: 'Show - 01.mkv' }],
}

test("Release details show a release and its send at once, and its files once the title's manifest arrives", async () => {
  const world = memoryWorld({ files: 'hold' })
  const { row } = await openCard(config('torrent_only'), [season([withSpecial])], world)
  assert.deepEqual(world.calls.filesLoaded, ['Sonarr:show'], 'Opening Details asks for the title manifest')
  assert.equal(row().send.label, 'Download release')
  assert.equal(row().send.enabled, true)
  assert.equal(row().sizes.download, '1000 B')
  assert.deepEqual(row().files, { state: 'loading' }, 'Only the file inspection waits')
  assert.equal(row().send.facts, 'Whole release · to qBittorrent', 'No episode range is claimed before the files')
  assert.equal(row().bundledSpecials, null)

  world.answerHeldFiles()
  assert.deepEqual(row().files, {
    state: 'ready',
    selected: false,
    exact: true,
    bytes: 1000,
    approximateBytes: 1000,
    count: 1,
    allNamed: true,
    files: [{ name: 'Show - 01.mkv', size: 1000 }],
    fullRelease: false,
  })
  assert.equal(row().send.facts, 'Whole release · Ep 1 · to qBittorrent')
  assert.equal(row().bundledSpecials, 'Includes the special S00E01 Recap, counted in the download size.')
})

test('a manifest that failed shows the error in the file inspection only, and Retry asks again', async () => {
  const world = memoryWorld({ files: 'fail' })
  const { row, card } = await openCard(config('torrent_only'), [season([publicRelease])], world)
  assert.deepEqual(row().files, { state: 'failed', error: 'Manifest unavailable' })
  assert.equal(row().send.enabled, true, 'The release can still be sent')

  world.setFilesMode('answer')
  assert.equal(await card.dispatch({ type: 'files', work: 'retry' }), true)
  assert.deepEqual(world.calls.filesRetried, ['Sonarr:show'])
  assert.equal(row().files?.state, 'ready')
  assert.equal(await card.dispatch({ type: 'files', work: 'retry' }), false, 'Nothing failed is left to retry')
})

test('Release details take the file list, episodes, specials and transfer names from the manifest', async () => {
  const shown = season([withSpecial])
  const manifestRelease: Release = {
    ...withSpecial,
    bundled_specials: [{ episode: 2, title: 'Picture Drama', file: 'Show - 02.mkv' }],
    torrent_files: [
      {
        hash: 'a'.repeat(40),
        files: [
          { name: 'Show - 02.mkv', length: 600 },
          { name: 'Show - 03.mkv', length: 400 },
        ],
      },
    ],
  }
  const singleFile: Release = {
    ...manifestRelease,
    torrent_files: [{ hash: 'a'.repeat(40), files: [{ name: 'Show - 02.mkv', length: 700 }] }],
  }
  const world = memoryWorld({
    files: 'hold',
    downloads: [
      progress({ record_id: 'r1', title: '', total_size: 0 }),
      progress({ record_id: 'r2', title: '', total_size: 0 }),
    ],
  })
  world.serve([season([singleFile])])
  const { row } = await openCard(config('torrent_only'), [shown], world)
  assert.equal(row().transfers[0].name, null, 'A transfer is not named from the library results')
  assert.deepEqual([row().overall?.total, row().overall?.unknown], [2000, 0])
  world.answerHeldFiles()
  assert.equal(row().files, null)
  assert.equal(row().transfers[0].name?.label, 'Show - 02.mkv')
  assert.equal(row().overall?.total, 1400, "The transfers' sizes come from the manifest's file list")
  assert.equal(row().bundledSpecials, 'Includes the special S00E02 Picture Drama, counted in the download size.')

  const idle = memoryWorld({ files: 'hold' })
  idle.serve([season([manifestRelease])])
  const details = await openCard(config('torrent_only'), [shown], idle)
  idle.answerHeldFiles()
  assert.deepEqual(details.row().files?.state === 'ready' && details.row().files, {
    state: 'ready',
    selected: false,
    exact: true,
    bytes: 1000,
    approximateBytes: 1000,
    count: 2,
    allNamed: true,
    files: [
      { name: 'Show - 02.mkv', size: 600 },
      { name: 'Show - 03.mkv', size: 400 },
    ],
    fullRelease: false,
  })
  assert.equal(details.row().send.facts, 'Whole release · Eps 2–3 · to qBittorrent')
})

test("a transfer's name waits for the manifest with the other file details, rather than changing when it lands", async () => {
  const world = memoryWorld({
    files: 'hold',
    downloads: [progress({ title: 'Show Batch [Group A]' })],
  })
  const { row } = await openCard(config('torrent_only'), [season([publicRelease])], world)
  assert.equal(row().transfers[0].name, null, 'The client’s name is not shown while the manifest may name the file')
  world.answerHeldFiles()
  assert.deepEqual(row().transfers[0].name, { label: 'Show - 01.mkv', path: 'Show - 01.mkv' })

  const selected: Release = {
    ...publicRelease,
    selected_files: ['Show - 01.mkv'],
    torrent_files: [
      {
        hash: 'a'.repeat(40),
        files: [
          { name: 'Show - 01.mkv', length: 1000 },
          { name: 'Show - 02.mkv', length: 1000 },
        ],
      },
    ],
  }
  const scoped = memoryWorld({ files: 'hold', downloads: [progress({ scope: ['Show - 01.mkv'] })] })
  const opened = await openCard(config('torrent_only'), [season([selected])], scoped)
  assert.deepEqual(opened.row().transfers[0].name, { label: 'Show - 01.mkv', path: 'Show - 01.mkv' })
})

test('a manifest about other releases than the results shown is not applied to them', async () => {
  const world = memoryWorld({ files: 'hold' })
  const shown = season([publicRelease])
  const { row } = await openCard(config('torrent_only'), [shown], world)
  const other = titleFiles([season([{ ...publicRelease, info_hashes: ['f'.repeat(40)] }])], 'Sonarr:show')!
  world.deliverFiles('Sonarr:show', other)
  assert.deepEqual(row().files, { state: 'loading' }, 'The files wait for the results of that revision')
  world.deliverFiles('Sonarr:show', titleFiles([shown], 'Sonarr:show')!)
  assert.equal(row().files?.state, 'ready')
})

test('a closed card asks for no manifest; Details ask once for each title they show', async () => {
  const world = memoryWorld()
  const seasons = [season([publicRelease]), season([publicRelease], { key: 'other', library_key: 'Sonarr:other' })]
  const group = cardOf(seasons)
  world.serve(seasons)
  const card = createReleaseActions(world.ports, { group, config: config('torrent_only') })
  await card.dispatch({ type: 'sync', group, config: config('torrent_only'), detailsOpen: false })
  assert.deepEqual(world.calls.filesLoaded, [])
  await card.dispatch({ type: 'sync', group, config: config('torrent_only'), detailsOpen: true })
  assert.deepEqual(world.calls.filesLoaded, ['Sonarr:show', 'Sonarr:other'])
  assert.equal(card.getSnapshot().details!.seasons.other.rows[0].files?.state, 'ready')
})

test('a manifest arriving rebuilds only the seasons of its title', async () => {
  const world = memoryWorld({ files: 'hold' })
  const seasons = [season([publicRelease]), season([publicRelease], { key: 'other', library_key: 'Sonarr:other' })]
  const { card } = await openCard(config('torrent_only'), seasons, world)
  const before = card.getSnapshot().details!.seasons
  world.deliverFiles('Sonarr:other', titleFiles(seasons, 'Sonarr:other')!)
  const after = card.getSnapshot().details!.seasons
  assert.equal(after.show, before.show, 'The other title keeps its view')
  assert.notEqual(after.other, before.other)
})

test('the files, size and episodes of selected files and of a whole release', async () => {
  const { row } = await openCard(config('torrent_only'), [splitSeason(splitRelease())], memoryWorld())
  assert.deepEqual(row().files, {
    state: 'ready',
    selected: true,
    exact: true,
    bytes: 2 * GiB,
    approximateBytes: null,
    count: 2,
    allNamed: true,
    files: [
      { name: splitFiles[2].name, size: GiB },
      { name: splitFiles[3].name, size: GiB },
    ],
    fullRelease: false,
  })
  assert.equal(row().send.facts, '2 selected files · Eps 3–4 · to qBittorrent')
  assert.equal(wholeOf(row())?.facts, 'Eps 1–6 · 6 files · 6.0 GB · Seasons 1–3 · to qBittorrent')
  const batch: Release = {
    ...publicRelease,
    size: 2 * GiB,
    torrent_files: [{ hash: 'a'.repeat(40), files: splitFiles.slice(0, 2) }],
  }
  const whole = (await openCard(config('torrent_only'), [splitSeason(batch)], memoryWorld())).row()
  assert.equal(whole.send.facts, 'Whole release · Eps 1–2 · to qBittorrent')
  assert.deepEqual(
    whole.files?.state === 'ready' && whole.files.files,
    splitFiles.slice(0, 2).map(file => ({ name: file.name, size: GiB })),
  )
})

test("a season's own send and its whole release read their sizes and counts before the manifest arrives", async () => {
  const world = memoryWorld({ files: 'hold' })
  const { row } = await openCard(config('torrent_only'), [splitSeason(splitRelease())], world)
  assert.equal(row().send.label, 'Download 2 files')
  assert.equal(row().send.facts, '2 selected files · to qBittorrent')
  assert.deepEqual(row().files, { state: 'loading' })
  assert.equal(wholeOf(row())?.facts, '6 files · 6.0 GB · Seasons 1–3 · to qBittorrent')
})

test('files listed under one path count once', async () => {
  const twice: Release = {
    ...splitRelease(),
    torrent_files: [
      { hash: 'a'.repeat(40), files: splitFiles },
      { hash: 'a'.repeat(40), files: splitFiles },
    ],
  }
  const { row } = await openCard(config('torrent_only'), [splitSeason(twice)])
  assert.match(wholeOf(row())!.facts, /^Eps 1–6 · 6 files · /)
})

test('a private-tracker release reads its sizes and counts from its sources', async () => {
  const sources = [1, 2, 3, 4].map(number => ({ name: `Show - 0${number}.mkv`, length: 100 * number }))
  const scoped: Release = {
    ...privateRelease,
    selected_files: [sources[1].name, sources[2].name],
    private_sources: [{ id: 'files:' + 'b'.repeat(40), files: sources }],
  }
  const prowlarr = {
    ...config('torrent_only', PROWLARR_ON),
    prowlarr_coverage: { trackers: ['AB'], usenet: false },
  }
  const read = async (release: Release) => {
    const { files, send } = (await openCard(prowlarr, [season([release])])).row()
    return files?.state === 'ready' && [send.label, files.bytes, files.count, files.files.map(file => file.name)]
  }
  assert.deepEqual(await read(scoped), ['Download 2 files', 500, 2, scoped.selected_files])
  assert.deepEqual(await read({ ...scoped, selected_files: undefined }), [
    'Download release',
    1000,
    4,
    sources.map(file => file.name),
  ])
})

test("a download of several transfers expects each torrent's size from its summary until the client knows it", async () => {
  const one: Release = { ...splitRelease(), selected_files: [splitFiles[2].name] }
  const world = memoryWorld({
    downloads: [
      progress({ record_id: 'r1', downloaded: 0, total_size: 0, title: '' }),
      progress({ record_id: 'r2', downloaded: 0, total_size: 0, title: '', scope: [splitFiles[2].name] }),
    ],
  })
  const { row } = await openCard(config('torrent_only'), [splitSeason(one)], world)
  assert.equal(row().overall?.total, 7 * GiB)
})

test("a transfer that also fetches other seasons' files is unknown, not undercounted, until the manifest or client knows its size", async () => {
  const world = memoryWorld({
    files: 'hold',
    downloads: [
      progress({ record_id: 'r1', downloaded: 0, total_size: 0, title: '', scope: [splitFiles[2].name] }),
      progress({
        record_id: 'r2',
        downloaded: 0,
        total_size: 0,
        title: '',
        scope: [splitFiles[2].name, splitFiles[4].name],
      }),
    ],
  })
  const one: Release = { ...splitRelease(), selected_files: [splitFiles[2].name] }
  const { row } = await openCard(config('torrent_only'), [splitSeason(one)], world)
  assert.deepEqual([row().overall?.total, row().overall?.unknown], [GiB, 1])
  world.answerHeldFiles()
  assert.deepEqual([row().overall?.total, row().overall?.unknown], [3 * GiB, 0])
})

const twoParts = (fields: SeasonFields = {}, parts?: SeasonFields['parts']) =>
  seasonResult({
    ...season([
      { ...publicRelease, part: 'Cour 1', ownership: 'verified' },
      { ...publicRelease, releaseGroup: 'Group C', part: 'Cour 2' },
    ]),
    have: ['Group A'],
    precise_part_ownership: true,
    parts: parts ?? [
      { key: 'Cour 1', settled: true, holders: ['Group A'], url: 'https://releases.moe/1/' },
      { key: 'Cour 2', url: 'https://releases.moe/2/' },
    ],
    ...fields,
  })

const summariesOf = (seasons: ResultItem[]) =>
  createReleaseActions(memoryWorld().ports, { group: cardOf(seasons), config: config('torrent_only') }).getSnapshot()
    .seasons

test("a closed card reads each season's chip from its parts: one segment per part SeaDex lists releases for", () => {
  const { show } = summariesOf([twoParts()])
  assert.equal(show.badge.label, 'S01')
  assert.deepEqual(show.badge.segments, [
    { kind: 'best', label: 'Best owned' },
    { kind: 'upgrade', label: 'Upgrade available' },
  ])
  assert.equal(show.badge.title, 'Cour 1: Best owned; Cour 2: Upgrade available')

  const single = summariesOf([seasonResult(season([publicRelease]))]).show
  assert.deepEqual(single.badge.segments, [{ kind: 'upgrade', label: 'Upgrade available' }])
  assert.equal(single.badge.title, 'Upgrade available', 'A season of one part says its reading alone')

  const unlisted = summariesOf([
    seasonResult({ ...season([]), status: 'uncovered', parts: [{ outcome: 'not_listed' }] }),
  ])
  assert.deepEqual(
    unlisted.show.badge.segments,
    [{ kind: 'missing', label: 'Not on SeaDex' }],
    'No listed part: the season reads as one',
  )
})

test("an ignored season's chip reads Ignored where it would read Upgrade available", () => {
  const ignoredCour = summariesOf([
    twoParts({}, [
      { key: 'Cour 1', settled: true, holders: ['Group A'] },
      { key: 'Cour 2', ignored: true },
    ]),
  ]).show
  assert.deepEqual(ignoredCour.badge.segments, [
    { kind: 'best', label: 'Best owned' },
    { kind: 'ignored', label: 'Ignored' },
  ])
  assert.equal(ignoredCour.badge.title, 'Cour 1: Best owned; Cour 2: Ignored')

  const ignoredSeason = summariesOf([
    seasonResult({ ...season([publicRelease]), excluded: true, parts: [{ ignored: true }] }),
  ]).show
  assert.deepEqual(ignoredSeason.badge.segments, [{ kind: 'ignored', label: 'Ignored' }])
})

test('Release details still say a better release exists for an ignored season or part', () => {
  const ignoredUpgrade = { kind: 'ignored', label: 'Upgrade available · ignored' }
  const ignoredSeason = summariesOf([
    seasonResult({ ...season([publicRelease]), excluded: true, parts: [{ ignored: true }] }),
  ]).show
  assert.deepEqual(ignoredSeason.reading, ignoredUpgrade)

  const ignoredCour = summariesOf([
    twoParts({}, [
      { key: 'Cour 1', holders: ['Other'] },
      { key: 'Cour 2', ignored: true },
    ]),
  ]).show
  assert.deepEqual(ignoredCour.reading, { kind: 'upgrade', label: 'Upgrade available' }, 'Cour 1 is still wanted')
  assert.deepEqual(
    ignoredCour.namedParts.map(({ name, reading, needsAction }) => [name, reading, needsAction]),
    [
      ['Cour 1', { kind: 'upgrade', label: 'Upgrade available' }, true],
      ['Cour 2', ignoredUpgrade, false],
    ],
    'Review upgrade opens only the cour still wanted',
  )
})

test('an ignored upgrade only a private tracker has still says it is sent by hand', async () => {
  const manualOnly = async (fields: SeasonFields) => {
    const { card } = await openCard(config('torrent_only'), [seasonResult({ ...season([privateRelease]), ...fields })])
    return card.getSnapshot().details!.seasons.show.manualOnly.season
  }
  assert.equal(await manualOnly({}), true)
  assert.equal(await manualOnly({ excluded: true, parts: [{ ignored: true }] }), true)
})

test("an open season's view carries its summary: its own reading and each part's, with the files found of it", async () => {
  const { card } = await openCard(config('torrent_only'), [twoParts()])
  const { summary } = card.getSnapshot().details!.seasons.show
  assert.equal(summary, card.getSnapshot().seasons.show, 'The view and the badge read the same summary')
  assert.equal(summary.name, 'Season 1')
  assert.deepEqual(summary.reading, { kind: 'upgrade', label: 'Upgrade available' })
  assert.equal(summary.split, true)
  assert.equal(summary.ownedByPart, true)
  assert.deepEqual(
    summary.namedParts.map(part => [part.name, part.reading.label, part.needsAction, part.holders]),
    [
      ['Cour 1', 'Best owned', false, ['Group A']],
      ['Cour 2', 'Upgrade available', true, []],
    ],
  )
  assert.deepEqual(
    summary.namedParts.map(part => part.releases.map(({ index }) => index)),
    [[0], [1]],
  )
  assert.deepEqual(summary.releases, [], 'A split season has no releases of its own')

  const single = (await openCard(config('torrent_only'), [seasonResult(season([publicRelease]))])).card.getSnapshot()
    .details!.seasons.show.summary
  assert.equal(single.split, false)
  assert.deepEqual(single.namedParts, [])
  assert.deepEqual(
    single.releases.map(({ index }) => index),
    [0],
  )

  const review = summariesOf([season([publicRelease], { match_status: 'unmatched' })]).show
  assert.deepEqual(review.reading, { kind: 'review', label: 'Match needs review' })
})

describe('a season or part SeaDex offers nothing says why', () => {
  const PREFERENCES_PART =
    'SeaDex lists releases for this cour, but your release preferences exclude all of them. Each release below says why.'
  const PREFERENCES_SEASON =
    'SeaDex lists releases for this season, but your release preferences exclude all of them. Each release below says why.'
  const PRIVATE_SEASON =
    'SeaDex lists releases for this season only on private trackers, which are turned off in Release preferences.'
  const cases: { outcome: PartOutcome; part: string; season: string; splitPart?: string }[] = [
    { outcome: 'not_listed', part: 'Not listed on SeaDex', season: 'Not listed on seadex.moe.' },
    {
      outcome: 'no_releases',
      part: 'No releases available on SeaDex',
      season: 'This season has no releases on SeaDex.',
    },
    {
      outcome: 'none_in_scope',
      part: 'This cour has no releases on SeaDex.',
      season: 'This season has no releases on SeaDex.',
      splitPart: 'No releases available on SeaDex',
    },
    { outcome: 'private_only', part: 'No release on a public tracker', season: PRIVATE_SEASON },
    { outcome: 'outside_preferences', part: PREFERENCES_PART, season: PREFERENCES_SEASON },
  ]
  const unlistedPart = (outcome: PartOutcome, fields: SeasonFields = {}) =>
    seasonResult({
      ...season([{ ...publicRelease, part: 'Cour 1' }]),
      status: 'partial',
      parts: [{ key: 'Cour 1' }, { key: 'Cour 2', outcome }],
      ...fields,
    })
  const unlistedSeason = (outcome: PartOutcome, fields: SeasonFields = {}) =>
    seasonResult({ ...season([]), status: 'uncovered', parts: [{ outcome }], ...fields })

  for (const { outcome, part, season: whole, splitPart = part } of cases)
    test(`${outcome}, of a part and of a season without parts`, () => {
      const [listed, unlisted] = summariesOf([unlistedPart(outcome)]).show.namedParts
      assert.equal(unlisted.unavailable, part)
      assert.equal(unlisted.noDetails, false, 'The reason stands in for the release details')
      assert.equal(listed.unavailable, null, 'A listed part has nothing to explain')
      assert.equal(
        summariesOf([unlistedPart(outcome, { split_seasons: [1, 2] })]).show.namedParts[1].unavailable,
        splitPart,
      )

      const single = summariesOf([unlistedSeason(outcome)]).show
      assert.equal(single.unavailable, whole)
      assert.equal(single.noDetails, false)
      assert.equal(summariesOf([unlistedSeason(outcome, { split_seasons: [1, 2] })]).show.unavailable, whole)
    })

  test('a listed season has nothing to explain, and says so when its scan left no release details', () => {
    const listed = summariesOf([seasonResult(season([publicRelease]))]).show
    assert.equal(listed.unavailable, null)
    assert.equal(listed.noDetails, false)
    const bare = summariesOf([seasonResult({ ...season([]), status: 'best' })]).show
    assert.equal(bare.unavailable, null)
    assert.equal(bare.noDetails, true, 'Release details ask for a new scan')
    const emptyPart = summariesOf([unlistedPart('listed')]).show.namedParts[1]
    assert.equal(emptyPart.unavailable, null)
    assert.equal(emptyPart.noDetails, true)
  })
})

test("a season names its ignored parts, and each ignore rule says whether it is on and why it can't be changed", () => {
  const partIgnored = summariesOf([
    twoParts({}, [
      { key: 'Cour 1', settled: true, holders: ['Group A'] },
      { key: 'Cour 2', ignored: true },
      { key: 'Cour 3', outcome: 'not_listed', ignored: true },
    ]),
  ]).show
  assert.deepEqual(partIgnored.ignoredParts, ['Cour 2'])
  const rule = (kind: string | null, blocked: string | null = null) => ({
    ignored: !!kind,
    kind,
    waitable: false,
    blocked,
  })
  assert.deepEqual(partIgnored.rule, rule(null))
  assert.deepEqual(
    partIgnored.namedParts.map(part => [part.name, part.ignored, part.rule]),
    [
      ['Cour 1', false, rule(null)],
      ['Cour 2', true, rule('always')],
      ['Cour 3', true, rule('always')],
    ],
  )

  const seasonIgnored = summariesOf([
    twoParts({ excluded: true }, [
      { key: 'Cour 1', settled: true, holders: ['Group A'], ignored: true },
      { key: 'Cour 2', ignored: true },
    ]),
  ]).show
  assert.deepEqual(seasonIgnored.rule, rule('always'))
  assert.deepEqual(seasonIgnored.ignoredParts, [], 'The whole season is ignored, so no part is named on its own')
  for (const part of seasonIgnored.namedParts) {
    assert.equal(part.ignored, false, 'A part is not ignored on its own while its season is')
    assert.deepEqual(part.rule, rule('always', 'Restore the season to change individual cour rules.'))
  }
})

test('each ignore rule says which kind covers it, and offers an ignore until SeaDex changes only where there is a target', () => {
  const targeted = (fields: SeasonFields, parts: SeasonFields['parts']) =>
    seasonResult({
      ...season([
        { ...publicRelease, part: 'Cour 1', target: true },
        { ...publicRelease, releaseGroup: 'Group C', part: 'Cour 2' },
      ]),
      parts,
      ...fields,
    })
  const partRule = summariesOf([
    targeted({}, [{ key: 'Cour 1', ignored: true, ignoreKind: 'until_targets_change' }, { key: 'Cour 2' }]),
  ]).show
  assert.deepEqual(partRule.rule, { ignored: false, kind: null, waitable: true, blocked: null })
  assert.deepEqual(
    partRule.namedParts.map(part => part.rule),
    [
      { ignored: true, kind: 'until_targets_change', waitable: true, blocked: null },
      { ignored: false, kind: null, waitable: false, blocked: null },
    ],
  )

  const seasonRule = summariesOf([
    targeted({ excluded: true, ignore_kind: 'until_targets_change' }, [{ key: 'Cour 1' }, { key: 'Cour 2' }]),
  ]).show
  assert.deepEqual(seasonRule.rule.kind, 'until_targets_change')
  assert.deepEqual(
    seasonRule.namedParts.map(part => part.rule.kind),
    ['until_targets_change', 'until_targets_change'],
    'A part reads the kind of its season’s ignore',
  )
})

test("a season's match options and links name the season, or the title when the season has no match of its own", () => {
  const show = summariesOf([twoParts({ url: 'https://releases.moe/season/' })]).show
  assert.deepEqual(show.match, {
    season: true,
    review: null,
    correct: { text: 'Correct season match', label: 'Correct Season 1 match' },
  })
  assert.deepEqual(
    show.links,
    [{ href: 'https://anilist.co/anime/1', text: 'Season 1 on AniList', label: 'Season 1 on AniList (new tab)' }],
    'A season with a SeaDex link per part links each part instead',
  )
  assert.deepEqual(
    show.namedParts.map(part => part.link),
    [
      { href: 'https://releases.moe/1/', text: 'SeaDex · Cour 1', label: 'Open Season 1 Cour 1 on SeaDex (new tab)' },
      { href: 'https://releases.moe/2/', text: 'SeaDex · Cour 2', label: 'Open Season 1 Cour 2 on SeaDex (new tab)' },
    ],
  )

  const single = summariesOf([
    seasonResult({ ...season([publicRelease]), season_mapping_override: true, url: 'https://releases.moe/season/' }),
  ]).show
  assert.deepEqual(single.links[0], {
    href: 'https://releases.moe/season/',
    text: 'SeaDex',
    label: 'Open Season 1 on SeaDex (new tab)',
  })
  assert.deepEqual(single.match.correct, { text: 'Change season match', label: 'Change Season 1 match' })

  const unmatched = summariesOf([
    seasonResult({ ...season([publicRelease]), match_status: 'unmatched', season_mapping_override: true }),
  ]).show
  assert.deepEqual(unmatched.match, {
    season: true,
    review: {
      text: 'No AniList entry matched Season 1, so its SeaDex releases cannot be checked.',
      label: 'Change Season 1 match',
    },
    correct: null,
  })

  const title = summariesOf([
    seasonResult({ ...season([publicRelease]), match_status: 'unmatched', group_id: null }),
  ]).show
  assert.deepEqual(title.match, {
    season: false,
    review: {
      text: 'No AniList entry matched this title, so its SeaDex releases cannot be checked.',
      label: 'Choose AniList match',
    },
    correct: null,
  })

  const movie = summariesOf([seasonResult({ ...season([publicRelease]), arr: 'Radarr', season: 0 })]).show
  assert.equal(movie.name, 'Movie')
  assert.deepEqual(movie.links, [], 'A movie has no season to link or correct')
  assert.equal(movie.match.correct, null)
})

test("a season's summary names the groups whose files differ, its notes, and files no part could be matched to", () => {
  const mismatched = summariesOf([
    seasonResult({
      ...season([{ ...publicRelease, ownership: 'mismatched' }]),
      notes: 'Pick the BD release.',
    }),
  ]).show
  assert.deepEqual(mismatched.mismatched, ['Group A'])
  assert.equal(mismatched.notes, 'Pick the BD release.')
  assert.equal(summariesOf([seasonResult({ ...season([publicRelease]), notes: '-' })]).show.notes, null)
  const fallback = seasonResult({
    ...season([publicRelease]),
    notes: ' - ',
    parts: [{ key: '', notes: ' Fallback notes ' }],
  })
  assert.equal(summariesOf([fallback]).show.notes, 'Fallback notes')
  assert.equal(summariesOf([twoParts({ notes: 'Shared notes' })]).show.notes, 'Shared notes')

  const unscoped = summariesOf([
    twoParts({ precise_part_ownership: false, notes: 'Cour 1 notes' }, [
      { key: 'Cour 1', notes: 'Cour 1 notes' },
      { key: 'Cour 2', notes: '-' },
    ]),
  ]).show
  assert.equal(unscoped.unscopedFiles, true, 'Season files no part could be matched to confirm no part as owned')
  assert.equal(unscoped.ownedByPart, false)
  assert.equal(unscoped.notes, null)
  assert.deepEqual(
    unscoped.namedParts.map(part => part.notes),
    ['Cour 1 notes', null],
  )
  assert.equal(summariesOf([twoParts()]).show.unscopedFiles, false)
})

test("a card's update rebuilds only the summaries of the seasons it changed; every other season keeps its view", async () => {
  const scanned = [
    seasonResult(season([publicRelease])),
    seasonResult(season([publicRelease], { key: 'other', title: 'Other', season: 2 })),
  ]
  const [first, second] = libraryResults(scanned)
  const settings = config('torrent_only')
  const { card } = await openCard(settings, scanned, memoryWorld(), cardShowing([first, second]))
  const before = card.getSnapshot()

  const rescanned = { ...second, excluded: true }
  await card.dispatch({ type: 'sync', group: cardShowing([first, rescanned]), config: settings, detailsOpen: true })
  const after = card.getSnapshot()
  assert.equal(after.seasons.show, before.seasons.show, 'An unchanged season keeps its summary')
  assert.equal(after.details!.seasons.show, before.details!.seasons.show, 'and the very view it had')
  assert.notEqual(after.seasons.other, before.seasons.other)
  assert.equal(after.seasons.other.rule.ignored, true, 'The changed season reads its new result')
  assert.equal(after.details!.seasons.other.summary, after.seasons.other)
})

const seasonNo = (n: number, fields: SeasonFields = {}) =>
  seasonResult({ ...season([publicRelease], { key: `s${n}`, season: n }), ...fields })
const bestOwned = (n: number, fields: SeasonFields = {}) =>
  seasonNo(n, { status: 'best', local_size: 1000, parts: [{ settled: true, holders: ['Group A'] }], ...fields })

const titleOf = (seasons: ResultItem[]) =>
  createReleaseActions(memoryWorld().ports, { group: cardOf(seasons), config: config('torrent_only') }).getSnapshot()
    .title

test('a title with upgrades walks its upgradable seasons, which open with Details', () => {
  const title = titleOf([bestOwned(1), seasonNo(2), seasonNo(3)])
  assert.deepEqual(title.walk, { kind: 'upgrade', label: 'Review 2 upgrades', targets: [1, 2], landing: 'season' })
  assert.deepEqual(title.openSeasons, [1, 2], 'The best-owned season stays closed')
  assert.equal(title.upgradableSeasons, 2)
  assert.deepEqual(title.overview, { kind: 'upgrade', title: '2 seasons can be upgraded' })
  assert.equal(title.facts, '+2.0 KB if upgraded · 1 best owned')
})

test('a match needing review is walked before any upgrade, and both open with Details', () => {
  const title = titleOf([seasonNo(1), bestOwned(2), seasonNo(3, { match_status: 'unmatched' })])
  assert.deepEqual(title.walk, { kind: 'review', label: 'Review match', targets: [2], landing: 'season' })
  assert.deepEqual(title.openSeasons, [0, 2])
  assert.deepEqual(title.overview, { kind: 'review', title: '1 season needs a match review' })

  const matches = titleOf([seasonNo(1, { match_status: 'unmatched' }), seasonNo(2, { match_status: 'unmatched' })])
  assert.deepEqual(matches.walk?.label, 'Review 2 matches')
  assert.deepEqual(matches.walk?.targets, [0, 1])
})

test('missing episodes are counted once for the title, and walked where nothing else waits on a decision', () => {
  const title = titleOf([
    bestOwned(1, { missing_episode_count: 2 }),
    bestOwned(2),
    bestOwned(3, { missing_episode_count: 1 }),
  ])
  assert.equal(title.missingEpisodes, 3)
  assert.deepEqual(title.walk, {
    kind: 'incomplete',
    label: 'Show missing episodes',
    targets: [0, 2],
    landing: 'season',
  })
  assert.deepEqual(title.openSeasons, [], 'Missing episodes wait on no decision here')
  assert.deepEqual(title.overview, { kind: 'incomplete', title: 'Your library has missing episodes' })
  assert.equal(title.facts, '3 episodes missing · 1 best owned')

  const one = titleOf([bestOwned(1, { missing_episode_count: 1 }), bestOwned(2)])
  assert.equal(one.facts, '1 episode missing · 1 best owned')

  const upgrading = titleOf([seasonNo(1), bestOwned(2, { missing_episode_count: 4 })])
  assert.equal(upgrading.walk?.kind, 'upgrade', 'An upgrade is walked before missing episodes')
  assert.equal(upgrading.missingEpisodes, 4)
  assert.equal(upgrading.facts, '+1000 B if upgraded · 4 episodes missing · 1 with missing episodes')
})

test("seasons only partly on SeaDex are walked by the title's own unit", () => {
  const partly = (n: number) => seasonNo(n, { status: 'partial' })
  const seasons = titleOf([bestOwned(1), partly(2), partly(3)])
  assert.deepEqual(seasons.walk, { kind: 'partial', label: 'Check 2 seasons', targets: [1, 2], landing: 'season' })
  assert.deepEqual(seasons.openSeasons, [])

  const movies = createReleaseActions(memoryWorld().ports, {
    group: { ...cardOf([bestOwned(1), partly(2)]), arr: 'Radarr' },
    config: config('torrent_only'),
  }).getSnapshot().title
  assert.equal(movies.walk?.label, 'Check movie')
})

test("a title's only season opens with Details; its walk lands on the release to send, and only for an upgrade", () => {
  const upgrade = titleOf([seasonNo(1)])
  assert.deepEqual(upgrade.walk, { kind: 'upgrade', label: 'Review upgrade', targets: [0], landing: 'recommended' })
  assert.deepEqual(upgrade.openSeasons, [0])

  const owned = titleOf([bestOwned(1, { missing_episode_count: 2 })])
  assert.equal(owned.walk, null, 'The only season already opens below the summary')
  assert.deepEqual(owned.openSeasons, [0])
  assert.equal(titleOf([seasonNo(1, { match_status: 'unmatched' })]).walk, null)
  assert.equal(titleOf([bestOwned(1), bestOwned(2)]).walk, null, 'A title best owned throughout has nothing to walk')
})

test('Review upgrade walks only the seasons whose upgrade is not ignored', () => {
  const ignored = (n: number) => seasonNo(n, { excluded: true, parts: [{ ignored: true }] })
  const title = titleOf([ignored(1), seasonNo(2), bestOwned(3)])
  assert.deepEqual(title.walk, { kind: 'upgrade', label: 'Review upgrade', targets: [1], landing: 'season' })
  assert.equal(title.upgradableSeasons, 1, 'The card counts only the upgrade still wanted')
  assert.deepEqual(title.openSeasons, [1], 'The ignored season waits on no decision')

  assert.equal(titleOf([ignored(1), bestOwned(2)]).walk, null, 'A title whose only upgrade is ignored has no walk')
  assert.equal(titleOf([ignored(1), bestOwned(2)]).upgradableSeasons, 0)
  assert.equal(titleOf([ignored(1)]).walk, null, 'Nor does one whose only season is ignored')
})

test('the headline leaves ignored upgrades out, as the card does', () => {
  const ignored = (n: number, fields: SeasonFields = {}) =>
    seasonNo(n, { excluded: true, parts: [{ ignored: true }], ...fields })
  const toLoveRu = titleOf([ignored(1), bestOwned(2), bestOwned(3), bestOwned(4)])
  assert.deepEqual(toLoveRu.overview, { kind: 'best', title: 'Best releases owned for 3 seasons' })
  assert.equal(toLoveRu.facts, '1 ignored', 'No size change is promised for an upgrade the user declined')

  const mixed = titleOf([ignored(1), seasonNo(2), bestOwned(3)])
  assert.deepEqual(mixed.overview, { kind: 'upgrade', title: '1 season can be upgraded' })
  assert.equal(mixed.facts, '+1000 B if upgraded · 1 best owned · 1 ignored')

  assert.deepEqual(titleOf([ignored(1)]).overview, { kind: 'ignored', title: 'Upgrade ignored' })
  assert.deepEqual(titleOf([ignored(1), ignored(2)]).overview, {
    kind: 'ignored',
    title: 'Upgrades ignored for all 2 seasons',
  })
  assert.deepEqual(
    titleOf([ignored(1, { missing_episode_count: 2 })]).overview,
    { kind: 'incomplete', title: 'Your library has missing episodes' },
    'Missing episodes still ask for attention',
  )
})

test("a title's summary is built once for its seasons, and again only when they change", async () => {
  const seasons = [seasonNo(1), bestOwned(2)]
  const group = cardOf(seasons)
  const settings = config('torrent_only')
  const { card, world } = await openCard(settings, seasons, memoryWorld(), group)
  const before = card.getSnapshot().title
  world.setDownloads([progress()])
  await card.dispatch({ type: 'sync', group: { ...group }, config: settings, detailsOpen: false })
  assert.equal(
    card.getSnapshot().title,
    before,
    'Downloads, Details and a new card object over the same seasons keep it',
  )

  const rescanned = cardShowing([group.seasons[0], { ...group.seasons[1], missing_episode_count: 1 }])
  await card.dispatch({ type: 'sync', group: rescanned, config: settings, detailsOpen: false })
  const after = card.getSnapshot().title
  assert.notEqual(after, before)
  assert.equal(after.missingEpisodes, 1)
})

test('a partial release labels covered, held, targeted and wanted episodes and offers a deliberate whole send', async () => {
  const { results } = await replayCase('black-clover.json', 'holding CloverKnights through 40 and iAHD after 51')
  const { row } = await openCard(config('torrent_only'), results)
  assert.equal(
    row().episodeSummary,
    'Covers Eps 1–51  /  Owned · Eps 1–40  /  Your target · Eps 1–51  /  Download · Eps 41–51',
  )
  assert.equal(row().send.label, 'Download 11 files')
  assert.equal(row().whole?.label, 'Download whole release')
  assert.equal(row().whole?.enabled, true)
  assert.equal(row(1).recommended, false)
})

const inseparable = (release: Release, changes: Partial<Release> = {}): Release => ({
  ...release,
  episode_selection: { covered: [1, 2], held: [1], target: [], wanted: [2], scope: 'inseparable' },
  ...changes,
})
const PROWLARR_ON = { prowlarr_enabled: true, prowlarr_url: 'http://prowlarr.test', prowlarr_key: 'prowlarr-key' }

test('a public release whose episodes cannot be separated is offered whole, never as a manual download', async () => {
  const cuts = [{ episodes: [2], cuts: ['02.mkv', '02 (Extended).mkv'].map(file => ({ file, label: file, size: 1 })) }]
  for (const tracker_mode of ['public', 'private'] as const)
    for (const mode of ['torrent_only', 'choose'] as const) {
      const { card, row } = await openCard(config(mode, { tracker_mode }), [
        seasonResult(season([inseparable(publicRelease, { cuts })])),
      ])
      const name = `${mode} ${tracker_mode}`
      assert.equal(row().manualOnly, false, name)
      assert.equal(row().decision, 'sizes', name)
      assert.equal(row().send.enabled, false, name)
      assert.equal(row().whole?.enabled, true, name)
      assert.equal(row().whole?.protocol, 'torrent', name)
      assert.equal(row().cuts, null, 'a whole release brings every cut')
      assert.equal(card.getSnapshot().details!.seasons.show.manualOnly.season, false, name)
    }
  const { card } = await openCard(config('torrent_only'), [
    twoParts({ releases: [inseparable(publicRelease, { part: 'Cour 1' }), { ...privateRelease, part: 'Cour 2' }] }, [
      { key: 'Cour 1' },
      { key: 'Cour 2' },
    ]),
  ])
  assert.deepEqual(card.getSnapshot().details!.seasons.show.manualOnly.byPart, { 'Cour 1': false, 'Cour 2': true })
})

test('an inseparable public release with a proven NZB is sent whole over either method', async () => {
  const world = memoryWorld({ availability: everyRelease(usenetRow('available')) })
  const { card, row } = await openCard(config('choose'), [season([inseparable(publicRelease)])], world)
  for (const protocol of ['usenet', 'torrent'] as const) {
    await card.dispatch({ type: 'pick', ref: { key: 'show', release: 0 }, protocol })
    assert.equal(row().method?.torrent.disabled, false)
    assert.equal(row().method?.usenet?.disabled, false)
    assert.equal(row().decision, 'sizes')
    assert.equal(row().whole?.protocol, protocol)
    assert.equal(row().whole?.enabled, true)
  }
})

test('an inseparable public release that cannot be downloaded whole is still not a manual download', async () => {
  const { card, row } = await openCard(config('torrent_only'), [
    seasonResult(season([inseparable(publicRelease)], { split_seasons: [1, 2] })),
  ])
  assert.equal(row().whole, null)
  assert.equal(row().manualOnly, false)
  assert.equal(row().decision, 'sizes')
  assert.equal(card.getSnapshot().details!.seasons.show.manualOnly.season, false)
})

test('an inseparable release names Download whole release only where its row offers it, and never a torrent', async () => {
  const offered = 'The files cannot be separated safely. Use Download whole release to include all episodes'
  const notOffered = 'The files cannot be separated safely, so this release cannot be downloaded for these episodes'
  const split = { split_seasons: [1, 2] }
  const cases: [string, ResultItem, string][] = [
    ['ordinary season', season([inseparable(publicRelease)]), offered],
    [
      'split season whose siblings fit',
      season([inseparable(publicRelease, { whole_release: { seasons: [1, 2], held: [] } })], split),
      offered,
    ],
    ['split season with a sibling that misfits', season([inseparable(publicRelease)], split), notOffered],
  ]
  for (const [name, result, reason] of cases)
    for (const mode of ['torrent_only', 'choose', 'usenet_only'] as const)
      for (const proven of [false, true]) {
        const world = memoryWorld(proven ? { availability: everyRelease(usenetRow('available')) } : {})
        const { card, row } = await openCard(config(mode), [result], world)
        for (const protocol of mode === 'choose' ? (['torrent', 'usenet'] as const) : [undefined]) {
          if (protocol) await card.dispatch({ type: 'pick', ref: { key: 'show', release: 0 }, protocol })
          const { send, whole } = row()
          assert.deepEqual(
            { reason: send.reason, label: send.label, enabled: send.enabled, whole: whole !== null },
            { reason, label: 'Unavailable', enabled: false, whole: reason === offered },
            [name, mode, protocol, proven].join(' '),
          )
        }
      }
})

test('a narrowed selection is sent by torrent, and says over Usenet that only a torrent can fetch its episodes', async () => {
  const narrowed: Release = {
    ...publicRelease,
    selected_files: ['Show - 01.mkv'],
    episode_selection: { covered: [1, 2], held: [2], target: [], wanted: [1], scope: 'narrowed' },
  }
  for (const mode of ['torrent_only', 'choose'] as const) {
    const { row } = await openCard(config(mode), [season([narrowed])])
    assert.equal(row().send.label, 'Download 1 file', mode)
    assert.equal(row().send.reason, 'Send this release to qBittorrent (category: anime)', mode)
  }
  for (const mode of ['choose', 'usenet_only'] as const) {
    const { card, row } = await openCard(config(mode), [season([narrowed])])
    if (mode === 'choose') await card.dispatch({ type: 'pick', ref: { key: 'show', release: 0 }, protocol: 'usenet' })
    assert.equal(row().send.label, 'Episodes require a torrent', mode)
    assert.equal(
      row().send.reason,
      'Only a torrent can fetch the selected episodes. An NZB downloads the whole release',
      mode,
    )
  }
})

test('an inseparable private release is a manual download unless Prowlarr covers its tracker or an NZB is proven', async () => {
  const result = seasonResult(season([inseparable(privateRelease)]))
  for (const mode of ['torrent_only', 'choose'] as const) {
    const { card, row } = await openCard(config(mode), [result])
    assert.equal(row().manualOnly, true, mode)
    assert.equal(row().decision, 'manual', mode)
    assert.equal(card.getSnapshot().details!.seasons.show.manualOnly.season, mode === 'torrent_only')
  }

  const uncovered = { ...config('choose', PROWLARR_ON), prowlarr_coverage: { trackers: [], usenet: true } }
  const world = memoryWorld({ availability: everyRelease(usenetRow('available', { search: 'prowlarr' })) })
  const proven = (await openCard(uncovered, [result], world)).row()
  assert.equal(proven.manualOnly, false)
  assert.equal(proven.method?.torrent.disabled, true)
  assert.equal(proven.method?.usenet?.disabled, false)

  const covered = { ...uncovered, prowlarr_coverage: { trackers: ['AB'], usenet: true } }
  const reachable = (await openCard(covered, [result])).row()
  assert.equal(reachable.manualOnly, false)
  assert.equal(reachable.whole?.enabled, true)
  assert.deepEqual(reachable.method?.torrent, {
    checked: true,
    disabled: false,
    title: 'Find on the private tracker through Prowlarr and download with qBittorrent',
  })
})

test('a release with an episode in two cuts sends the one chosen, and lists its file and size', async () => {
  const files = [
    { name: 'Show - 01.mkv', length: 1000 },
    { name: 'Show - 02.mkv', length: 500 },
    { name: 'Show - 02 (Extended).mkv', length: 800 },
  ]
  const listed: Release = {
    ...publicRelease,
    size: 1500,
    selected_files: [files[0].name, files[1].name],
    torrent_files: [{ hash: 'a'.repeat(40), files }],
    cuts: [
      {
        episodes: [2],
        cuts: [
          { file: files[1].name, label: 'Standard', size: 500 },
          { file: files[2].name, label: 'Extended', size: 800 },
        ],
      },
    ],
  }
  const { card, world, row } = await openCard(config('torrent_only'), [season([listed], { local_size: 100 })])
  const ref = { key: 'show', release: 0 }
  const checked = () => row().cuts?.choices[0].cuts.map(cut => cut.checked)
  assert.deepEqual(checked(), [true, false])
  const before = row()
  assert.equal(await card.dispatch({ type: 'cuts', ref, files: ['Show - 02 (Uncut).mkv'] }), false)
  assert.equal(await card.dispatch({ type: 'cuts', ref, files: [files[2].name] }), true)
  assert.deepEqual(checked(), [false, true])
  assert.equal(row().identity, before.identity)
  assert.notDeepEqual(row().files, before.files)
  await card.dispatch({ type: 'send', ref, payload: { kind: 'season' } })
  assert.deepEqual(world.calls.preflight[0][0][0].cuts, [files[2].name])
})

test('a release already sent, or owned, offers no choice of cut', async () => {
  const cuts = [
    {
      episodes: [1],
      cuts: ['Show - 01.mkv', 'Show - 01 (Extended).mkv'].map(file => ({ file, label: file, size: 1 })),
    },
  ]
  const listed: Release = { ...publicRelease, selected_files: ['Show - 01.mkv'], cuts }
  const sent = await openCard(config('torrent_only'), [season([listed])], memoryWorld({ downloads: [progress()] }))
  assert.equal(sent.row().cuts, null)
  const owned = await openCard(config('torrent_only'), [season([{ ...listed, ownership: 'verified' }])])
  assert.equal(owned.row().cuts, null)
})

test('a release of one torrent per episode shows the size and file count of all its NZBs', async () => {
  const hashes = ['a', 'b', 'c'].map(digit => digit.repeat(40))
  const perEpisode: Release = {
    ...publicRelease,
    size: 3000,
    info_hashes: hashes,
    torrent_files: hashes.map((hash, index) => ({ hash, files: [{ name: `Show - 0${index + 1}.mkv`, length: 1000 }] })),
  }
  const availability = everyRelease(
    usenetRow('available', {
      hashes: hashes.map((hash, index) => ({
        hash,
        state: 'available',
        provider: 'animetosho',
        total_bytes: GiB,
        files_known: true,
        file_count: 1,
        file_names: [`Show - 0${index + 1}.mkv`],
      })),
    }),
  )
  const { row } = await openCard(config('usenet_only'), [season([perEpisode])], memoryWorld({ availability }))
  assert.equal(row().sizes.download, '~3.0 GB')
  assert.match(row().usenet!.label.replaceAll('\u00a0', ' '), /~3\.0 GB · 3 files/)
})

describe('a scan while a download runs', () => {
  isolateScans({ beforeEach, afterEach })

  test('the release being downloaded keeps its progress when SeaDex lists another best release', async () => {
    const downloading = seasonCandidate('SubsPlease', 1, 'a')
    const library = scannedLibrary([{ title: 'Show', releases: [downloading] }])
    await library.scan()
    const cleanup = installRouter({ calls: [] })
    try {
      const settings = baseConfig({ download_mode: 'torrent_only' })
      const clients = downloadClients(settings)
      const { results } = currentResults()
      const { plan } = await buildDownloadPlan(settings, [{ key: results[0].key, release: 0, protocol: 'torrent' }], {
        kind: 'single',
        results,
        clients,
      })
      await (
        await acceptDownloadPlan(settings, consumePlan(plan.id)!, undefined, results, clients)
      ).completion
      const shown = async () => {
        const { downloads } = await collectDownloadProgress(settings, clients)
        const season = library.season('Show')
        const world = memoryWorld({ downloads: Object.values(downloads) })
        const { card, row } = await openCard(config('torrent_only'), [season], world)
        const index = season.releases.findIndex(release => release.releaseGroup === 'SubsPlease')
        return { onRow: row(index).transfers.length, onTitle: card.getSnapshot().downloads.active.length }
      }
      assert.deepEqual(await shown(), { onRow: 1, onTitle: 1 })

      library.list('Show', [downloading, seasonCandidate('LostYears', 2, 'b')])
      await library.scan()
      assert.deepEqual(await shown(), { onRow: 1, onTitle: 1 }, 'SubsPlease is still listed and still downloading')
    } finally {
      cleanup()
    }
  })
})
