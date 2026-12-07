import { errorMessage } from '../shared/errors.js'
import { assessTitle, type AssessmentSettings } from './assessment.js'
import { beginScan, endScan, getState, setState, trackPostScan } from './scan-state.js'
import { scanRequests } from './http.js'
import { log, timestamp } from './logging.js'
import { HISTORY_FILE } from './paths.js'
import { beginScanResults, committedResults, discardScanResults, loadResultSettings } from './current-results.js'
import { loadUserRules, libraryItemKey, seasonMappingKey } from './user-rules.js'
import { recordScanHistory } from './history.js'
import { recordReleaseChanges } from './release-changes.js'
import { compareScans } from './scan-comparison.js'
import { privateTrackers, seadexBest } from './catalog.js'
import { loadLocalLibrary, arrItemUrl, isScopedScan, scopeIds, type LibraryLoad } from './library.js'
import { anilistRuntime, type AniListScanner } from './anilist.js'

import { autoNotifyNew } from './notifications.js'
import { readLedger, usenetRuntime } from './usenet-runtime.js'
import { syncArrTags } from './arr-tags.js'
import { settleImports } from './import-follow.js'
import { arrInstances, configuredArrInstances, instanceSourceKey, sourceNameOf } from '../shared/arr-instances.js'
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

/** The settings of a signature, in the positions results were signed with before the season scope's version. */
function signedSettings(config: SignedSettings, coveredTrackers: readonly string[]): unknown[] {
  const trackers = normalizeTrackerMode(config.tracker_mode)
  return [
    normalizeReleasePreferences(config.release_preferences),
    config.verify_release_files !== false,
    // Results from before tracker modes listed every tracker, so private mode adds nothing to the signature.
    ...(trackers === 'public'
      ? ['public']
      : trackers === 'reachable'
        ? ['reachable', trackerKeys(coveredTrackers)]
        : []),
  ]
}

/**
 * Identifies the settings a season is judged under; results computed under another signature are not comparable.
 * Reachable-tracker mode is also judged by the private trackers Prowlarr covers, so they are part of its signature.
 * The season scope's version comes last, so the settings keep the positions `signatureCoverage` reads.
 */
export function assessmentSignature(config: SignedSettings, coveredTrackers: readonly string[] = []): string {
  return JSON.stringify([...signedSettings(config, coveredTrackers), { season_scope: SEASON_SCOPE_VERSION }])
}

/** The covered trackers a reachable-mode signature was computed with; none for any other signature. */
function signatureCoverage(signature: string | undefined): string[] {
  try {
    const parts: unknown = JSON.parse(signature || 'null')
    if (Array.isArray(parts) && parts[2] === 'reachable' && Array.isArray(parts[3]))
      return parts[3].filter((tracker): tracker is string => typeof tracker === 'string')
  } catch {
    /* an unreadable signature covers nothing */
  }
  return []
}
/**
 * What results saved without a signature were judged under: default preferences across every tracker, under the
 * season scope that counted episodes.
 */
const DEFAULT_ASSESSMENT_SIGNATURE = JSON.stringify(
  signedSettings({ release_preferences: DEFAULT_RELEASE_PREFERENCES, verify_release_files: true }, []),
)

/** Identifies which libraries, and which part of each, a scan covers. */
export function librarySignature(config: Config): string {
  return JSON.stringify(configuredArrInstances(config).map(instance => [instance.id, instance.url, instance.scope]))
}

/** True when scope, preference, or verification settings changed since the saved results were computed. */
export function resultSettingsChanged(
  config: Config,
  saved: { count: number; settings?: { assessment?: string; library?: string } },
): boolean {
  if (!saved.count) return false
  const assessment = saved.settings?.assessment ?? DEFAULT_ASSESSMENT_SIGNATURE
  // Only a scan reads what Prowlarr covers, so the saved coverage stands in for it here.
  if (assessment !== assessmentSignature(config, signatureCoverage(assessment))) return true
  return saved.settings?.library !== undefined && saved.settings.library !== librarySignature(config)
}

// Scans of single titles (webhooks, import checks, manual match fixes) reuse a recent catalog instead of downloading it
// again; a full scan reuses it only once SeaDex confirms it is unchanged.
const CATALOG_REUSE_MS = 15 * 60_000
type CatalogLoader = (reuse: boolean) => Promise<Map<number, SeaDexEntry>>
/**
 * One scan service's catalog loads: a scan of single titles takes the catalog loaded in the last 15 minutes, and a full
 * scan hands it to the catalog load, which asks SeaDex whether it changed before downloading it again. A catalog
 * found unchanged is held no longer than when it was downloaded.
 */
function catalogLoader(load: typeof seadexBest, now: () => number): CatalogLoader {
  let recent: { loadedAt: number; catalog: Map<number, SeaDexEntry> } | null = null
  let expiry: NodeJS.Timeout | undefined
  return async reuse => {
    const held = recent && now() - recent.loadedAt < CATALOG_REUSE_MS ? recent : null
    if (reuse && held) return held.catalog
    const catalog = await load(held ? { previous: held.catalog } : {})
    if (catalog === held?.catalog) return catalog
    recent = { loadedAt: now(), catalog }
    // The catalog is large; it is let go once no scan can reuse it.
    clearTimeout(expiry)
    expiry = setTimeout(() => {
      recent = null
    }, CATALOG_REUSE_MS)
    expiry.unref?.()
    return catalog
  }
}

/** Prowlarr's indexers, or null when Prowlarr cannot be read: the scan then judges with the saved coverage. */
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

/**
 * The status tags and notifications of the last scan to finish, which go on after it unlocks. The next scan waits
 * for them, so its own tag writes and notifications never overlap them.
 */
let postScanWork = { tags: Promise.resolve(), notifications: Promise.resolve() }

/** Resolves once the last scan's status tags and notifications are done. */
export async function postScanSettled(): Promise<void> {
  await Promise.all([postScanWork.tags, postScanWork.notifications])
}

/**
 * Resolves true once no scan runs and no scan's status tags or notifications are in flight, or false as soon as a
 * scan is found running, before or after the wait.
 */
export async function scansIdle(): Promise<boolean> {
  for (;;) {
    if (getState().running) return false
    const work = postScanWork
    await Promise.all([work.tags, work.notifications])
    // A whole scan may have run during the wait: its own status tags and notifications are waited for in turn.
    if (work === postScanWork && !getState().running) return true
  }
}

/** Resolves when `work` is done, or rejects as soon as the scan is cancelled. */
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

/**
 * The private trackers of the catalog that Prowlarr has a torrent indexer for, which reachable-tracker mode
 * judges against. When Prowlarr could not be read, the coverage of the saved results stands, so the scan stays
 * comparable with them instead of failing or becoming a baseline.
 */
function coveredTrackers(
  catalog: Map<number, SeaDexEntry>,
  indexers: ProwlarrIndexer[] | null,
  savedSignature: string | undefined,
): string[] {
  if (!indexers) return signatureCoverage(savedSignature)
  // Read without merging the entries no title reads.
  const catalogTrackers = new Set<string>()
  for (const entry of catalog.values()) for (const tracker of privateTrackers(entry)) catalogTrackers.add(tracker)
  return trackerKeys([...catalogTrackers].filter(tracker => trackerIndexers(indexers, tracker).length > 0))
}

/** A stage of a scan by the name its log gives it, and its work, which stops when the signal it is given aborts. */
type ScanStage<T> = readonly [name: string, run: (signal: AbortSignal) => Promise<T>]

/**
 * Runs independent scan stages at once under the scan's signal and resolves with their values in order. The first
 * stage to fail stops the others; once all have settled, the run rejects with its error, after naming it to `failed`
 * unless the scan was cancelled.
 */
async function overlapStages<T extends readonly unknown[]>(
  scan: AbortSignal,
  stages: { readonly [K in keyof T]: ScanStage<T[K]> },
  failed: (name: string) => void,
): Promise<T> {
  const stop = new AbortController()
  const signal = AbortSignal.any([scan, stop.signal])
  let failure: { name: string; error: unknown } | undefined
  const outcomes = await scanRequests.run(signal, () =>
    Promise.allSettled(
      (stages as readonly ScanStage<unknown>[]).map(([name, run]) =>
        (async () => run(signal))().catch((error: unknown) => {
          failure ??= { name, error }
          stop.abort()
          throw error
        }),
      ),
    ),
  )
  if (failure) {
    if (!scan.aborted) failed(failure.name)
    throw failure.error
  }
  return outcomes.map(outcome => (outcome as PromiseFulfilledResult<unknown>).value) as unknown as T
}

export interface ScanDependencies {
  seadexBest?: typeof seadexBest
  localItems?: (config: Config, scope?: ScanScope) => Promise<LocalItem[]>
  anilist?: AniListScanner
  /** Adds the scan's release changes and regressions to the changes waiting for review. */
  recordReleaseChanges?: typeof recordReleaseChanges
  autoNotifyNew?: typeof autoNotifyNew
  /** The title and season matches the scan resolves with. Ignore rules are applied when results are read. */
  loadUserRules?: typeof loadUserRules
  onScanFinished?: (config: Config, results: ResultItem[]) => void
  /** Writes status tags back to Sonarr and Radarr when that is enabled. */
  syncArrTags?: typeof syncArrTags
  /** Lets finished downloads learn from the new results whether they were imported. */
  settleImports?: typeof settleImports
  recordScanHistory?: typeof recordScanHistory
  /** Lists Prowlarr's indexers, which decide the private trackers reachable-tracker mode can target. */
  prowlarrIndexers?: typeof prowlarrIndexers
  /** The clock that decides whether a scan of single titles can reuse the last catalog. */
  now?: () => number
}

/**
 * Resolve dependencies once; overrides never disable another subsystem. Each service keeps its own recent
 * catalog, which its scans of single titles reuse for 15 minutes.
 */
export function createScanService(overrides: ScanDependencies = {}) {
  const dependencies = {
    seadexBest,
    now: Date.now,
    recordReleaseChanges,
    autoNotifyNew,
    loadUserRules,
    recordScanHistory,
    prowlarrIndexers,
    onScanFinished: (config: Config, results: ResultItem[]) =>
      usenetRuntime().resultsChanged(config, results, readLedger(), 'scan finished'),
    syncArrTags,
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
      const controller = new AbortController()
      if (!beginScan(controller)) throw new Error('Scan already running')
      return scanRequests.run(controller.signal, () =>
        performScan(config, { ...dependencies, loadCatalog }, trigger, scope, controller),
      )
    },
  }
}
const defaultScanService = createScanService()
/** Runs a scan with the production dependencies. */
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
  controller: AbortController,
): Promise<void> {
  const started = Date.now()
  const anilist = dependencies.anilist ?? anilistRuntime()
  const previousState = getState()
  const previousPostScan = postScanWork
  let stage = 'initializing'
  try {
    const instances = configuredArrInstances(config)
    const enabledSources = instances.map(instance => instance.name)
    const scoped = isScopedScan(scope)
    log(
      'INFO',
      `Scan started (trigger: ${trigger}; sources: ${enabledSources.join(', ') || 'none configured'}; Discord notifications: ${config.notify_enabled && config.webhook ? 'enabled' : 'disabled'})`,
    )
    setState({
      running: true,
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
    // Reachable-tracker mode judges against what Prowlarr covers now. A scan of single titles accepts a recent list.
    const prowlarr = trackers === 'reachable' ? prowlarrSettings(config) : null
    // A cancelled scan names every stage it was in; a failed one names the stage that failed.
    stage = `loading the SeaDex catalog${prowlarr ? ', the Sonarr/Radarr library and the Prowlarr indexers' : ' and the Sonarr/Radarr library'}`
    const [best, loaded, indexers] = await overlapStages<
      [Map<number, SeaDexEntry>, LibraryLoad, ProwlarrIndexer[] | null]
    >(
      controller.signal,
      [
        ['loading the SeaDex catalog', () => dependencies.loadCatalog(scoped)],
        [
          'loading the Sonarr/Radarr library',
          async signal => {
            // The library is read once the last scan's status tags are written, so its tags are current.
            await waitFor(previousPostScan.tags, signal)
            return dependencies.loadLibrary(config, scope)
          },
        ],
        [
          'reading the Prowlarr indexers',
          async signal =>
            prowlarr ? readIndexers(prowlarr, dependencies.prowlarrIndexers, { fresh: !scoped, signal }) : null,
        ],
      ],
      failed => {
        stage = failed
      },
    )
    log('INFO', `SeaDex catalog loaded: ${best.size} best-release entr${best.size === 1 ? 'y' : 'ies'}`)
    const items = loaded.items
    const sourceErrors = loaded.sourceErrors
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
    setState({ total: items.length })
    const previousResults = committedResults().results
    const rules = dependencies.loadUserRules()
    // Only once the catalog is in can its private trackers be matched with Prowlarr's indexers.
    const covered = prowlarr ? coveredTrackers(best, indexers, savedSettings?.assessment) : []
    if (prowlarr) log('INFO', `Private trackers Prowlarr can reach: ${covered.join(', ') || 'none'}`)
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
    // Results judged under other preferences are a new baseline: their differences are neither SeaDex changes nor regressions.
    const settingsChanged =
      previousResults.length > 0 &&
      (savedSettings?.assessment ?? DEFAULT_ASSESSMENT_SIGNATURE) !== signatures.assessment
    // Load the library's AniList metadata before its titles resolve: saved matches and chains, each new title's
    // lookup, then every chain's sequels, all in 50-entry batches shared across titles.
    const warmIds: number[] = []
    const warmOverrides: number[] = []
    const warmTitles: string[] = []
    // The seasons each chain must reach, so a recent chain missing a new Sonarr season is refreshed with the rest.
    const warmSeasons = new Map<string | number, number[]>()
    for (const item of items) {
      const libraryKey = libraryItemKey(item)
      const requiredSeasons: number[] = []
      for (const season of Object.keys(item.seasons).map(Number)) {
        const ids = rules.season_mappings?.[seasonMappingKey(libraryKey, season)]
        if (ids) warmIds.push(...ids)
        else requiredSeasons.push(season)
      }
      if (!requiredSeasons.length) continue
      const mappingId = rules.mappings[libraryKey]
      if (mappingId) warmOverrides.push(mappingId)
      else warmTitles.push(item.title)
      const chainKey = mappingId || item.title
      warmSeasons.set(chainKey, [...(warmSeasons.get(chainKey) ?? []), ...requiredSeasons])
    }
    if (warmIds.length || warmOverrides.length || warmTitles.length) {
      stage = 'refreshing AniList metadata'
      setState({ message: 'Refreshing AniList metadata…' })
      await anilist.warm(
        { ids: warmIds, overrides: warmOverrides, titles: warmTitles, requiredSeasons: warmSeasons },
        (title, done, total) => setState({ message: `Looking up on AniList: ${title}`, progress: done, total }),
      )
      setState({ progress: 0, total: items.length })
    }
    // Scope IDs name an instance whether or not it is configured in this process.
    const scopedKeys = new Set(
      arrInstances(config).flatMap(instance =>
        (scopeIds(scope, instance) || []).map(id => `${instanceSourceKey(instance)}:item${id}`),
      ),
    )
    // The committed results this scan keeps, as they are, then each title's seasons, normalized once as they are added.
    const scanResults = beginScanResults(result => {
      if (sourceErrors[sourceNameOf(result)]) return true
      if (scopedKeys.size > 0) return !scopedKeys.has(String(result.library_key || ''))
      return !['Sonarr', 'Radarr'].includes(String(result.arr || ''))
    })
    stage = 'resolving library titles'
    for (const [itemIndex, item] of items.entries()) {
      if (controller.signal.aborted) throw new DOMException('Scan cancelled', 'AbortError')
      setState({ progress: itemIndex, message: `Resolving: ${item.title}` })
      const arrUrl = arrItemUrl(config, item)
      const libraryKey = libraryItemKey(item)
      const mappingId = rules.mappings[libraryKey]
      const seasonEntries = Object.entries(item.seasons)
        .map(([season, local]) => [Number(season), local] as const)
        .sort(([a], [b]) => a - b)
      const manualSeasons = new Map<number, number[]>()
      const requiredSeasons: number[] = []
      for (const [season] of seasonEntries) {
        const ids = rules.season_mappings?.[seasonMappingKey(libraryKey, season)]
        if (ids) manualSeasons.set(season, ids)
        else requiredSeasons.push(season)
      }
      const { chain, matches, groupId } = await anilist.resolveTitle({
        title: item.title,
        mappingId,
        manualSeasons,
        requiredSeasons,
      })
      if (requiredSeasons.length && !chain.length) {
        log(
          'WARNING',
          `${mappingId ? `Manual AniList override ${mappingId} produced no match for` : 'No AniList match for'}: ${item.title}`,
        )
      }
      scanResults.add(
        assessTitle({ item, chain, matches, catalog: best, settings, libraryKey, mappingId, arrUrl, groupId }),
      )
      setState({ progress: itemIndex + 1 })
    }
    if (controller.signal.aborted) throw new DOMException('Scan cancelled', 'AbortError')
    const lastRun = timestamp()
    // Compare the normalized results the commit stores, which readers then see.
    // Raw catalog hashes can include private-tracker placeholders or unselected torrents.
    const finalResults = scanResults.results()
    // Release changes, history and notifications all read this one comparison with the previous results.
    const comparison = compareScans(previousResults, finalResults, { settingsChanged })
    stage = 'saving scan results'
    await dependencies.recordReleaseChanges(comparison)
    // A scan of single titles leaves the other results as they were judged, so the saved signatures stay.
    await scanResults.commit(lastRun, scoped ? savedSettings : signatures)
    setState({
      progress: items.length,
      message: Object.keys(sourceErrors).length ? 'Done with integration errors' : 'Done',
      source_errors: sourceErrors,
    })
    // What follows reads the results with the ignore rules and unseen changes applied, as every reader does.
    const committed = committedResults().results
    try {
      dependencies.onScanFinished(config, committed)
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
    // Status tags and notifications run together and go on after the scan unlocks. Each logs its own failure.
    const tagsWritten = (async () => {
      try {
        await dependencies.syncArrTags(config, {
          items,
          outOfScope: loaded.outOfScope,
          results: committed,
          sourceErrors,
          tags: loaded.tags,
        })
      } catch (error) {
        log(
          'WARNING',
          `Status tags ${controller.signal.aborted ? 'were cancelled' : `could not be written: ${errorMessage(error)}`}`,
        )
      }
    })()
    const partial = Object.keys(sourceErrors)
    if (partial.length) log('WARNING', `Notifications skipped after partial scan: ${partial.join(', ')} unavailable`)
    // A skipped run leaves the last scan's notifications for the next scan to wait for.
    const notified = partial.length
      ? previousPostScan.notifications
      : (async () => {
          try {
            // The last scan's notifications go first, so no upgrade is announced twice.
            await waitFor(previousPostScan.notifications, controller.signal)
            await dependencies.autoNotifyNew(config, committed, comparison)
          } catch (error) {
            log(
              'WARNING',
              `Scan results were saved, but notifications ${controller.signal.aborted ? 'were cancelled' : `failed: ${errorMessage(error)}`}`,
            )
          }
        })()
    postScanWork = { tags: tagsWritten, notifications: notified }
    // Cancelling after the scan unlocks still stops them.
    trackPostScan(controller, Promise.all([tagsWritten, notified]))
    const statusCounts = finalResults.reduce<Partial<Record<StatusKind, number>>>((counts, result) => {
      const { kind } = seasonStatus(result)
      counts[kind] = (counts[kind] || 0) + 1
      return counts
    }, {})
    const statusDetails = (['upgrade', 'best', 'partial', 'missing', 'review'] as const)
      .filter(status => statusCounts[status])
      .map(status => `${statusCounts[status]} ${status}`)
      .join(', ')
    log(
      'INFO',
      `Scan finished in ${((Date.now() - started) / 1000).toFixed(1)}s — ${finalResults.length} result${finalResults.length === 1 ? '' : 's'}${statusDetails ? ` (${statusDetails})` : ''}`,
    )
  } catch (error) {
    const cancelled = controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')
    const message = errorMessage(error)
    const outcome = cancelled ? 'cancelled' : 'failed'
    discardScanResults()
    if (cancelled) {
      log('INFO', `Scan cancelled while ${stage} after ${((Date.now() - started) / 1000).toFixed(1)}s`)
      setState({ ...previousState, running: true, cancelled: true, error: null, message: 'Scan cancelled' })
    } else {
      log('ERROR', `Scan failed while ${stage} after ${((Date.now() - started) / 1000).toFixed(1)}s: ${message}`)
      setState({ ...previousState, running: true, cancelled: false, error: message })
    }
    {
      try {
        // The previous results compared with themselves: the scan changed nothing.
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
      // Metadata fetched by this scan is kept however the scan ended.
      await anilist.save()
    } catch (error) {
      log('WARNING', `AniList cache could not be saved: ${errorMessage(error)}`)
    }
    endScan(controller)
    setState({ running: false })
  }
}
