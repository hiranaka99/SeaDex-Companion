import { errorMessage } from '../shared/errors.js'
import { assessTitle, type AssessmentSettings } from './assessment.js'
import { settleAll } from './concurrency.js'
import { scanCoordinator, type AdmittedScan } from './scan-coordinator.js'
import { scanRequests } from './http.js'
import { log, timestamp } from './logging.js'
import { HISTORY_FILE } from './paths.js'
import {
  beginScanResults,
  committedResults,
  discardScanResults,
  loadResultSettings,
  type JudgedSettings,
  type ResultSettings,
} from './current-results.js'
import { loadUserRules, libraryItemKey, seasonMappingKey, type UserRules } from './user-rules.js'
import { recordScanHistory } from './history.js'
import { recordReleaseChanges } from './release-changes.js'
import { compareScans, withEndedIgnores } from './scan-comparison.js'
import { endIgnores, learnIgnoredEntries, renewIgnores, reviewIgnores } from './ended-ignores.js'
import { privateTrackers, seadexBest } from './catalog.js'
import { loadLocalLibrary, arrItemUrl, firstSeasonYear, isScopedScan, scopeIds, type LibraryLoad } from './library.js'
import { anilistRuntime, type AniListScanner, type AniListTitleRequest } from './anilist.js'

import { autoNotifyNew, forgetEndedIgnores } from './notifications.js'
import { sweepCommittedResults } from './usenet-runtime.js'
import { syncArrTags } from './arr-tags.js'
import { unmonitorBestOwned } from './arr-monitoring.js'
import { runArrWriters } from './arr-writes.js'
import { settleImports } from './import-follow.js'
import { arrInstances, configuredArrInstances, instanceFinder, instanceSourceKey } from '../shared/arr-instances.js'
import { credentialMissing } from '../shared/lost-credentials.js'
import { SEASON_SCOPE_VERSION } from './season-scope.js'
import {
  prowlarrIndexers,
  prowlarrSettings,
  trackerIndexers,
  type ProwlarrIndexer,
  type ProwlarrSettings,
} from './prowlarr.js'
import { DEFAULT_RELEASE_PREFERENCES, normalizeReleasePreferences, normalizeTrackerMode } from '../shared/settings.js'
import { trackerKey } from '../shared/send-routes.js'
import { seasonStatus, type StatusKind } from '../shared/season-status.js'
import type { Config, ScanScope, ScanTrigger, LocalItem, ResultItem, SeaDexEntry } from './types.js'

const trackerKeys = (trackers: readonly string[]): string[] =>
  [...new Set(trackers.map(trackerKey).filter(Boolean))].sort()

type SignedSettings = Pick<Config, 'release_preferences' | 'verify_release_files'> &
  Partial<Pick<Config, 'tracker_mode'>>

function signedSettings(config: SignedSettings, coveredTrackers: readonly string[]): unknown[] {
  const trackers = normalizeTrackerMode(config.tracker_mode)
  return [
    normalizeReleasePreferences(config.release_preferences),
    config.verify_release_files !== false,
    ...(trackers === 'public'
      ? ['public']
      : trackers === 'reachable'
        ? ['reachable', trackerKeys(coveredTrackers)]
        : []),
  ]
}

/**
 * Results computed under another signature are not comparable. The season scope's version comes last, so the settings
 * keep the positions `signatureCoverage` and `sameSignedPreferences` read.
 */
export function assessmentSignature(config: SignedSettings, coveredTrackers: readonly string[] = []): string {
  return JSON.stringify([...signedSettings(config, coveredTrackers), { season_scope: SEASON_SCOPE_VERSION }])
}

function signatureParts(signature: string | undefined): unknown[] {
  try {
    const parts: unknown = JSON.parse(signature || 'null')
    return Array.isArray(parts) ? parts : []
  } catch {
    return []
  }
}

function signatureCoverage(signature: string | undefined): string[] {
  const [, , trackers, covered] = signatureParts(signature)
  if (trackers !== 'reachable' || !Array.isArray(covered)) return []
  return covered.filter((tracker): tracker is string => typeof tracker === 'string')
}

function sameSignedPreferences(left: string, right: string): boolean {
  const [one, other] = [left, right].map(signature => {
    const [preferences, , trackers] = signatureParts(signature)
    return JSON.stringify([preferences, typeof trackers === 'string' ? trackers : 'private'])
  })
  return one === other
}

const DEFAULT_ASSESSMENT_SIGNATURE = JSON.stringify(
  signedSettings({ release_preferences: DEFAULT_RELEASE_PREFERENCES, verify_release_files: true }, []),
)

export function librarySignature(config: Config): string {
  return JSON.stringify(configuredArrInstances(config).map(instance => [instance.id, instance.url, instance.scope]))
}

export function resultSettingsChanged(config: Config, saved: { count: number; settings?: ResultSettings }): boolean {
  if (!saved.count) return false
  const settings = saved.settings ?? {}
  const library = librarySignature(config)
  const reassessed = ({ assessment = DEFAULT_ASSESSMENT_SIGNATURE }: JudgedSettings) =>
    assessment !== assessmentSignature(config, signatureCoverage(assessment))
  if (reassessed(settings) || (settings.library !== undefined && settings.library !== library)) return true
  return Object.entries(settings.kept ?? {}).some(
    ([instance, judged]) => reassessed(judged) || instanceChanged(judged.library, library, instance),
  )
}

function instanceChanged(saved: string | undefined, current: string, instance: string): boolean {
  const settingsIn = (library: string) =>
    JSON.stringify(signatureParts(library).find(entry => Array.isArray(entry) && entry[0] === instance) ?? null)
  return saved !== undefined && settingsIn(saved) !== settingsIn(current)
}

function judgedUnder(saved: ResultSettings | undefined, instance: string | undefined): JudgedSettings {
  return saved?.kept?.[instance ?? ''] ?? saved ?? {}
}

function settingsAfterFullScan(
  saved: ResultSettings | undefined,
  current: Required<JudgedSettings>,
  keptInstances: ReadonlySet<string>,
): ResultSettings {
  const kept: Record<string, JudgedSettings> = {}
  for (const instance of keptInstances) {
    const { assessment, library } = judgedUnder(saved, instance)
    if (assessment !== current.assessment || instanceChanged(library, current.library, instance))
      kept[instance] = { assessment, library }
  }
  return Object.keys(kept).length ? { ...current, kept } : current
}

const CATALOG_REUSE_MS = 15 * 60_000
type CatalogLoader = (reuse: boolean) => Promise<Map<number, SeaDexEntry>>
function catalogLoader(load: typeof seadexBest, now: () => number): CatalogLoader {
  let recent: { loadedAt: number; catalog: Map<number, SeaDexEntry> } | null = null
  let expiry: NodeJS.Timeout | undefined
  return async reuse => {
    const held = recent && now() - recent.loadedAt < CATALOG_REUSE_MS ? recent : null
    if (reuse && held) return held.catalog
    const catalog = await load(held ? { previous: held.catalog } : {})
    if (catalog === held?.catalog) return catalog
    recent = { loadedAt: now(), catalog }
    clearTimeout(expiry)
    expiry = setTimeout(() => {
      recent = null
    }, CATALOG_REUSE_MS)
    expiry.unref?.()
    return catalog
  }
}

async function readIndexers(
  settings: ProwlarrSettings,
  listIndexers: typeof prowlarrIndexers,
  options: { fresh: boolean; signal: AbortSignal },
): Promise<ProwlarrIndexer[] | null> {
  try {
    return await listIndexers({ ...settings, signal: options.signal }, undefined, options.fresh)
  } catch (error) {
    if (options.signal.aborted) throw new DOMException('Scan cancelled', 'AbortError')
    log(
      'WARNING',
      `Prowlarr's indexers could not be read (${errorMessage(error)}). This scan uses the trackers Prowlarr covered at the last scan.`,
    )
    return null
  }
}

function waitFor(work: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new DOMException('Scan cancelled', 'AbortError'))
    if (signal.aborted) return cancel()
    signal.addEventListener('abort', cancel, { once: true })
    void work.then(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    })
  })
}

/** When Prowlarr could not be read, the saved coverage stands, so the scan neither fails nor becomes a baseline. */
function coveredTrackers(
  catalog: Map<number, SeaDexEntry>,
  indexers: ProwlarrIndexer[] | null,
  savedSignature: string | undefined,
): string[] {
  if (!indexers) return signatureCoverage(savedSignature)
  const catalogTrackers = new Set<string>()
  for (const entry of catalog.values()) for (const tracker of privateTrackers(entry)) catalogTrackers.add(tracker)
  return trackerKeys([...catalogTrackers].filter(tracker => trackerIndexers(indexers, tracker).length > 0))
}

type ScanTitleRequest = AniListTitleRequest & { manualSeasons: Map<number, number[]>; requiredSeasons: number[] }

function logLibraryLoaded(items: LocalItem[]): void {
  const sourceCounts = items.reduce<Record<string, number>>((counts, item) => {
    const source = String(item.arr || 'Unknown')
    counts[source] = (counts[source] || 0) + 1
    return counts
  }, {})
  const sourceDetails = Object.entries(sourceCounts)
    .map(([source, count]) => `${source}=${count}`)
    .join(', ')
  log(
    'INFO',
    `Local library loaded: ${items.length} item${items.length === 1 ? '' : 's'}${sourceDetails ? ` (${sourceDetails})` : ''}`,
  )
}

function anilistRequest(item: LocalItem, rules: UserRules): ScanTitleRequest {
  const libraryKey = libraryItemKey(item)
  const manualSeasons = new Map<number, number[]>()
  const requiredSeasons: number[] = []
  const seasons = Object.keys(item.seasons)
    .map(Number)
    .sort((a, b) => a - b)
  for (const season of seasons) {
    const ids = rules.season_mappings?.[seasonMappingKey(libraryKey, season)]
    if (ids) manualSeasons.set(season, ids)
    else requiredSeasons.push(season)
  }
  return {
    title: item.title,
    kind: item.arr === 'Radarr' ? 'movie' : 'series',
    year: item.year,
    otherTitles: item.other_titles,
    tvdbId: item.tvdb_id,
    firstSeasonYear: firstSeasonYear(item.episodes),
    mappingId: rules.mappings[libraryKey],
    manualSeasons,
    requiredSeasons,
  }
}

type RunStage = <T>(name: string, work: (signal: AbortSignal) => Promise<T>) => Promise<T>

async function overlapStages<T extends readonly unknown[]>(
  scan: AbortSignal,
  start: (run: RunStage) => { readonly [K in keyof T]: Promise<T[K]> },
  failed: (name: string) => void,
): Promise<T> {
  const stop = new AbortController()
  const signal = AbortSignal.any([scan, stop.signal])
  let failure: { name: string; error: unknown } | undefined
  const run: RunStage = async (name, work) => {
    try {
      signal.throwIfAborted()
      return await work(signal)
    } catch (error) {
      failure ??= { name, error }
      stop.abort()
      throw error
    }
  }
  const outcomes = await scanRequests.run(signal, () => settleAll(start(run)))
  if (failure) {
    if (!scan.aborted) failed(failure.name)
    throw failure.error
  }
  return outcomes.map(read => read()) as unknown as T
}

export interface ScanDependencies {
  seadexBest?: typeof seadexBest
  localItems?: (config: Config, scope?: ScanScope) => Promise<LocalItem[]>
  anilist?: AniListScanner
  recordReleaseChanges?: typeof recordReleaseChanges
  autoNotifyNew?: typeof autoNotifyNew
  forgetEndedIgnores?: typeof forgetEndedIgnores
  loadUserRules?: typeof loadUserRules
  onScanFinished?: () => void
  syncArrTags?: typeof syncArrTags
  unmonitorBestOwned?: typeof unmonitorBestOwned
  settleImports?: typeof settleImports
  recordScanHistory?: typeof recordScanHistory
  prowlarrIndexers?: typeof prowlarrIndexers
  now?: () => number
}

export function createScanService(overrides: ScanDependencies = {}) {
  const dependencies = {
    seadexBest,
    now: Date.now,
    recordReleaseChanges,
    autoNotifyNew,
    forgetEndedIgnores,
    loadUserRules,
    recordScanHistory,
    prowlarrIndexers,
    onScanFinished: () => sweepCommittedResults('scan finished'),
    syncArrTags,
    unmonitorBestOwned,
    settleImports,
    ...overrides,
    loadLibrary: overrides.localItems
      ? async (config: Config, scope: ScanScope = {}): Promise<LibraryLoad> => ({
          items: await overrides.localItems!(config, scope),
          sourceErrors: {},
          outOfScope: [],
          tags: {},
        })
      : loadLocalLibrary,
  }
  const loadCatalog = catalogLoader(dependencies.seadexBest, dependencies.now)
  return {
    async run(config: Config, trigger: ScanTrigger = 'manual', scope: ScanScope = {}): Promise<void> {
      const admitted = scanCoordinator().admit(scan =>
        scanRequests.run(scan.signal, () =>
          performScan(config, { ...dependencies, loadCatalog }, trigger, scope, scan),
        ),
      )
      if (!admitted) throw new Error('Scan already running')
      return admitted
    },
  }
}
const defaultScanService = createScanService()
export function runScan(config: Config, trigger: ScanTrigger = 'manual', scope: ScanScope = {}): Promise<void> {
  return defaultScanService.run(config, trigger, scope)
}

async function performScan(
  config: Config,
  dependencies: Omit<Required<Omit<ScanDependencies, 'localItems' | 'anilist'>>, never> & {
    anilist?: AniListScanner
    loadLibrary: typeof loadLocalLibrary
    loadCatalog: CatalogLoader
  },
  trigger: ScanTrigger,
  scope: ScanScope,
  scan: AdmittedScan,
): Promise<void> {
  const started = Date.now()
  const anilist = dependencies.anilist ?? anilistRuntime()
  const { signal, report, previousPostScan } = scan
  let stage = 'initializing'
  try {
    const instances = configuredArrInstances(config)
    const enabledSources = instances.map(instance => instance.name)
    const scoped = isScopedScan(scope)
    log(
      'INFO',
      `Scan started (trigger: ${trigger}; sources: ${enabledSources.join(', ') || 'none configured'}; Discord notifications: ${config.notify_enabled && config.webhook ? 'enabled' : 'disabled'})`,
    )
    report({
      cancelled: false,
      trigger,
      source_errors: {},
      error: null,
      progress: 0,
      total: 0,
      message: 'Loading SeaDex best releases and the local library…',
    })
    const savedSettings = loadResultSettings().settings
    const trackers = normalizeTrackerMode(config.tracker_mode)
    const prowlarr = trackers === 'reachable' ? prowlarrSettings(config) : null
    stage = `loading the SeaDex catalog${prowlarr ? ', the Sonarr/Radarr library and the Prowlarr indexers' : ' and the Sonarr/Radarr library'}`
    const loadAndWarmLibrary = async (run: RunStage, waitForSources: () => Promise<void>) => {
      const library = await run('loading the Sonarr/Radarr library', async signal => {
        // The library is read once the last scan's Sonarr and Radarr writes are done, so its tags are current.
        await waitFor(previousPostScan.arrWrites, signal)
        const loaded = await dependencies.loadLibrary(config, scope)
        signal.throwIfAborted()
        logLibraryLoaded(loaded.items)
        const rules = dependencies.loadUserRules()
        const requests = loaded.items.map(item => anilistRequest(item, rules))
        return { ...loaded, requests }
      })
      const { items, requests } = library
      report({ total: items.length })
      if (requests.some(request => request.manualSeasons.size || request.requiredSeasons.length)) {
        stage = 'refreshing AniList metadata'
        await run(stage, async () => {
          report({ message: 'Refreshing AniList metadata…' })
          await anilist.warm(
            requests,
            (title, done, total) => report({ message: `Looking up on AniList: ${title}`, progress: done, total }),
            waitForSources,
          )
        })
        stage = 'preparing to resolve library titles'
        report({ message: 'Preparing to resolve library titles…', progress: 0, total: items.length })
      }
      return library
    }
    const [best, loaded, indexers] = await overlapStages<
      [Map<number, SeaDexEntry>, LibraryLoad & { requests: ScanTitleRequest[] }, ProwlarrIndexer[] | null]
    >(
      signal,
      run => {
        const catalog = run('loading the SeaDex catalog', async () => {
          const best = await dependencies.loadCatalog(scoped)
          log('INFO', `SeaDex catalog loaded: ${best.size} best-release entr${best.size === 1 ? 'y' : 'ies'}`)
          return best
        })
        const indexers = run('reading the Prowlarr indexers', async signal =>
          prowlarr ? readIndexers(prowlarr, dependencies.prowlarrIndexers, { fresh: !scoped, signal }) : null,
        )
        const library = loadAndWarmLibrary(run, async () => {
          await catalog
          await indexers
        })
        return [catalog, library, indexers]
      },
      failed => {
        stage = failed
      },
    )
    const { items, sourceErrors, requests } = loaded
    const previousResults = committedResults().results
    const coverageKept = trackers === 'reachable' && credentialMissing(config, 'prowlarr_key')
    const covered = prowlarr || coverageKept ? coveredTrackers(best, indexers, savedSettings?.assessment) : []
    if (prowlarr || coverageKept) log('INFO', `Private trackers Prowlarr can reach: ${covered.join(', ') || 'none'}`)
    const settings: AssessmentSettings = {
      preferences: normalizeReleasePreferences(config.release_preferences),
      verify: config.verify_release_files !== false,
      trackers,
      coveredTrackers: covered,
    }
    const signatures = {
      assessment: assessmentSignature(config, covered),
      library: librarySignature(config),
    }
    const findInstance = instanceFinder(config)
    const judgedAssessment = (result: LocalItem | ResultItem) =>
      judgedUnder(savedSettings, findInstance(result)?.id).assessment ?? DEFAULT_ASSESSMENT_SIGNATURE
    const settingsChanged = (result: LocalItem | ResultItem) =>
      previousResults.length > 0 && judgedAssessment(result) !== signatures.assessment
    const preferencesChanged = (title: LocalItem) =>
      previousResults.length > 0 && !sameSignedPreferences(judgedAssessment(title), signatures.assessment)
    const scopedKeys = new Set(
      arrInstances(config).flatMap(instance =>
        (scopeIds(scope, instance) || []).map(id => `${instanceSourceKey(instance)}:item${id}`),
      ),
    )
    // Found by instance, as a result keeps the name its instance had when it was scanned.
    const unreachable = (result: ResultItem) => Boolean(sourceErrors[findInstance(result)?.name ?? ''])
    const scanResults = beginScanResults(result => {
      if (unreachable(result)) return true
      if (scoped) return !scopedKeys.has(String(result.library_key || ''))
      return !['Sonarr', 'Radarr'].includes(String(result.arr || ''))
    })
    stage = 'resolving library titles'
    for (const [itemIndex, item] of items.entries()) {
      if (signal.aborted) throw new DOMException('Scan cancelled', 'AbortError')
      report({ progress: itemIndex, message: `Resolving: ${item.title}` })
      const arrUrl = arrItemUrl(config, item)
      const libraryKey = libraryItemKey(item)
      const request = requests[itemIndex]
      const { mappingId } = request
      const { chain, matches, groupId } = await anilist.resolveTitle(request)
      if (request.requiredSeasons.length && !chain.length) {
        log(
          'WARNING',
          `${mappingId ? `Manual AniList override ${mappingId} produced no match for` : 'No AniList match for'}: ${item.title}`,
        )
      }
      scanResults.add(
        assessTitle({ item, chain, matches, catalog: best, settings, libraryKey, mappingId, arrUrl, groupId }),
      )
      report({ progress: itemIndex + 1 })
    }
    if (signal.aborted) throw new DOMException('Scan cancelled', 'AbortError')
    const lastRun = timestamp()
    // Compare the finished results the commit stores, which readers then see.
    // Raw catalog hashes can include private-tracker placeholders or unselected torrents.
    const finalResults = scanResults.results()
    const compared = compareScans(previousResults, finalResults, season => ({
      settingsChanged: settingsChanged(season),
      publicOnly: trackers === 'public' || signatureParts(judgedAssessment(season))[2] === 'public',
    }))
    // The results before this scan may be the last ones with the label an ignore was saved under.
    await learnIgnoredEntries(previousResults)
    // Ignores that last until their targets change end where the titles this scan assessed have other targets. They are
    // worked out now and ended once the results are committed, so a scan that fails before ends none.
    const ignores = reviewIgnores(compared, dependencies.loadUserRules(), items, preferencesChanged)
    // Every result was judged by this scan, but only a whole scan covers the whole library scope.
    const firstSettings = { ...signatures, library: savedSettings?.library ?? signatures.library }
    const keptInstances = new Set(previousResults.filter(unreachable).map(result => findInstance(result)!.id))
    const scopedSettings = previousResults.length || !finalResults.length ? savedSettings : firstSettings
    const nextSettings = scoped ? scopedSettings : settingsAfterFullScan(savedSettings, signatures, keptInstances)
    stage = 'saving scan results'
    await scanResults.commit(lastRun, nextSettings)
    // After the commit, as the next scan would find the changes of unsaved results again and record them twice.
    try {
      await dependencies.recordReleaseChanges(compared)
    } catch (error) {
      log('WARNING', `Could not save unseen release changes: ${errorMessage(error)}`)
    }
    // Ended before what follows reads the results with the ignore rules applied; history and notifications read
    // which ended, and why, from the comparison.
    stage = 'ending ignores whose targets changed'
    const comparison = withEndedIgnores(compared, await endIgnores(ignores.ending))
    await renewIgnores(ignores.outdated, finalResults)
    report({
      progress: items.length,
      message: Object.keys(sourceErrors).length ? 'Done with integration errors' : 'Done',
      source_errors: sourceErrors,
    })
    const committed = committedResults().results
    try {
      dependencies.onScanFinished()
    } catch (error) {
      log('WARNING', `Usenet prefetch after scan could not start: ${errorMessage(error)}`)
    }
    try {
      dependencies.settleImports(committed)
    } catch (error) {
      log('WARNING', `Could not update import tracking: ${errorMessage(error)}`)
    }
    try {
      const metadata = {
        durationSeconds: Math.round((Date.now() - started) / 100) / 10,
        scannedTitles: items.length,
        sourceErrors,
      }
      await dependencies.recordScanHistory(comparison, lastRun, HISTORY_FILE, trigger, metadata)
    } catch (error) {
      log('WARNING', `Could not save scan history: ${errorMessage(error)}`)
    }
    // Writers run one after the other, in this order, so no two writes overlap.
    const arrWritten = runArrWriters(
      [
        { name: 'Status tags', write: dependencies.syncArrTags },
        { name: 'Monitoring changes', write: dependencies.unmonitorBestOwned },
      ],
      config,
      { items, outOfScope: loaded.outOfScope, results: committed, sourceErrors, tags: loaded.tags },
      signal,
    )
    const partial = Object.keys(sourceErrors)
    if (partial.length) log('WARNING', `Notifications skipped after partial scan: ${partial.join(', ')} unavailable`)
    // No later scan finds these ignores ended, so they are forgotten also when this scan sends nothing or is cancelled,
    // but only after the last scan's notifications, which would save an older notified list over this one.
    const forgotten = previousPostScan.notifications.then(() => {
      try {
        dependencies.forgetEndedIgnores(comparison)
      } catch (error) {
        log('WARNING', `Upgrades whose ignore ended may not be announced again: ${errorMessage(error)}`)
      }
    })
    const notified = partial.length
      ? forgotten
      : (async () => {
          try {
            await waitFor(forgotten, signal)
            await dependencies.autoNotifyNew(config, committed, comparison)
          } catch (error) {
            log(
              'WARNING',
              `Scan results were saved, but notifications ${signal.aborted ? 'were cancelled' : `failed: ${errorMessage(error)}`}`,
            )
          }
          await forgotten
        })()
    scan.afterScan({ arrWrites: arrWritten, notifications: notified })
    const statusCounts = committed.reduce<Partial<Record<StatusKind, number>>>((counts, result) => {
      const { kind } = seasonStatus(result)
      counts[kind] = (counts[kind] || 0) + 1
      return counts
    }, {})
    const statusDetails = (['upgrade', 'best', 'partial', 'missing', 'review', 'ignored'] as const)
      .filter(status => statusCounts[status])
      .map(status => `${statusCounts[status]} ${status}`)
      .join(', ')
    log(
      'INFO',
      `Scan finished in ${((Date.now() - started) / 1000).toFixed(1)}s — ${committed.length} result${committed.length === 1 ? '' : 's'}${statusDetails ? ` (${statusDetails})` : ''}`,
    )
  } catch (error) {
    const cancelled = signal.aborted || (error instanceof DOMException && error.name === 'AbortError')
    const message = errorMessage(error)
    const outcome = cancelled ? 'cancelled' : 'failed'
    discardScanResults()
    if (cancelled) {
      log('INFO', `Scan cancelled while ${stage} after ${((Date.now() - started) / 1000).toFixed(1)}s`)
      report({ ...scan.before, cancelled: true, error: null, message: 'Scan cancelled' })
    } else {
      log('ERROR', `Scan failed while ${stage} after ${((Date.now() - started) / 1000).toFixed(1)}s: ${message}`)
      report({ ...scan.before, cancelled: false, error: message })
    }
    {
      try {
        const unchanged = committedResults().results
        await dependencies.recordScanHistory(compareScans(unchanged, unchanged), timestamp(), HISTORY_FILE, trigger, {
          durationSeconds: Math.round((Date.now() - started) / 100) / 10,
          scannedTitles: 0,
          outcome,
          error: cancelled ? 'Cancelled by user' : message,
        })
      } catch (historyError) {
        log('WARNING', `Could not save failed scan history: ${errorMessage(historyError)}`)
      }
    }
  } finally {
    try {
      await anilist.save()
    } catch (error) {
      log('WARNING', `AniList cache could not be saved: ${errorMessage(error)}`)
    }
  }
}
