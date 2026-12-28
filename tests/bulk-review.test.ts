import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { replayCase } from './support/seadex-replay.js'
import type { LibraryResult, Release, ResultItem } from '../shared/contracts.js'
import type { DiskSpaceCheck, DownloadPreflight, DownloadSelection, PlannedUnit } from '../shared/download-contracts.js'
import type { UsenetAvailabilityResult, UsenetUnitState } from '../shared/usenet-contracts.js'
import { DEFAULT_RELEASE_PREFERENCES } from '../shared/settings.js'
import { DEFAULT_CONFIG, publicConfig } from '../server/config.js'
import {
  createBulkReview,
  type BulkReviewPorts,
  type ReadyRow,
  type ReviewInputs,
  type Submission,
} from '../frontend/src/bulk-review.js'
import { browserSendRoutes, type BrowserSendRoutes } from '../frontend/src/send-routes.js'
import {
  changedPicks,
  currentPicks,
  defaultOption,
  outdatedPicks,
  planPick,
  planRows,
  plannedUpgrades,
  type PlanChanges,
  type PlanPicks,
} from '../frontend/src/upgrade-plan.js'
import { libraryResult, libraryResults } from '../server/results-view.js'
import { downloadJob, jobUnit } from './support/download-rows.js'
import { isolateScans, scannedLibrary, seasonCandidate } from './support/scanned-library.js'
import { librarySeason, seasonResult, type SeasonFields } from './support/results.js'
import type { Config } from '../frontend/src/types.js'
import type { AvailabilityRow, AvailabilitySnapshot } from '../frontend/src/usenet-observation.js'

const LIMIT = 'Daily NZB check limit reached for Geek. Next check at 2026-11-27 14:00.'

const release = (changes: Partial<Release> = {}): Release => ({
  kind: 'best',
  releaseGroup: 'Group A',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 1000,
  info_hashes: ['a'.repeat(40)],
  torrent_available: true,
  ...changes,
})
const privateRelease = release({
  tracker: 'AB',
  info_hashes: [],
  torrent_available: false,
  private_sources: [{ id: 'files:' + 'b'.repeat(40), files: [{ name: '01.mkv', length: 500 }] }],
})
const scannedSeason = (key: string, releases: Release[], changes: SeasonFields = {}): ResultItem =>
  seasonResult({
    key,
    group_id: 1,
    arr: 'Sonarr',
    title: key,
    season: 1,
    status: 'upgrade',
    match_status: 'matched',
    have: ['Old group'],
    local_size: 400,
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
const season = (key: string, releases: Release[], changes: SeasonFields = {}): LibraryResult =>
  libraryResult(scannedSeason(key, releases, changes))

const USENET: Config = publicConfig({
  ...DEFAULT_CONFIG,
  download_mode: 'choose',
  sabnzbd_url: 'http://sab.test',
  sabnzbd_key: 'key',
})
const PROWLARR: Config = {
  ...USENET,
  prowlarr_enabled: true,
  prowlarr_url: 'http://prowlarr.test',
  prowlarr_key_configured: true,
  prowlarr_coverage: { trackers: [], usenet: true },
}
const REACHABLE: Config = { ...PROWLARR, prowlarr_coverage: { trackers: ['AB'], usenet: true } }

const usenetRow =
  (aggregate: UsenetUnitState, changes: Partial<UsenetAvailabilityResult> = {}) =>
  (row: AvailabilityRow): UsenetAvailabilityResult => ({
    key: row.key,
    release: row.release,
    identity: row.identity ?? '',
    hashes: [{ hash: 'files:' + 'a'.repeat(40), state: aggregate, provider: 'prowlarr' }],
    aggregate,
    checked_at: '',
    stale: false,
    refreshing: false,
    ...changes,
  })
type Answer = ReturnType<typeof usenetRow>

const unit = (selection: DownloadSelection, changes: Partial<PlannedUnit> = {}): PlannedUnit => ({
  unit_id: `${selection.protocol}:${selection.key}`,
  protocol: selection.protocol ?? 'torrent',
  client: selection.protocol === 'usenet' ? 'sabnzbd' : 'qbittorrent',
  source_hash: 'a'.repeat(40),
  category: 'anime',
  status: 'new',
  whole_source: false,
  size_bytes: 100,
  approximate: false,
  labels: [selection.key],
  selections: [{ key: selection.key, release: selection.release }],
  ...changes,
})

const reviewOf = (selections: DownloadSelection[], changes: Partial<DownloadPreflight> = {}): DownloadPreflight => ({
  ok: true,
  plan_id: `plan:${selections.map(selection => `${selection.key}/${selection.protocol}`).join(',')}`,
  units: selections.map(selection => unit(selection)),
  new_torrents: selections.filter(selection => selection.protocol !== 'usenet').length,
  new_nzbs: selections.filter(selection => selection.protocol === 'usenet').length,
  existing_units: 0,
  blocked: [],
  requires_whole_ack: false,
  requires_space_ack: false,
  total_new_bytes: 100,
  unknown_bytes: 0,
  approximate_bytes: false,
  disk_space: [],
  ...changes,
})

interface Observation {
  selections: DownloadSelection[]
  refresh: boolean
  verify: AvailabilityRow[]
  cancel: AvailabilityRow[]
  signal: AbortSignal
  answered: boolean
  onRequested?: (sent: { verify: AvailabilityRow[]; cancel: AvailabilityRow[] }) => void
  onSnapshot: (snapshot: AvailabilitySnapshot) => void
  finish: () => void
}

interface PreflightCall {
  selections: DownloadSelection[]
  refresh: boolean
  signal: AbortSignal
  resolve: (preflight: DownloadPreflight) => void
  reject: (error: Error) => void
}

const settle = () => new Promise(resolve => setImmediate(resolve))

const NO_PICKS: PlanPicks = new Map()
const everyUpgrade = (results: LibraryResult[], preferTarget = false): PlanPicks =>
  new Map(
    results.flatMap(result =>
      planRows(result).map(row => [row.id, planPick(result, row, defaultOption(row.options, preferTarget))] as const),
    ),
  )

/** Every upgrade starts in the plan unless `picks` says otherwise, and an edit comes back as the session's new picks. */
function world(results: LibraryResult[], config: Config, changes: Partial<ReviewInputs> = {}) {
  const answers: Record<string, Answer> = {}
  const observations: Observation[] = []
  const preflights: PreflightCall[] = []
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = []
  const cancelled: AvailabilityRow[][] = []
  const revisionListeners = new Set<() => void>()
  let revision = 0
  let submitted: Submission = { job: null, busy: false }
  const submissionListeners = new Set<() => void>()
  const rowsFor = (selections: DownloadSelection[]) =>
    Object.fromEntries(
      selections.flatMap(selection => {
        const answer = answers[selection.key]
        if (!answer) return []
        const row = answer(selection)
        return [[`${selection.key}\u0000${selection.release}\u0000${selection.identity || ''}`, row]]
      }),
    )
  const saved: PlanChanges[] = []
  let edited = false
  const ports: BulkReviewPorts = {
    save: change => {
      saved.push(change)
      inputs = { ...inputs, picks: changedPicks(inputs.picks, change) }
      edited = true
    },
    preflight: (selections, refresh, signal) =>
      new Promise((resolve, reject) => preflights.push({ selections, refresh, signal, resolve, reject })),
    usenet: {
      revision: () => revision,
      subscribe: listener => {
        revisionListeners.add(listener)
        return () => revisionListeners.delete(listener)
      },
      observe: (selections, options) =>
        new Promise<void>(finish => {
          observations.push({
            selections,
            refresh: options.refresh === true,
            verify: options.verify || [],
            cancel: options.cancelVerify || [],
            signal: options.signal,
            answered: false,
            onRequested: options.onRequested,
            onSnapshot: options.onSnapshot,
            finish,
          })
          options.onSnapshot({
            rows: options.initial?.rows || {},
            configGeneration: null,
            loading: true,
            error: null,
          })
        }),
      cancelChecks: rows => cancelled.push(rows),
    },
    submission: {
      get: () => submitted,
      subscribe: listener => {
        submissionListeners.add(listener)
        return () => submissionListeners.delete(listener)
      },
    },
    delay: (run, ms) => {
      const timer = { run, ms, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
  }
  let inputs: ReviewInputs = {
    picks: everyUpgrade(results, changes.preferTarget),
    results,
    library: results,
    sendRoutes: browserSendRoutes(config),
    preferTarget: false,
    ...changes,
  }
  const bare = createBulkReview(ports, inputs)
  const review: typeof bare = {
    ...bare,
    dispatch(command) {
      bare.dispatch(command)
      if (!edited) return
      edited = false
      bare.dispatch({ type: 'sync', open: true, ...inputs })
    },
  }
  const view = () => {
    const shown = review.getSnapshot()
    assert.ok(shown, 'The review is open')
    return shown
  }
  const live = () => observations.findLast(observation => !observation.signal.aborted)
  const livePreflight = () => {
    for (const timer of timers.splice(0)) if (!timer.cancelled) timer.run()
    const call = preflights.findLast(entry => !entry.signal.aborted)
    assert.ok(call, 'The selection is reviewed')
    return call
  }
  return {
    review,
    saved,
    picks: () => inputs.picks,
    answers,
    observations,
    preflights,
    cancelled,
    view,
    row: (id: string): ReadyRow => {
      const found = view().ready.find(row => row.id === id)
      assert.ok(found, `row ${id} is eligible`)
      return found
    },
    sync(next: Partial<ReviewInputs> & { open?: boolean } = {}) {
      const { open = true, ...rest } = next
      inputs = { ...inputs, ...(rest.results ? { library: rest.results } : {}), ...rest }
      review.dispatch({ type: 'sync', open, ...inputs })
    },
    submit(next: Partial<Submission>) {
      submitted = { ...submitted, ...next }
      for (const listener of [...submissionListeners]) listener()
    },
    async observe(usage?: AvailabilitySnapshot['usage']) {
      const observation = live()
      assert.ok(observation, 'Usenet availability is observed')
      if (!observation.answered && (observation.verify.length || observation.cancel.length))
        observation.onRequested?.({ verify: observation.verify, cancel: observation.cancel })
      observation.answered = true
      const rows = rowsFor(observation.selections)
      observation.onSnapshot({
        rows,
        configGeneration: 1,
        loading: false,
        error: null,
        ...(usage ? { usage } : {}),
      })
      if (!Object.values(rows).some(row => row.refreshing)) observation.finish()
      await settle()
    },
    async preflight(answer: (selections: DownloadSelection[]) => DownloadPreflight = reviewOf) {
      const call = livePreflight()
      call.resolve(answer(call.selections))
      await settle()
      return call
    },
    async failPreflight(message: string) {
      const call = livePreflight()
      call.reject(new Error(message))
      await settle()
      return call
    },
    delays: () => timers.filter(timer => !timer.cancelled).map(timer => timer.ms),
    bumpRevision() {
      revision++
      for (const listener of revisionListeners) listener()
    },
  }
}

const ids = (rows: { id: string }[]) => rows.map(row => row.id)

test('a release a file-list search can look for counts as eligible for Usenet', async () => {
  const results = ['unsearched', 'unverified', 'fallback', 'ruled-out', 'proven'].map(key =>
    season(key, [privateRelease]),
  )
  const w = world(results, PROWLARR)
  w.answers.unsearched = usenetRow('not_checked', { search: 'prowlarr' })
  w.answers.unverified = usenetRow('unverified', { search: 'prowlarr' })
  w.answers.fallback = usenetRow('no_match', { fallback: 'prowlarr' })
  w.answers['ruled-out'] = usenetRow('no_match', { search: 'prowlarr' })
  w.answers.proven = usenetRow('available', { search: 'prowlarr' })
  w.sync()
  assert.deepEqual(ids(w.view().ready), [], 'Nothing private is offered before availability is known')
  assert.equal(w.view().emptyText, 'Checking whether these upgrades are available on Usenet…')
  await w.observe()
  assert.deepEqual(ids(w.view().ready), ['fallback::all', 'proven::all', 'unsearched::all', 'unverified::all'])
  assert.deepEqual(ids(w.view().blocked), ['ruled-out::all'], 'A search that found nothing leaves the row unavailable')
  assert.equal(w.view().counts.unavailable, 1)
})

test('without SABnzbd, or in torrent-only mode, private releases are never offered or looked up', async () => {
  for (const config of [
    { ...PROWLARR, sabnzbd_url: '' },
    { ...PROWLARR, download_mode: 'torrent_only' as const },
  ]) {
    const w = world([season('private', [privateRelease])], config)
    w.sync()
    assert.equal(w.observations.length, 0, 'Usenet is not asked')
    assert.deepEqual(ids(w.view().ready), [])
    assert.deepEqual(ids(w.view().blocked), ['private::all'])
    assert.equal(w.view().view, 'unavailable', 'A review with nothing eligible opens on what is unavailable')
  }
})

test('bulk review offers torrents as the download mode and Prowlarr coverage allow', () => {
  const results = [season('public', [release()]), season('private', [privateRelease])]
  const ready = (config: Config) => {
    const w = world(results, config)
    w.sync()
    return ids(w.view().ready)
  }
  const covered = { ...REACHABLE, prowlarr_coverage: { trackers: ['AB'], usenet: false } }
  assert.deepEqual(ready(covered), ['private::all', 'public::all'])
  assert.deepEqual(ready({ ...covered, prowlarr_coverage: { trackers: [], usenet: false } }), ['public::all'])
  assert.deepEqual(ready({ ...covered, download_mode: 'usenet_only' }), [])
})

test('a plan starts empty, and only selection edits save it, including a release still to be chosen', () => {
  const results = [season('one', [release()]), season('two', [release(), release({ releaseGroup: 'Other' })])]
  const w = world(results, { ...USENET, download_mode: 'torrent_only' }, { picks: NO_PICKS })
  w.sync()
  assert.deepEqual(
    w.view().ready.map(row => row.included),
    [false, false],
  )
  assert.equal(w.delays().length, 0, 'An empty plan is not checked with the server')
  assert.equal(w.view().plan.checking, false)
  assert.equal(w.view().start.title, 'Select at least one upgrade first')
  w.review.dispatch({ type: 'expand', row: 'two::all' })
  w.review.dispatch({ type: 'acknowledge', what: 'disk_space', value: true })
  w.review.dispatch({ type: 'refresh' })
  assert.equal(w.saved.length, 0)
  w.review.dispatch({ type: 'include-rows', rows: ['one::all', 'two::all'], included: true })
  assert.equal(w.picks().size, 2)
  assert.equal(w.picks().get('two::all')?.identity, null)
  assert.equal(w.row('two::all').choice?.pending, true)
  assert.equal(w.view().confirmation, null)
  w.review.dispatch({ type: 'include-rows', rows: ['one::all', 'two::all'], included: false })
  assert.equal(w.picks().size, 0)
  assert.equal(w.view().plan.selectionCount, 0)
})

test('choosing a release adds its row to the plan', async () => {
  const results = [season('show', [release(), release({ releaseGroup: 'Other', info_hashes: ['b'.repeat(40)] })])]
  const w = world(results, { ...USENET, download_mode: 'torrent_only' }, { picks: NO_PICKS })
  w.sync()
  w.review.dispatch({ type: 'choose', row: 'show::all', option: 1 })
  assert.equal(w.row('show::all').included, true)
  assert.equal((await w.preflight()).selections[0].release, 1)
})

test('picks changed in another tab show up without disturbing what this tab has open', () => {
  const results = [season('one', [release()]), season('two', [release(), release({ releaseGroup: 'Other' })])]
  const w = world(results, { ...USENET, download_mode: 'torrent_only' }, { picks: NO_PICKS })
  w.sync()
  w.review.dispatch({ type: 'expand', row: 'two::all' })
  w.review.dispatch({ type: 'view', view: 'unavailable' })
  w.sync({ picks: everyUpgrade([results[0]]) })
  assert.equal(w.row('one::all').included, true)
  assert.equal(w.row('two::all').choice?.expanded, true)
  assert.equal(w.view().view, 'unavailable')
  w.sync({ picks: NO_PICKS })
  assert.equal(w.row('one::all').included, false)
})

test('a title counts its planned upgrades, leaving out outdated picks', () => {
  const seasons = [season('one', [release()]), season('two', [release()])]
  assert.equal(plannedUpgrades(seasons, NO_PICKS), 0)
  assert.equal(plannedUpgrades(seasons, everyUpgrade([seasons[0]])), 1)
  assert.equal(plannedUpgrades(seasons, everyUpgrade(seasons)), 2)
  const replaced = [season('one', [release({ releaseGroup: 'Replacement', url: 'https://nyaa.si/view/999' })])]
  assert.equal(plannedUpgrades(replaced, everyUpgrade([seasons[0]])), 0)
})

describe('a scan after a release was planned', () => {
  isolateScans({ beforeEach, afterEach })

  test('the planned release stays planned while SeaDex lists it, whatever the season’s best group is', async () => {
    const picked = seasonCandidate('SubsPlease', 1, 'a')
    const library = scannedLibrary([{ title: 'Show', releases: [picked] }])
    await library.scan()
    const [before] = libraryResults([library.season('Show')])
    const picks = everyUpgrade([before])

    library.list('Show', [picked, seasonCandidate('LostYears', 2, 'b')])
    await library.scan()
    const [after] = libraryResults([library.season('Show')])
    assert.notEqual(after.key, before.key)
    assert.deepEqual(outdatedPicks(picks, [after]), [])
    assert.equal(plannedUpgrades([after], picks), 1)

    library.list('Show', [seasonCandidate('LostYears', 2, 'b')])
    await library.scan()
    const [replaced] = libraryResults([library.season('Show')])
    assert.equal(outdatedPicks(picks, [replaced]).length, 1, 'A release SeaDex dropped is still reported')
  })

  test('a planned row follows its season through AniList adding a cour and dropping it again', async () => {
    const releases = [seasonCandidate('SubsPlease', 1, 'a'), seasonCandidate('LostYears', 2, 'b')]
    const library = scannedLibrary(
      [{ title: 'Show', releases, cours: { counts: [12], secondReleases: [seasonCandidate('Later', 2, 'c')] } }],
      { release_preferences: { ...DEFAULT_RELEASE_PREFERENCES } },
    )
    const scanned = async (...counts: number[]) => {
      library.countCours('Show', counts)
      await library.scan()
      return libraryResults([library.season('Show')])
    }
    const before = await scanned(12)
    const [row] = planRows(before[0])
    assert.deepEqual([row.part, row.options.length], ['', 2])
    const [option] = row.options
    const picks: PlanPicks = new Map([[row.id, planPick(before[0], row, option, 'torrent')]])
    const group = option.release.releaseGroup
    const after = await scanned(12, 12)
    const undecided = new Map([[row.id, planPick(before[0], row, undefined)]])
    assert.deepEqual(outdatedPicks(undecided, before), [])
    assert.deepEqual(outdatedPicks(undecided, after), [{ id: row.id, label: 'Show · S01' }])

    const moved = currentPicks(picks, after)
    assert.deepEqual(outdatedPicks(picks, after), [])
    assert.deepEqual(
      [...moved].map(([id, { label, protocol }]) => [id, label, protocol]),
      [['Sonarr:42@1:1::Cour 1', `Show · S01 · Cour 1 · ${group}`, 'torrent']],
    )
    const w = world(after, { ...USENET, download_mode: 'torrent_only' }, { picks: moved, listed: moved })
    w.sync()
    assert.deepEqual(
      w.view().ready.map(ready => [ready.included, ready.release?.releaseGroup]),
      [[true, group]],
    )
    assert.deepEqual([...currentPicks(moved, await scanned(12))], [...picks], 'The season is one part again')
  })

  test('the planned release stays planned while another listed release lacks an episode', async () => {
    const picked = seasonCandidate('SubsPlease', 1, 'a')
    const lacking = seasonCandidate('LostYears', 2, 'b')
    lacking.source_files = lacking.source_files!.slice(0, 11)
    const library = scannedLibrary([{ title: 'Show', releases: [picked] }])
    const scanned = async () => {
      await library.scan()
      return libraryResults([library.season('Show')])
    }
    const before = await scanned()
    const picks = everyUpgrade(before)

    library.list('Show', [picked, lacking])
    const after = await scanned()
    assert.notEqual(planRows(after[0])[0].id, planRows(before[0])[0].id, 'The row names its episodes now')
    assert.deepEqual(outdatedPicks(picks, after), [])
    const moved = currentPicks(picks, after)
    assert.equal(plannedUpgrades(after, moved), 1)
    assert.equal(currentPicks(moved, after), moved, 'A plan that needs no change stays the same object')

    const w = world(after, { ...USENET, download_mode: 'torrent_only' }, { picks: moved, listed: moved })
    w.sync()
    assert.deepEqual(
      w.view().ready.map(row => [row.release?.releaseGroup, row.included]),
      [['SubsPlease', true]],
    )
    assert.deepEqual(w.view().outdated, [])

    library.list('Show', [picked])
    assert.deepEqual([...currentPicks(moved, await scanned())], [...picks], 'Its row is named by the season again')

    library.list('Show', [lacking])
    assert.deepEqual(
      outdatedPicks(moved, await scanned()).map(({ label }) => label),
      ['Show · S01 · SubsPlease'],
      'A release SeaDex dropped is still reported',
    )
  })
})

test('a renewed plan is sent only when it still downloads the same', async () => {
  const w = world([season('one', [release()])], { ...USENET, download_mode: 'torrent_only' })
  w.sync()
  await w.preflight()
  w.submit({ busy: true })
  const same = w.review.renew()
  w.preflights.at(-1)!.resolve(reviewOf(w.preflights.at(-1)!.selections, { plan_id: 'renewed' }))
  assert.equal(await same, 'renewed')
  const grown = w.review.renew()
  w.preflights.at(-1)!.resolve(reviewOf(w.preflights.at(-1)!.selections, { total_new_bytes: 900 }))
  assert.equal(await grown, null)
  const full = w.review.renew()
  w.preflights.at(-1)!.resolve(reviewOf(w.preflights.at(-1)!.selections, { requires_space_ack: true }))
  assert.equal(await full, null, 'Free space that ran out meanwhile needs its own acknowledgement')
})

test('a confirmation given for unknown free space does not send a renewed plan whose disk is now too small', async () => {
  const w = world([season('one', [release()])], { ...USENET, download_mode: 'torrent_only' })
  const check = (sufficient: DiskSpaceCheck['sufficient'], free_bytes: number | null): Partial<DownloadPreflight> => ({
    requires_space_ack: true,
    disk_space: [
      {
        client: 'qbittorrent',
        path: '/anime',
        categories: ['anime'],
        required_bytes: 100,
        unknown_units: 0,
        free_bytes,
        sufficient,
      },
    ],
  })
  const confirmed = async (first: Partial<DownloadPreflight>) => {
    w.sync()
    await w.preflight(selections => reviewOf(selections, first))
    w.review.dispatch({ type: 'acknowledge', what: 'disk_space', value: true })
  }
  const renewedAs = (next: Partial<DownloadPreflight>) => {
    const renewed = w.review.renew()
    const { selections, resolve } = w.preflights.at(-1)!
    resolve(reviewOf(selections, { plan_id: 'renewed', ...next }))
    return renewed
  }
  await confirmed(check(null, null))
  assert.equal(await renewedAs(check(null, null)), 'renewed')
  assert.equal(await renewedAs(check(false, 1)), null, 'The summary has to show that the disk is now too small')

  w.review.dispatch({ type: 'refresh' })
  await confirmed(check(false, 50))
  assert.equal(await renewedAs(check(false, 40)), 'renewed', 'The shortage was already confirmed')
})

test('edits in a narrower scope keep picks outside it', () => {
  const one = season('one', [release()])
  const w = world([one, season('two', [release()])], USENET)
  w.sync()
  w.sync({ results: [one] })
  w.review.dispatch({ type: 'include', row: 'one::all', included: false })
  assert.deepEqual([...w.picks().keys()], ['two::all'])
})

test('a saved plan follows release identity across reordered results and leaves other titles out', async () => {
  const first = release()
  const second = release({ releaseGroup: 'Other', size: 800, info_hashes: ['b'.repeat(40)] })
  const w = world([season('Show', [first, second]), season('Another', [first])], USENET)
  w.sync()
  w.review.dispatch({ type: 'choose', row: 'Show::all', option: 1 })
  w.review.dispatch({ type: 'pick', row: 'Show::all', protocol: 'torrent' })
  w.review.dispatch({ type: 'include', row: 'Another::all', included: false })
  const picks = w.picks()
  assert.equal(picks.size, 1)
  w.sync({ open: false })
  const reordered = [season('Show', [second, first]), season('Another', [first])]
  w.sync({ results: reordered, listed: picks })
  assert.deepEqual(ids(w.view().ready), ['Show::all'])
  assert.equal(w.row('Show::all').release?.releaseGroup, 'Other')
  assert.equal(w.row('Show::all').current, 'Old group')
  assert.equal(w.view().plan.growth, 400)
  const { selections } = await w.preflight()
  assert.deepEqual(
    selections.map(({ key, release, protocol }) => [key, release, protocol]),
    [['Show', 0, 'torrent']],
  )
  w.sync({ listed: undefined })
  assert.equal(w.view().ready.length, 2)
  w.sync({ results: [season('Show', [first])] })
  assert.deepEqual(w.view().outdated, [{ id: 'Show::all', label: 'Show · S01 · Other' }])
  assert.equal(w.view().plan.selectionCount, 0)
  assert.equal(w.view().confirmation, null)
  w.sync({ results: [], library: [] })
  assert.deepEqual(w.view().outdated, [], 'Results that are not loaded say nothing about a pick')
  w.sync({ results: [season('Show', [first])] })
  w.review.dispatch({ type: 'forget', rows: ['Show::all'] })
  assert.deepEqual([w.view().outdated, w.picks().size], [[], 0])
})

test('bulk review never offers Usenet for a split season whose release covers more than that season', async () => {
  const usenetOnly = { ...USENET, download_mode: 'usenet_only' as const }
  const whole = release({ selected_files: ['Show - 01.mkv'], whole_release: { seasons: [1, 2], held: [] } })
  const w = world([season('split', [whole], { split_seasons: [1, 2] }), season('ordinary', [whole])], usenetOnly)
  w.answers.split = usenetRow('available')
  w.answers.ordinary = usenetRow('available')
  w.sync()
  await w.observe()
  assert.deepEqual(ids(w.view().ready), ['ordinary::all'])
  assert.deepEqual(ids(w.view().blocked), ['split::all'])
})

test('an unavailable row says what rules its releases out, and calls only private ones private', async () => {
  const usenetOnly: Config = { ...USENET, download_mode: 'usenet_only' }
  const sourceless = release({ releaseGroup: 'Bare', info_hashes: [] })
  const narrowed = (changes: Partial<Release> = {}) =>
    release({
      selected_files: ['Show - 02.mkv'],
      episode_selection: { covered: [1, 2], held: [1], target: [], wanted: [2], scope: 'narrowed' },
      ...changes,
    })
  const label = async (config: Config, releases: Release[], answer?: Answer, changes: SeasonFields = {}) => {
    const w = world([season('show', releases, changes)], config)
    if (answer) w.answers.show = answer
    w.sync()
    if (answer) await w.observe()
    const [row] = w.view().blocked
    return row?.sources.label
  }
  const none = usenetRow('no_match')
  const split = { split_seasons: [1, 2] }
  const whole = release({ whole_release: { seasons: [1, 2], held: [] } })

  assert.equal(await label(usenetOnly, [release()], none), 'No Usenet copy · Group A')
  for (const [state, says] of [
    ['not_checked', 'Usenet not checked'],
    ['processing', 'Not on Usenet yet'],
    ['lookup_failed', 'Usenet lookup failed'],
  ] as const)
    assert.equal(await label(usenetOnly, [release()], usenetRow(state)), `${says} · Group A`)
  assert.equal(await label(usenetOnly, [release()]), 'Usenet not checked · Group A')
  assert.equal(await label(usenetOnly, [whole], undefined, split), 'Torrent only · Group A')
  assert.equal(await label(usenetOnly, [narrowed()]), 'Torrent only · Group A')
  assert.equal(await label({ ...usenetOnly, sabnzbd_url: '' }, [release()]), 'Usenet unavailable · Group A')
  assert.equal(await label({ ...usenetOnly, animetosho_enabled: false }, [release()]), 'Usenet unavailable · Group A')
  assert.equal(await label(usenetOnly, [sourceless]), 'Usenet unavailable · Bare')
  assert.equal(
    await label({ ...usenetOnly, tracker_mode: 'private' }, [privateRelease]),
    'Usenet unavailable · Group A',
  )
  assert.equal(
    await label({ ...PROWLARR, download_mode: 'usenet_only', tracker_mode: 'public' }, [privateRelease]),
    'Usenet unavailable · Group A',
    'Release preferences leave private trackers out',
  )
  const second = release({ releaseGroup: 'Group B', info_hashes: ['b'.repeat(40)] })
  assert.equal(await label(usenetOnly, [release(), second], none), 'No Usenet copy · Group A · Group B')
  const target = { ...privateRelease, releaseGroup: 'Target', target: true, dual_audio: true }
  assert.equal(await label(usenetOnly, [release(), target], none), 'Unavailable · Target · Group A')

  const torrentOnly: Config = { ...USENET, download_mode: 'torrent_only' }
  const privateLabel = `Private: ${privateRelease.releaseGroup}`
  assert.equal(await label(torrentOnly, [privateRelease]), privateLabel)
  assert.equal(await label(USENET, [privateRelease]), privateLabel)
  assert.equal(await label(PROWLARR, [privateRelease], none), privateLabel, 'Prowlarr covers no indexer for it')
  assert.equal(
    await label(torrentOnly, [narrowed(privateRelease)]),
    privateLabel,
    'no torrent can fetch the episodes either',
  )
})

test('a pending Usenet check sends a release over Usenet, and a picked Torrent stands', async () => {
  const w = world([season('pending', [privateRelease])], PROWLARR)
  w.answers.pending = usenetRow('not_checked', { search: 'prowlarr' })
  w.sync()
  await w.observe()
  assert.deepEqual(w.row('pending::all').method?.usenet, {
    checked: true,
    disabled: false,
    title: 'Search and check Usenet for this release, and send it to SABnzbd when a copy is found',
  })
  assert.deepEqual(
    w.observations.at(-1)?.verify.map(row => row.key),
    ['pending'],
    'A row going over Usenet is checked',
  )
  w.review.dispatch({ type: 'pick', row: 'pending::all', protocol: 'torrent' })
  assert.equal(w.row('pending::all').method?.torrent.checked, true, 'a choice stands')
  assert.equal(w.row('pending::all').method?.torrent.disabled, true, 'though no torrent can be sent')
})

test('a cour is sized by its own files and noted by its own SeaDex notes, and an unknown size is said so', () => {
  const second = { info_hashes: ['c'.repeat(40)], releaseGroup: 'Other' }
  const cours = librarySeason({
    ...scannedSeason('cours', [
      release({ part: 'Cour 1' }),
      release({ part: 'Cour 2' }),
      release({ part: 'Cour 3' }),
      release({ part: 'Cour 3', ...second }),
    ]),
    local_size: 900,
    notes: 'Use the BD.',
    precise_part_ownership: true,
    parts: [
      { key: 'Cour 1', localSize: 400, notes: 'Use the BD.' },
      { key: 'Cour 2' },
      { key: 'Cour 3', localSize: 500 },
    ],
  })
  const w = world([cours], { ...USENET, download_mode: 'torrent_only' })
  w.sync()
  assert.deepEqual(w.row('cours::Cour 1').sizes, { local: '400 B', size: '1000 B' })
  assert.deepEqual(w.row('cours::Cour 2').sizes, { local: 'Unknown', size: '1000 B' })
  assert.equal(w.row('cours::Cour 3').choice?.note, 'No release note provided.', "Another cour's notes are not its own")
})

test('a lone release is picked; a choice waits for the person unless preferences name a target', async () => {
  const target = release({ releaseGroup: 'Target', target: true, size: 3000 })
  const other = release({ releaseGroup: 'Other', info_hashes: ['c'.repeat(40)] })
  const results = [season('lone', [release()]), season('choice', [other, target], { notes: 'Pick the BD.' })]
  const w = world(results, { ...USENET, download_mode: 'torrent_only' })
  w.sync()
  const choice = w.row('choice::all')
  assert.equal(choice.choice?.pending, true)
  assert.equal(choice.release, null)
  assert.equal(choice.method, null, 'A row without a release has no method to pick')
  assert.equal(choice.choice?.note, 'Pick the BD.')
  assert.equal(w.row('lone::all').release?.releaseGroup, 'Group A')
  assert.deepEqual(w.row('lone::all').sizes, { local: '400 B', size: '1000 B' })
  assert.equal(w.view().footer?.pendingChoices, 1)
  const call = await w.preflight()
  assert.deepEqual(
    call.selections.map(selection => selection.key),
    ['lone'],
    'An unresolved choice is not reviewed',
  )
  assert.equal(w.view().start.disabled, true, 'An unresolved choice blocks the batch')
  assert.equal(w.view().confirmation, null)

  w.review.dispatch({ type: 'expand', row: 'choice::all' })
  assert.equal(w.row('choice::all').choice?.expanded, true)
  w.review.dispatch({ type: 'choose', row: 'choice::all', option: 1 })
  assert.equal(w.row('choice::all').release?.releaseGroup, 'Target')
  await w.preflight()
  assert.equal(w.view().start.disabled, false)
  assert.equal(w.view().confirmation?.planId, 'plan:lone/torrent,choice/torrent')

  w.review.dispatch({ type: 'include', row: 'lone::all', included: false })
  const without = await w.preflight()
  assert.deepEqual(
    without.selections.map(selection => selection.key),
    ['choice'],
  )

  const preferred = world(results, { ...USENET, download_mode: 'torrent_only' }, { preferTarget: true })
  preferred.sync()
  assert.equal(preferred.row('choice::all').release?.releaseGroup, 'Target', 'The preferred target is picked')
  assert.equal(preferred.view().footer?.pendingChoices, 0)
})

test('a private dual-audio target is picked, and the public best release beside it can be chosen instead', () => {
  const dub: Release = { ...privateRelease, kind: 'alt', releaseGroup: 'Dub', dual_audio: true, target: true }
  const results = [season('dub', [dub, release({ releaseGroup: 'Remux' })])]
  for (const config of [REACHABLE, { ...USENET, download_mode: 'torrent_only' as const }]) {
    const w = world(results, config, { preferTarget: true })
    w.sync()
    assert.equal(w.row('dub::all').release?.releaseGroup, 'Dub', 'Never the other release without asking')
    w.review.dispatch({ type: 'choose', row: 'dub::all', option: 1 })
    assert.equal(w.row('dub::all').release?.releaseGroup, 'Remux')
  }
})

test('the review is reviewed by the server once the selection settles, with what it asks acknowledged', async () => {
  const w = world([season('one', [release()]), season('two', [release()])], {
    ...USENET,
    download_mode: 'torrent_only',
  })
  w.sync()
  assert.equal(w.preflights.length, 0, 'The server is asked only once the selection settles')
  assert.equal(w.view().plan.checking, true)
  w.review.dispatch({ type: 'include', row: 'one::all', included: false })
  assert.equal(w.delays().length, 1, 'A change restarts the wait')
  await w.preflight(selections => reviewOf(selections, { requires_whole_ack: true, requires_space_ack: true }))
  assert.equal(w.view().plan.checking, false)
  assert.equal(w.view().start.disabled, true, 'Acknowledgements are required first')
  w.review.dispatch({ type: 'acknowledge', what: 'whole_source', value: true })
  assert.equal(w.view().start.disabled, true, 'The space still needs its own')
  w.review.dispatch({ type: 'acknowledge', what: 'whole_source', value: false })
  w.review.dispatch({ type: 'acknowledge', what: 'disk_space', value: true })
  assert.equal(w.view().start.disabled, true, 'The whole source still needs its own')
  w.review.dispatch({ type: 'acknowledge', what: 'whole_source', value: true })
  assert.deepEqual(w.view().confirmation, {
    planId: 'plan:two/torrent',
    rows: ['two::all'],
    acknowledge: { whole_source: true, disk_space: true },
  })
  w.review.dispatch({ type: 'include', row: 'one::all', included: true })
  assert.equal(w.view().plan.preflight, null, 'A changed selection is reviewed again')
  assert.equal(w.view().plan.wholeSource, false, 'and its acknowledgements start over')
})

test('a failed server review is shown and blocks the batch, and refresh reviews again', async () => {
  const w = world([season('one', [release()])], { ...USENET, download_mode: 'torrent_only' })
  w.sync()
  const first = await w.failPreflight('Download clients unreachable')
  assert.equal(first.refresh, false)
  assert.equal(w.view().plan.error, 'Download clients unreachable')
  assert.equal(w.view().plan.checking, false)
  assert.deepEqual([w.view().start.disabled, w.view().start.title], [true, 'Refresh the review first'])
  w.review.dispatch({ type: 'refresh' })
  assert.equal(w.view().plan.error, null)
  assert.equal(w.view().plan.checking, true)
  const second = await w.preflight()
  assert.equal(second.refresh, true, 'A refresh bypasses cached provider answers')
  assert.equal(w.view().start.disabled, false)
})

test('a row is verified once per review, and the review waits for the checks', async () => {
  const results = ['one', 'two'].map(key => season(key, [privateRelease]))
  const w = world(results, PROWLARR)
  w.answers.one = usenetRow('not_checked', { search: 'prowlarr' })
  w.answers.two = usenetRow('unverified', { search: 'prowlarr' })
  w.sync()
  await w.observe()
  const asking = w.observations.at(-1)
  assert.deepEqual(
    asking?.verify.map(row => row.key),
    ['one', 'two'],
  )
  assert.equal(w.preflights.length, 0)
  assert.equal(w.delays().length, 0, 'The server review waits for the checks')
  assert.match(w.view().notices.checks ?? '', /^Checking 2 releases on Usenet\./)
  w.answers.one = usenetRow('not_checked', { search: 'prowlarr', refreshing: true })
  w.answers.two = usenetRow('unverified', { search: 'prowlarr', refreshing: true })
  await w.observe([{ indexer: 'Geek', fetches_left: 17 }])
  assert.equal(w.view().notices.usage, 'NZB checks left today: Geek: 17 left')

  w.answers.one = usenetRow('no_match', { search: 'prowlarr' })
  w.answers.two = (row: AvailabilityRow) => ({
    ...usenetRow('unverified', { search: 'prowlarr' })(row),
    hashes: [{ hash: 'files:x', state: 'unverified', provider: 'prowlarr', error: LIMIT }],
  })
  await w.observe()
  assert.equal(w.view().notices.checks, null)
  const observed = w.observations.length
  assert.deepEqual(ids(w.view().ready), ['two::all'], 'A search that found nothing leaves the batch')
  await w.preflight(selections =>
    reviewOf(selections, { blocked: [{ key: 'two', release: 0, code: 'not_verified', reason: LIMIT }] }),
  )
  assert.equal(w.observations.length, observed, 'Nothing is asked again')
  assert.equal(w.row('two::all').skipped, true)
  assert.deepEqual(
    w.row('two::all').notes,
    [],
    'A check the daily limit held back is said once, by the availability line',
  )
})

test('a check for a row switched to Torrent is cancelled, and closing cancels the checks still queued', async () => {
  const w = world(
    ['one', 'two'].map(key => season(key, [privateRelease])),
    REACHABLE,
  )
  w.answers.one = usenetRow('not_checked', { search: 'prowlarr' })
  w.answers.two = usenetRow('not_checked', { search: 'prowlarr' })
  w.sync()
  await w.observe()
  assert.equal(w.row('one::all').method?.torrent.checked, true, 'A torrent that works is the default')
  assert.equal(w.observations.length, 1, 'and is not checked on Usenet')
  w.review.dispatch({ type: 'pick-all', protocol: 'usenet' })
  assert.deepEqual(
    w.observations.at(-1)?.verify.map(row => row.key),
    ['one', 'two'],
  )
  w.answers.one = usenetRow('not_checked', { search: 'prowlarr', refreshing: true })
  w.answers.two = usenetRow('not_checked', { search: 'prowlarr', refreshing: true })
  await w.observe()
  w.review.dispatch({ type: 'pick', row: 'two::all', protocol: 'torrent' })
  assert.deepEqual(
    w.observations.at(-1)?.cancel.map(row => row.key),
    ['two'],
  )
  await w.observe()
  w.review.dispatch({ type: 'pick', row: 'two::all', protocol: 'usenet' })
  assert.deepEqual(
    w.observations.at(-1)?.verify.map(row => row.key),
    ['two'],
  )
  w.sync({ open: false })
  assert.deepEqual(
    w.cancelled
      .at(-1)
      ?.map(row => row.key)
      .sort(),
    ['one', 'two'],
    'Closing names every check it started that may still be queued',
  )
  assert.ok(
    w.observations.every(observation => observation.signal.aborted),
    'Closing stops the observation',
  )
})

test('refresh bypasses cached answers and lets rows be checked once more', async () => {
  const w = world([season('one', [privateRelease])], PROWLARR)
  w.answers.one = usenetRow('unverified', { search: 'prowlarr' })
  w.sync()
  await w.observe()
  assert.equal(w.observations.at(-1)?.verify.length, 1)
  await w.observe()
  const before = w.observations.length
  await w.preflight()
  assert.equal(w.observations.length, before, 'A check that proved nothing is not repeated')
  const replaced = w.observations.at(-1)
  w.review.dispatch({ type: 'refresh' })
  assert.equal(replaced?.signal.aborted, true, 'The observation before the refresh stops polling')
  const refreshed = w.observations.at(-1)
  assert.equal(refreshed?.refresh, true)
  assert.deepEqual(
    refreshed?.verify.map(row => row.key),
    ['one'],
  )
})

test('a Usenet choice whose source went away stays chosen until the person resolves it', async () => {
  const w = world([season('public', [release()]), season('private', [privateRelease])], PROWLARR)
  w.answers.public = usenetRow('available')
  w.answers.private = usenetRow('available')
  w.sync()
  await w.observe()
  w.review.dispatch({ type: 'pick-all', protocol: 'usenet' })
  assert.equal(w.row('public::all').method?.usenet?.checked, true)
  w.answers.public = usenetRow('no_match')
  w.answers.private = usenetRow('no_match', { search: 'prowlarr' })
  w.bumpRevision()
  await w.observe()
  const row = w.row('public::all')
  assert.deepEqual(
    { checked: row.method?.usenet?.checked, disabled: row.method?.usenet?.disabled },
    { checked: true, disabled: true },
  )
  assert.deepEqual(row.notes, ['Selected Usenet source is unavailable. Choose Torrent or exclude this release.'])
  assert.equal(w.view().footer?.unavailableChoices, 2)
  assert.equal(w.view().presets.usenet, false)
  assert.equal(w.view().start.disabled, true)
  assert.equal(w.view().start.title, 'Choose another method or exclude unavailable Usenet choices')

  w.review.dispatch({ type: 'pick', row: 'public::all', protocol: 'torrent' })
  assert.equal(w.view().footer?.unavailableChoices, 1)
  const blocked = w.view().blocked.find(entry => entry.id === 'private::all')
  assert.deepEqual(blocked?.exclusion, { included: true, usenet: true, awaited: false })
  w.review.dispatch({ type: 'include', row: 'private::all', included: false })
  assert.equal(w.view().footer?.unavailableChoices, 0)
  assert.deepEqual(w.view().blocked.find(entry => entry.id === 'private::all')?.exclusion, {
    included: false,
    usenet: true,
    awaited: false,
  })
})

test('a Usenet choice the server blocks too is counted once, and not also as a row to be skipped', async () => {
  const w = world([season('missing', [release()]), season('owned', [release()])], USENET)
  w.answers.missing = usenetRow('no_match')
  w.answers.owned = usenetRow('available')
  w.sync()
  w.review.dispatch({ type: 'pick', row: 'missing::all', protocol: 'usenet' })
  await w.observe()
  await w.preflight(selections =>
    reviewOf(selections, {
      blocked: [
        { key: 'missing', release: 0, code: 'no_match', reason: 'Not found on Usenet indexers.' },
        { key: 'owned', release: 0, code: 'owned', reason: 'Already in the library' },
      ],
    }),
  )
  assert.deepEqual(
    w.view().skipped.map(row => row.title),
    ['owned'],
  )
  assert.equal(w.view().counts.unavailable, 1)
  assert.equal(w.row('missing::all').needsAttention, true)
  assert.deepEqual(w.view().footer, { pendingChoices: 0, unavailableChoices: 1, skipped: 1 })
})

test('saved Usenet choices wait for their first answer before they are called unavailable', async () => {
  const results = [season('public', [release()]), season('private', [privateRelease])]
  const picks: PlanPicks = new Map(
    [...everyUpgrade(results)].map(([id, pick]) => [id, { ...pick, protocol: 'usenet' as const }]),
  )
  const w = world(results, PROWLARR, { picks })
  w.answers.public = usenetRow('no_match')
  w.answers.private = usenetRow('available', { search: 'prowlarr' })
  w.sync()
  assert.equal(w.view().footer?.unavailableChoices, 0)
  assert.deepEqual([w.row('public::all').needsAttention, w.row('public::all').notes], [false, []])
  assert.deepEqual(w.view().blocked[0].exclusion, { included: true, usenet: true, awaited: true })
  assert.deepEqual([w.view().start.disabled, w.view().start.title], [true, 'Waiting for the Usenet check to finish'])
  await w.observe()
  assert.equal(w.view().footer?.unavailableChoices, 1)
  assert.equal(w.row('public::all').needsAttention, true)

  const off = world([results[0]], { ...USENET, sabnzbd_url: '' }, { picks })
  off.sync()
  assert.equal(off.view().footer?.unavailableChoices, 1, 'Without SABnzbd no answer is coming')
})

test('All torrents leaves the releases only Usenet can fetch on Usenet', async () => {
  const w = world([season('public', [release()]), season('private', [privateRelease])], PROWLARR)
  w.answers.public = usenetRow('available')
  w.answers.private = usenetRow('available', { search: 'prowlarr' })
  w.sync()
  await w.observe()
  const chosen = () => (['public::all', 'private::all'] as const).map(id => w.row(id).method?.torrent.checked)
  w.review.dispatch({ type: 'pick-all', protocol: 'usenet' })
  assert.deepEqual(chosen(), [false, false])
  w.review.dispatch({ type: 'pick-all', protocol: 'torrent' })
  assert.deepEqual(chosen(), [true, false])
})

test('picks survive a configuration reload, new results and reopening the plan', async () => {
  const target = release({ releaseGroup: 'Target', size: 3000 })
  const results = [season('choice', [release(), target])]
  const config = { ...USENET, download_mode: 'torrent_only' as const }
  const w = world(results, config)
  w.sync()
  w.review.dispatch({ type: 'choose', row: 'choice::all', option: 1 })
  w.review.dispatch({ type: 'expand', row: 'choice::all' })
  w.sync({ sendRoutes: browserSendRoutes({ ...config }) })
  assert.equal(w.row('choice::all').release?.releaseGroup, 'Target', 'The choice stays')
  assert.equal(w.row('choice::all').choice?.expanded, true)

  w.sync({ results: [...results] })
  assert.equal(w.row('choice::all').release?.releaseGroup, 'Target', 'New results keep the saved pick')
  assert.equal(w.row('choice::all').choice?.expanded, true)

  w.sync({ open: false })
  w.sync({ open: true })
  assert.equal(w.row('choice::all').release?.releaseGroup, 'Target', 'Returning to the same plan keeps the choice')
})

test('a row a configuration reload makes eligible gets its default pick', async () => {
  const w = world([season('public', [release()]), season('private', [privateRelease])], {
    ...PROWLARR,
    download_mode: 'torrent_only',
  })
  w.sync()
  w.review.dispatch({ type: 'include', row: 'public::all', included: false })
  assert.deepEqual(ids(w.view().ready), ['public::all'])
  w.sync({ sendRoutes: browserSendRoutes({ ...REACHABLE, download_mode: 'torrent_only' }) })
  assert.deepEqual(ids(w.view().ready), ['private::all', 'public::all'])
  assert.equal(w.row('public::all').included, false, 'The other rows keep their picks')
  const call = await w.preflight()
  assert.deepEqual(
    call.selections.map(selection => selection.key),
    ['private'],
    'The newly eligible row has its lone release picked',
  )
})

test('a planned NZB carries its proof, and the rows the server skips say why', async () => {
  const results = [season('show', [release()]), season('skipped', [release()])]
  const w = world(results, USENET)
  w.answers.show = usenetRow('available')
  w.answers.skipped = usenetRow('available')
  w.sync()
  await w.observe()
  w.review.dispatch({ type: 'pick-all', protocol: 'usenet' })
  await w.preflight(selections =>
    reviewOf(selections, {
      units: [unit(selections[0], { provider: 'prowlarr', proof: 'near_exact' })],
      blocked: [{ key: 'skipped', release: 0, code: 'owned', reason: 'Already in the library' }],
    }),
  )
  assert.equal(w.row('show::all').usenet?.planned, 'near_exact')
  assert.equal(w.row('skipped::all').skipped, true)
  assert.deepEqual(w.row('skipped::all').notes, ['Already in the library'])
  assert.deepEqual(w.view().skipped, [
    {
      titleKey: w.row('skipped::all').titleKey,
      id: 'skipped\u00000',
      title: 'skipped',
      season: 'S01',
      reason: 'Already in the library',
    },
  ])
  assert.equal(w.view().footer?.skipped, 1)
})

test('the unavailable rows are those the browser rules out and those the server blocks, each counted once', async () => {
  const results = [
    season('one', [release()]),
    season('two', [release()]),
    season('pa', [privateRelease]),
    season('pb', [privateRelease]),
  ]
  const held = { release: 0, code: 'owned' as const, reason: 'Already in the library' }
  const reviewed = async (...blocked: string[]) => {
    const w = world(results, { ...USENET, download_mode: 'torrent_only' })
    w.sync()
    assert.equal(w.view().counts.unavailable, 2, 'Before the server answers, only the browser rules rows out')
    await w.preflight(selections => reviewOf(selections, { blocked: blocked.map(key => ({ key, ...held })) }))
    const { counts, blocked: ruledOut, skipped } = w.view()
    return { unavailable: counts.unavailable, listed: [...ruledOut, ...skipped].map(row => row.title) }
  }
  assert.deepEqual(await reviewed('two'), { unavailable: 3, listed: ['pa', 'pb', 'two'] })
  assert.deepEqual(
    await reviewed('two', 'pa'),
    { unavailable: 3, listed: ['pa', 'pb', 'two'] },
    'A row ruled out by both is listed and counted once',
  )
})

test('the running batch locks the picks and shows each row’s outcome', async () => {
  const w = world([season('one', [release()]), season('two', [release()])], {
    ...USENET,
    download_mode: 'torrent_only',
  })
  w.sync()
  await w.preflight()
  const job = downloadJob('job', { pending: [jobUnit('two')], added: [jobUnit('one')] })
  w.submit({ busy: true, job })
  assert.equal(w.view().stage, 'sending')
  assert.deepEqual(w.view().progress, { settled: 1, total: 2 })
  assert.deepEqual(w.row('one::all').outcome, { status: 'success', protocols: ['torrent'] })
  assert.equal(w.row('two::all').outcome.status, 'pending')
  assert.equal(w.view().footer, null)
  w.review.dispatch({ type: 'include', row: 'one::all', included: false })
  assert.equal(w.row('one::all').included, true, 'Picks cannot change while the batch runs')

  const sent = w.row('one::all')
  w.submit({ busy: false, job: { ...job, finished: true, pending: [], added: [jobUnit('one'), jobUnit('two')] } })
  assert.equal(w.row('one::all'), sent)
  assert.equal(w.row('two::all').outcome.status, 'success')
  assert.equal(w.view().stage, 'finished')
  assert.equal(w.view().plan.preflight?.plan_id, 'plan:one/torrent,two/torrent', 'The totals stay')
  assert.equal(w.preflights.length, 1, 'A finished batch is not reviewed again')
})

test('settings saved after a batch leave what it sent, and apply once the plan starts over', async () => {
  const results = [season('public', [release()]), season('private', [privateRelease])]
  const w = world(results, PROWLARR)
  for (const { key } of results) w.answers[key] = usenetRow('available', { search: 'prowlarr' })
  w.sync()
  await w.observe()
  await w.preflight()
  const job = downloadJob('job', { added: results.map(({ key }) => jobUnit(key)) })
  w.submit({ job: { ...job, finished: true } })
  const sent = () => ({
    rows: w.view().ready.map(row => row.outcome.status),
    count: w.view().plan.selectionCount,
    bytes: w.view().plan.preflight?.total_new_bytes,
  })
  const before = sent()
  assert.deepEqual(before, { rows: ['success', 'success'], count: 2, bytes: 100 })
  w.bumpRevision()
  w.sync({ open: false })
  w.sync({ sendRoutes: browserSendRoutes({ ...PROWLARR, download_mode: 'torrent_only' }) })
  assert.deepEqual(sent(), before)
  assert.equal(w.view().methodChoice, true)

  w.submit({ job: null })
  assert.equal(w.view().methodChoice, false)
  assert.deepEqual(ids(w.view().blocked), ['private::all'])
})

test('outdated picks stay listed while a batch runs', async () => {
  const results = [season('one', [release()])]
  const before = season('gone', [release({ releaseGroup: 'Gone' })])
  const gone = planPick(before, planRows(before)[0], { index: 0, release: before.releases[0] })
  const w = world(results, { ...USENET, download_mode: 'torrent_only' })
  w.sync({ picks: new Map([...w.picks(), ['gone::all', gone]]) })
  await w.preflight()
  assert.deepEqual(ids(w.view().outdated), ['gone::all'])
  w.submit({ busy: true, job: downloadJob('job', { pending: [jobUnit('one')] }) })
  assert.deepEqual(ids(w.view().outdated), ['gone::all'])
})

test('only rows chosen for Usenet that still need a search or a check are verified', async () => {
  const keys = ['unsearched', 'proven', 'ruled-out', 'failed', 'torrent']
  const w = world(
    keys.map(key => season(key, [privateRelease])),
    REACHABLE,
  )
  w.answers.unsearched = usenetRow('not_checked', { search: 'prowlarr' })
  w.answers.proven = usenetRow('available', { search: 'prowlarr' })
  w.answers['ruled-out'] = usenetRow('no_match', { search: 'prowlarr' })
  w.answers.failed = usenetRow('lookup_failed', { search: 'prowlarr' })
  w.answers.torrent = usenetRow('not_checked', { search: 'prowlarr' })
  w.sync()
  await w.observe()
  for (const key of keys.slice(0, -1)) w.review.dispatch({ type: 'pick', row: `${key}::all`, protocol: 'usenet' })
  assert.deepEqual(
    w.observations.flatMap(observation => observation.verify.map(row => row.key)),
    ['unsearched'],
    'A proven copy, a search that found nothing, a failed lookup and a row going by torrent are never checked',
  )
})

test('a reload into torrent-only mode drops the Usenet picks, so they cannot block the batch', async () => {
  const w = world([season('public', [release()])], REACHABLE)
  w.answers.public = usenetRow('available')
  w.sync()
  await w.observe()
  w.review.dispatch({ type: 'pick-all', protocol: 'usenet' })
  assert.equal(w.row('public::all').method?.usenet?.checked, true)
  w.sync({ sendRoutes: browserSendRoutes({ ...REACHABLE, download_mode: 'torrent_only' }) })
  assert.equal(w.view().footer?.unavailableChoices, 0)
  const call = await w.preflight()
  assert.deepEqual(
    call.selections.map(selection => selection.protocol),
    ['torrent'],
  )
  assert.equal(w.view().start.disabled, false)
  w.review.dispatch({ type: 'pick', row: 'public::all', protocol: 'usenet' })
  assert.equal(w.view().footer?.unavailableChoices, 0, 'A mode without a choice takes no pick')
})

test('a title toggle changes its shown rows together and keeps other rows and release choices intact', () => {
  const w = world(
    [
      season('first', [release()]),
      season('second', [release(), release({ releaseGroup: 'Other' })]),
      season('third', [release()]),
    ],
    { ...USENET, download_mode: 'torrent_only' },
  )
  w.sync()
  w.review.dispatch({ type: 'choose', row: 'second::all', option: 1 })
  const rows = ['first::all', 'second::all']
  w.review.dispatch({ type: 'include-rows', rows, included: false })
  assert.deepEqual(
    rows.map(id => w.row(id).included),
    [false, false],
  )
  assert.equal(w.row('third::all').included, true)
  w.review.dispatch({ type: 'include-rows', rows, included: true })
  assert.deepEqual(
    rows.map(id => w.row(id).included),
    [true, true],
  )
  assert.equal(w.row('second::all').release?.releaseGroup, 'Other')
})

test('an unavailable choice that was taken out stays out, and a row still being looked up can be taken out', async () => {
  const w = world([season('public', [release()]), season('private', [privateRelease])], PROWLARR)
  w.answers.public = usenetRow('available')
  w.answers.private = usenetRow('available')
  w.sync()
  await w.observe()
  w.review.dispatch({ type: 'pick-all', protocol: 'usenet' })
  w.answers.private = usenetRow('no_match', { search: 'prowlarr' })
  w.bumpRevision()
  await w.observe()
  w.review.dispatch({ type: 'include', row: 'private::all', included: false })
  w.review.dispatch({ type: 'include-rows', rows: ids(w.view().ready), included: true })
  assert.deepEqual(w.view().blocked.find(row => row.id === 'private::all')?.exclusion, {
    included: false,
    usenet: true,
    awaited: false,
  })
  assert.equal(w.view().footer?.unavailableChoices, 0)

  const loading = world([season('public', [release()]), season('private', [privateRelease])], PROWLARR)
  loading.answers.public = usenetRow('available')
  loading.answers.private = usenetRow('available')
  loading.sync()
  assert.deepEqual(ids(loading.view().ready), ['public::all'], 'The private row waits for its availability')
  assert.equal(loading.view().blocked[0].exclusion?.included, true)
  loading.review.dispatch({ type: 'include', row: 'private::all', included: false })
  await loading.observe()
  assert.equal(loading.row('private::all').included, false, 'It arrives unchecked')
})

test('the first review goes out at once on open, a scope switch and a refresh; edits wait for the selection', async () => {
  const results = [season('one', [release()]), season('two', [release()])]
  const w = world(results, { ...USENET, download_mode: 'torrent_only' })
  w.sync()
  assert.deepEqual(w.delays(), [0], 'Opening reviews at once')
  await w.preflight()
  w.review.dispatch({ type: 'include', row: 'one::all', included: false })
  assert.deepEqual(w.delays(), [300], 'An edit waits for the selection to settle')
  w.review.dispatch({ type: 'include', row: 'one::all', included: true })
  assert.deepEqual(w.delays(), [300], 'and another edit starts the wait over')
  await w.preflight()
  w.sync({ results: [results[1]] })
  assert.deepEqual(w.delays(), [0], 'Another scope is reviewed at once')
  await w.preflight()
  w.review.dispatch({ type: 'refresh' })
  assert.deepEqual(w.delays(), [0], 'and so is a refresh')
  await w.preflight()
  w.sync({ open: false })
  w.sync({ open: true })
  assert.deepEqual(w.delays(), [0], 'and a reopened review')
})

function counted(routes: BrowserSendRoutes) {
  const calls = { count: 0 }
  const wrapped = Object.fromEntries(
    Object.entries(routes).map(([name, value]: [string, unknown]) => [
      name,
      typeof value === 'function'
        ? (...args: unknown[]) => {
            calls.count++
            return (value as (...args: unknown[]) => unknown)(...args)
          }
        : value,
    ]),
  ) as unknown as BrowserSendRoutes
  return { routes: wrapped, calls }
}

test('a closed review does no work, and keeps the picks of the batch it runs', async () => {
  const target = release({ releaseGroup: 'Target', size: 3000 })
  const results = [season('choice', [release(), target]), season('private', [privateRelease])]
  const routes = counted(browserSendRoutes(PROWLARR))
  const w = world(results, PROWLARR, { sendRoutes: routes.routes })
  w.answers.private = usenetRow('available', { search: 'prowlarr' })
  w.sync()
  await w.observe()
  w.review.dispatch({ type: 'choose', row: 'choice::all', option: 1 })
  await w.preflight()
  const job = downloadJob('job')
  w.submit({ busy: true, job })
  w.sync({ open: false })
  assert.equal(w.review.getSnapshot(), null)
  const observed = w.observations.length
  const reviewed = w.preflights.length
  routes.calls.count = 0

  w.submit({ job: { ...job, pending: [] } })
  w.sync({ open: false, results: [...results] })
  w.bumpRevision()
  assert.equal(w.review.getSnapshot(), null)
  assert.equal(routes.calls.count, 0, 'and no row is sorted or routed')
  assert.equal(w.observations.length, observed, 'Usenet is not observed')
  assert.equal(w.preflights.length, reviewed, 'and nothing is reviewed')
  assert.equal(w.delays().length, 0)

  w.sync({ open: true })
  assert.equal(w.view().stage, 'sending')
  assert.equal(w.row('choice::all').release?.releaseGroup, 'Target', 'The running batch keeps its picks')
  assert.equal(w.view().locked, true)
})

test('rows read by title, season and part, while the batch keeps the order of the results', async () => {
  const results = [
    season('zeta', [release()], { title: 'Zeta' }),
    season('alpha-2', [release()], { title: 'alpha', season: 2 }),
    season('alpha-1', [release()], { title: 'Alpha', season: 1 }),
    season('pb', [privateRelease], { title: 'Private B' }),
    season('pa', [privateRelease], { title: 'private a' }),
  ]
  const w = world(results, { ...USENET, download_mode: 'torrent_only' })
  w.sync()
  assert.deepEqual(ids(w.view().ready), ['alpha-1::all', 'alpha-2::all', 'zeta::all'])
  assert.deepEqual(ids(w.view().blocked), ['pa::all', 'pb::all'])
  assert.deepEqual(w.view().counts, { eligible: 3, unavailable: 2 })
  const call = await w.preflight()
  assert.deepEqual(
    call.selections.map(selection => selection.key),
    ['zeta', 'alpha-2', 'alpha-1'],
  )
  w.review.dispatch({ type: 'expand', row: 'zeta::all' })
  assert.deepEqual(ids(w.view().ready), ['alpha-1::all', 'alpha-2::all', 'zeta::all'], 'and keep reading so')
})

const keptRows = (before: { id: string }[], after: { id: string }[]) => {
  const previous = new Map(before.map(row => [row.id, row]))
  return after.filter(row => previous.get(row.id) === row).map(row => row.id)
}

test('an edit replaces only the rows it touched; every other row stays the same object', async () => {
  const results = [
    season('one', [release()]),
    season('two', [release()]),
    season('three', [release(), release({ releaseGroup: 'Group B' })]),
    season('private', [privateRelease]),
  ]
  const w = world(results, { ...USENET, download_mode: 'torrent_only' })
  w.sync()
  await w.preflight()
  let before = w.view()

  w.review.dispatch({ type: 'include', row: 'one::all', included: false })
  assert.deepEqual(keptRows(before.ready, w.view().ready), ['three::all', 'two::all'], 'Leaving one row out')
  assert.deepEqual(keptRows(before.blocked, w.view().blocked), ['private::all'])
  before = w.view()

  w.review.dispatch({ type: 'expand', row: 'three::all' })
  assert.deepEqual(keptRows(before.ready, w.view().ready), ['one::all', 'two::all'], 'Expanding a choice')
  before = w.view()

  w.review.dispatch({ type: 'choose', row: 'three::all', option: 1 })
  assert.deepEqual(keptRows(before.ready, w.view().ready), ['one::all', 'two::all'], 'Choosing a release')
  before = w.view()

  await w.preflight(selections =>
    reviewOf(selections, { blocked: [{ key: 'two', release: 0, code: 'owned', reason: 'Held' }] }),
  )
  assert.deepEqual(keptRows(before.ready, w.view().ready), ['one::all', 'three::all'], 'The server skipping a row')
  assert.deepEqual(w.row('two::all').notes, ['Held'])
})

test('new Usenet availability replaces only the rows whose availability changed', async () => {
  const results = ['one', 'two', 'three'].map(key => season(key, [release()]))
  const w = world(results, USENET)
  w.answers.one = usenetRow('available')
  w.answers.two = usenetRow('available')
  w.answers.three = usenetRow('no_match')
  w.sync()
  await w.observe()
  await w.preflight()
  const before = w.view()
  w.answers.three = usenetRow('available')
  await w.observe()
  assert.equal(w.row('three::all').usenet?.row?.aggregate, 'available')
  assert.deepEqual(keptRows(before.ready, w.view().ready), ['one::all', 'two::all'])
})

test('the two Black Clover targets can be selected independently and Usenet skips a partial release', async () => {
  const { results } = await replayCase('black-clover.json', 'holding no episodes')
  const items = [libraryResult(results[0])]
  const w = world(items, USENET)
  w.sync()
  const rows = w.view().ready
  assert.deepEqual(
    rows.map(row => row.part),
    ['Eps 1–51', 'Eps 52–170'],
  )
  assert.ok(rows.every(row => row.included))
  w.review.dispatch({ type: 'include', row: rows[0].id, included: false })
  assert.deepEqual(
    w.view().ready.map(row => row.included),
    [false, true],
  )
  const nzb = world(items, { ...USENET, download_mode: 'usenet_only' })
  nzb.answers[items[0].key] = usenetRow('available')
  nzb.sync()
  await nzb.observe()
  assert.deepEqual(
    nzb.view().ready.map(row => row.part),
    ['Eps 1–51'],
  )
  assert.deepEqual(
    nzb.view().blocked.map(row => row.part),
    ['Eps 52–170'],
  )
})

test('overlapping best options wait for a choice and preferences select the leader of the wanted episodes', () => {
  const wanted = [5, 6, 7, 8]
  const results = [
    season('overlap', [
      release({
        releaseGroup: 'Later',
        target: true,
        episode_selection: {
          covered: [...wanted, 9, 10, 11, 12],
          held: [9, 10, 11, 12],
          target: [9, 10, 11, 12],
          wanted,
          scope: 'narrowed',
        },
      }),
      release({
        releaseGroup: 'Earlier',
        target: true,
        episode_selection: {
          covered: [1, 2, 3, 4, ...wanted],
          held: [1, 2, 3, 4],
          target: [1, 2, 3, 4, ...wanted],
          wanted,
          scope: 'narrowed',
        },
      }),
    ]),
  ]
  const defaults = world(results, USENET)
  defaults.sync()
  const [row] = defaults.view().ready
  assert.equal(row.part, 'Eps 5–8')
  assert.equal(row.choice?.pending, true)
  assert.equal(defaults.view().start.disabled, true)
  const preferred = world(results, USENET, { preferTarget: true })
  preferred.sync()
  assert.equal(preferred.view().ready[0].release?.releaseGroup, 'Earlier')
})

const cutRelease = (changes: Partial<Release> = {}) =>
  release({
    selected_files: ['01.mkv', '02.mkv'],
    cuts: [
      {
        episodes: [2],
        cuts: [
          { file: '02.mkv', label: 'Standard', size: 500 },
          { file: '02 (Extended).mkv', label: 'Extended', size: 800 },
        ],
      },
    ],
    ...changes,
  })
const EXTENDED = ['02 (Extended).mkv']

test('a chosen cut changes what its row weighs and sends, and is saved with its pick', async () => {
  const w = world([season('show', [cutRelease()])], { ...USENET, download_mode: 'torrent_only' })
  w.sync()
  assert.deepEqual(
    w.row('show::all').cuts?.choices.map(({ episodes, cuts }) => [episodes, cuts.map(cut => [cut.label, cut.checked])]),
    [
      [
        'Ep 2',
        [
          ['Standard', true],
          ['Extended', false],
        ],
      ],
    ],
  )
  assert.equal((await w.preflight()).selections[0].cuts, undefined)
  const before = w.row('show::all').sizes?.size
  w.review.dispatch({ type: 'cuts', row: 'show::all', files: EXTENDED })
  assert.deepEqual(w.picks().get('show::all')?.cuts, EXTENDED)
  assert.notEqual(w.row('show::all').sizes?.size, before)
  assert.equal(w.row('show::all').cuts?.choices[0].cuts[1].checked, true)
  assert.deepEqual((await w.preflight()).selections[0].cuts, EXTENDED)
  w.review.dispatch({ type: 'cuts', row: 'show::all', files: [] })
  assert.equal(w.picks().get('show::all')?.cuts, undefined)
})

test('a planned cut its release no longer lists leaves the pick outdated instead of taking the default', () => {
  const w = world([season('show', [cutRelease()])], { ...USENET, download_mode: 'torrent_only' })
  w.sync()
  w.review.dispatch({ type: 'cuts', row: 'show::all', files: EXTENDED })
  w.sync({ results: [season('show', [cutRelease({ cuts: undefined })])] })
  assert.equal(w.row('show::all').included, false)
  assert.equal(w.view().plan.selectionCount, 0)
  assert.deepEqual(ids(w.view().outdated), ['show::all'])
})

test('a planned cut is not sent over Usenet, which brings every cut', async () => {
  const w = world([season('show', [cutRelease()])], USENET)
  w.answers.show = usenetRow('available')
  w.sync()
  await w.observe()
  w.review.dispatch({ type: 'cuts', row: 'show::all', files: EXTENDED })
  w.review.dispatch({ type: 'pick', row: 'show::all', protocol: 'usenet' })
  assert.equal(w.row('show::all').cuts?.usenet, true)
  const [selection] = (await w.preflight()).selections
  assert.equal(selection.protocol, 'usenet')
  assert.equal(selection.cuts, undefined)
})
