import { isRecord } from '../shared/guards.js'
import { errorMessage } from '../shared/errors.js'
import { assessTitle, type AssessmentSettings } from './assessment.js'
import { settleAll } from './concurrency.js'
import { scanCoordinator, type AdmittedScan } from './scan-coordinator.js'
import { scanRequests, untilCancelled } from './http.js'
import { log } from './logging.js'
import { HISTORY_FILE } from './paths.js'
import {
  beginScanResults,
  committedResults,
  discardScanResults,
  loadResultSettings,
  type ResultSettings,
} from './current-results.js'
import { loadUserRules, libraryItemKey, seasonMappingKey, type UserRules } from './user-rules.js'
import { recordScanHistory } from './history.js'
import { recordReleaseChanges } from './release-changes.js'
import { compareScans, withEndedIgnores } from './scan-comparison.js'
import { endIgnores, learnIgnoredEntries, renewIgnores, reviewIgnores } from './ended-ignores.js'
import { privateTrackers, seadexBest } from './catalog.js'
import { loadLocalLibrary, arrItemUrl, firstSeasonYear, isScopedScan, type LibraryLoad } from './library.js'
import { anilistRuntime, type AniListScanner, type AniListTitleRequest } from './anilist.js'

import { autoNotifyNew, updateNotified } from './notifications.js'
import { sweepCommittedResults } from './usenet-runtime.js'
import { syncArrTags } from './arr-tags.js'
import { unmonitorBestOwned } from './arr-monitoring.js'
import { runArrWriters } from './arr-writes.js'
import { settleImports } from './import-follow.js'
import {
  arrInstances,
  configuredArrInstances,
  instanceFinder,
  instanceSourceKey,
  keyInstance,
} from '../shared/arr-instances.js'
import { credentialMissing } from '../shared/lost-credentials.js'
import { SEASON_SCOPE_VERSION } from './season-scope.js'
import {
  prowlarrIndexers,
  prowlarrSettings,
  trackerIndexers,
  type ProwlarrIndexer,
  type ProwlarrSettings,
} from './prowlarr.js'
import { normalizeReleasePreferences, normalizeTrackerMode } from '../shared/settings.js'
import { trackerKey } from '../shared/send-routes.js'
import { seasonStatus, type StatusKind } from '../shared/season-status.js'
import type { Config, ScanScope, ScanTrigger, LocalItem, ResultItem, SeaDexEntry } from './types.js'

const trackerKeys = (trackers: readonly string[]): string[] =>
  [...new Set(trackers.map(trackerKey).filter(Boolean))].sort()

type SignedSettings = Pick<Config, 'release_preferences' | 'verify_release_files'> &
  Partial<Pick<Config, 'tracker_mode'>>

/**
 * Results computed under another signature are not comparable. The season scope's version comes last, so the settings
 * keep the positions `signatureCoverage` and `signedPreferences` read.
 */
export function assessmentSignature(config: SignedSettings, coveredTrackers: readonly string[] = []): string {
  const trackers = normalizeTrackerMode(config.tracker_mode)
  return JSON.stringify([
    normalizeReleasePreferences(config.release_preferences),
    config.verify_release_files !== false,
    ...(trackers === 'public'
      ? ['public']
      : trackers === 'reachable'
        ? ['reachable', trackerKeys(coveredTrackers)]
        : []),
    { season_scope: SEASON_SCOPE_VERSION },
  ])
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

function signedPreferences(signature: string | undefined): string | undefined {
  const [preferences, , trackers] = signatureParts(signature)
  if (!isRecord(preferences)) return undefined
  return JSON.stringify([preferences, typeof trackers === 'string' ? trackers : 'private'])
}

export function librarySignature(config: Config): string {
  return JSON.stringify(configuredArrInstances(config).map(instance => [instance.id, instance.url, instance.scope]))
}

const savedAssessments = (settings: ResultSettings | undefined): (string | undefined)[] => [
  settings?.assessment,
  ...(settings?.other_assessments ?? []),
]

function titleAssessment(settings: ResultSettings | undefined, libraryKey: string): number | undefined {
  return settings?.other_assessments?.length ? settings.title_assessments?.[libraryKey] : 0
}

function withAssessment(
  settings: ResultSettings | undefined,
  assessment: string,
  assessed: readonly LocalItem[],
  results: readonly ResultItem[],
): ResultSettings | undefined {
  const others = [...(settings?.other_assessments ?? [])]
  if (assessment === settings?.assessment && !others.length) return settings
  if (assessment !== settings?.assessment && !others.includes(assessment)) others.push(assessment)
  const current = others.indexOf(assessment) + 1
  const reached = new Set(assessed.map(libraryItemKey))
  const titles: Record<string, number> = {}
  for (const { library_key: key } of results) {
    const index = reached.has(key) ? current : titleAssessment(settings, key)
    if (index !== undefined) titles[key] = index
  }
  return { ...settings, other_assessments: others, title_assessments: titles }
}

export function resultSettingsChanged(config: Config, saved: { count: number; settings?: ResultSettings }): boolean {
  if (!saved.count) return false
  const { library } = saved.settings ?? {}
  return (
    savedAssessments(saved.settings).some(
      assessment => assessment !== assessmentSignature(config, signatureCoverage(assessment)),
    ) ||
    (library !== undefined && library !== librarySignature(config))
  )
}

const CATALOG_REUSE_MS = 15 * 60_000
type CatalogLoader = (reuse: boolean) => Promise<Map<number, SeaDexEntry>>
function catalogLoader(load: typeof seadexBest, now: () => number): CatalogLoader {
  let recent: { loadedAt: number; catalog: Map<number, SeaDexEntry> } | null = null
  let expiry: NodeJS.Timeout | undefined
  return async reuse => {
    if (reuse && recent && now() - recent.loadedAt < CATALOG_REUSE_MS) return recent.catalog
    const catalog = await load()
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
    return await listIndexers({ ...settings, signal: options.signal }, options.fresh)
  } catch (error) {
    options.signal.throwIfAborted()
    log(
      'WARNING',
      `Prowlarr's indexers could not be read (${errorMessage(error)}). This scan uses the trackers Prowlarr covered at the last scan.`,
    )
    return null
  }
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
    counts[item.arr] = (counts[item.arr] || 0) + 1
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
  updateNotified?: typeof updateNotified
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
    updateNotified,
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
        })
      : loadLocalLibrary,
  }
  const loadCatalog = catalogLoader(dependencies.seadexBest, dependencies.now)
  return {
    run: async (config: Config, trigger: ScanTrigger = 'manual', scope: ScanScope = {}): Promise<void> => {
      const admitted = scanCoordinator().admit(
        scan =>
          scanRequests.run(scan.signal, () =>
            performScan(config, { ...dependencies, loadCatalog }, trigger, scope, scan),
          ),
        scope,
      )
      if (!admitted) throw new Error('Scan already running')
      return admitted
    },
  }
}
export const runScan = createScanService().run

async function performScan(
  config: Config,
  dependencies: Required<Omit<ScanDependencies, 'localItems' | 'anilist'>> & {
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
        await untilCancelled(previousPostScan.arrWrites, signal)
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
    const judgedUnder = savedAssessments(savedSettings)
    const settingsChanged =
      previousResults.length > 0 && judgedUnder.some(assessment => assessment !== signatures.assessment)
    const preferences = signedPreferences(signatures.assessment)
    const previousPreferences = judgedUnder.map(signedPreferences)
    const preferencesChanged = (libraryKey: string) => {
      const index = titleAssessment(savedSettings, libraryKey)
      const previous = index === undefined ? undefined : previousPreferences[index]
      return previous !== undefined && previous !== preferences
    }
    const scopedKeys = new Set(
      arrInstances(config).flatMap(instance =>
        (scope[instance.id] || []).map(id => `${instanceSourceKey(instance)}:item${id}`),
      ),
    )
    // Found by instance, as a result keeps the name its instance had when it was scanned.
    const unreachable = (result: ResultItem) => Boolean(sourceErrors[findInstance(result)?.name ?? ''])
    const readTitle = (libraryKey: string) => {
      const instance = instances.find(({ id }) => id === keyInstance(libraryKey)?.instanceId)
      return Boolean(instance && !sourceErrors[instance.name]) && (!scoped || scopedKeys.has(libraryKey))
    }
    const scanResults = beginScanResults(result => {
      if (unreachable(result)) return true
      return scoped && !scopedKeys.has(result.library_key)
    })
    stage = 'resolving library titles'
    for (const [itemIndex, item] of items.entries()) {
      signal.throwIfAborted()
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
    signal.throwIfAborted()
    const lastRun = new Date().toISOString()
    // Compare the finished results the commit stores, which readers then see.
    // Raw catalog hashes can include private-tracker placeholders or unselected torrents.
    const finalResults = scanResults.results()
    const compared = compareScans(previousResults, finalResults, {
      settingsChanged,
      publicOnly: trackers === 'public' || judgedUnder.some(assessment => signatureParts(assessment)[2] === 'public'),
    })
    // The results before this scan may be the last ones with the label an ignore was saved under.
    await learnIgnoredEntries(previousResults)
    // Ignores that last until their targets change end where the titles this scan assessed have other targets. They are
    // worked out now and ended once the results are committed, so a scan that fails before ends none.
    const ignores = reviewIgnores(compared, dependencies.loadUserRules(), items, preferencesChanged)
    // Every result was judged by this scan, but only a whole scan covers the whole library scope.
    const firstSettings = { ...signatures, library: savedSettings?.library ?? signatures.library }
    const nextSettings =
      scoped && !previousResults.length
        ? finalResults.length
          ? firstSettings
          : savedSettings
        : scoped || previousResults.some(unreachable)
          ? withAssessment(savedSettings, signatures.assessment, items, finalResults)
          : signatures
    stage = 'saving scan results'
    await scanResults.commit(lastRun, nextSettings)
    scan.titlesRead(instances.filter(({ name }) => sourceErrors[name]).map(({ id }) => id))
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
      dependencies.settleImports(committed, Date.now(), { scan: { startedAt: started, readTitle } })
    } catch (error) {
      log('WARNING', `Could not update import tracking: ${errorMessage(error)}`)
    }
    try {
      const metadata = {
        durationSeconds: Math.round((Date.now() - started) / 100) / 10,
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
      { items, outOfScope: loaded.outOfScope, results: committed, sourceErrors },
      signal,
    )
    const partial = Object.keys(sourceErrors)
    if (partial.length) log('WARNING', `Notifications skipped after partial scan: ${partial.join(', ')} unavailable`)
    // No later scan finds these ignores ended or these releases lost, so the notified list takes them also when this
    // scan sends nothing or is cancelled, but only after the last scan's notifications, which would save an older one.
    const noted = previousPostScan.notifications.then(() => {
      try {
        dependencies.updateNotified(committed, comparison)
      } catch (error) {
        log('WARNING', `What this scan found may not be announced later: ${errorMessage(error)}`)
      }
    })
    const notified = partial.length
      ? noted
      : (async () => {
          try {
            await untilCancelled(noted, signal)
            await dependencies.autoNotifyNew(config, committed, comparison)
          } catch (error) {
            log(
              'WARNING',
              `Scan results were saved, but notifications ${signal.aborted ? 'were cancelled' : `failed: ${errorMessage(error)}`}`,
            )
          }
          await noted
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
    // Retries of one long outage would push every other scan out of the history.
    if (scan.retry && !cancelled) return
    try {
      const unchanged = committedResults().results
      const runAt = new Date().toISOString()
      await dependencies.recordScanHistory(compareScans(unchanged, unchanged), runAt, HISTORY_FILE, trigger, {
        durationSeconds: Math.round((Date.now() - started) / 100) / 10,
        outcome,
        error: cancelled ? 'Cancelled by user' : message,
      })
    } catch (historyError) {
      log('WARNING', `Could not save failed scan history: ${errorMessage(historyError)}`)
    }
  } finally {
    try {
      await anilist.save()
    } catch (error) {
      log('WARNING', `AniList cache could not be saved: ${errorMessage(error)}`)
    }
  }
}
