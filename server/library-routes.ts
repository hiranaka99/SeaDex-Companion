import { anilistRuntime } from './anilist.js'
import { readOnlyConfig } from './config.js'
import { loadScanHistory, scanHistoryRevision } from './history.js'
import { HttpError } from './http-error.js'
import { readJson, sendJson } from './http-response.js'
import { log } from './logging.js'
import { cachedJson } from './cached-json.js'
import { clearResults, currentResults, resultsRevision, savedResultsInfo } from './current-results.js'
import { isReleaseChange, restoreReleaseChanges, reviewReleaseChanges } from './release-changes.js'
import { libraryResults } from './results-view.js'
import { route, type Route } from './router.js'
import { titleFiles } from './title-files.js'
import { scanCoordinator } from './scan-coordinator.js'
import { setExclusion, setSeasonMapping, setTitleMapping, validSeasonMappingIds } from './user-rules.js'
import { readLedger, usenetRuntime } from './usenet-runtime.js'
import { isRecord } from '../shared/guards.js'
import { ignoreTargets } from '../shared/ignore-targets.js'
import {
  IGNORE_KINDS,
  type IgnoreKind,
  type IgnoreRuleChange,
  type ReleaseChange,
  type ReleaseChangeRestore,
  type ReleaseChangeReview,
  type ResultsMutation,
  type ResultsResponse,
  type ScannedDataInfo,
  type TitleFiles,
} from '../shared/contracts.js'

/** Matches feed the running scan, so they only change between scans. */
function requireIdleScan(): void {
  if (scanCoordinator().scanning())
    throw new HttpError(409, 'Wait for the current scan to finish before changing a match')
}

/** The results changes of these routes, chained so they run one at a time. Never rejects. */
let resultsChanges: Promise<unknown> = Promise.resolve()

/**
 * Makes a change to what the results read, such as marking release changes reviewed, and answers it with the results
 * revisions just before and after it. Changes run one at a time, each once the one before it was written, so no
 * other change of these routes moves the results in between.
 */
function resultsChange<T extends object>(change: () => Promise<T>): Promise<T & ResultsMutation> {
  const turn = resultsChanges.then(async () => {
    const previous = resultsRevision()
    const answer = await change()
    return { ok: true as const, ...answer, previous_results_revision: previous, results_revision: resultsRevision() }
  })
  resultsChanges = turn.catch(() => undefined)
  return turn
}

/** The library results as the browser reads them (`libraryResults`), kept serialized and compressed per results revision. */
const results = cachedJson()
/** The file manifest of the title last asked for, kept serialized and compressed per results revision. */
const manifests = cachedJson()
/** The scan history, kept serialized and compressed per history revision. */
const history = cachedJson()

export const libraryRoutes: Route[] = [
  route('GET', '/api/results', ({ response }) => {
    const revision = resultsRevision()
    results.send(response, revision, () => {
      const current = currentResults()
      return {
        ...current,
        results: libraryResults(current.results),
        results_revision: revision,
      } satisfies ResultsResponse
    })
  }),
  route('GET', /^\/api\/titles\/([^/]+)\/files$/, ({ response, params }) => {
    let libraryKey = ''
    try {
      libraryKey = decodeURIComponent(params[0])
    } catch {
      // A key that does not decode names no title.
    }
    const revision = resultsRevision()
    const manifest = titleFiles(currentResults().results, libraryKey, revision)
    if (!manifest) throw new HttpError(404, 'Library title not found — run a scan first')
    // The tag names the title as well as the revision, so one title's manifest never revalidates another's.
    manifests.send(response, `${revision}\u0000${libraryKey}`, () => manifest satisfies TitleFiles)
  }),
  route('GET', '/api/history', ({ response }) =>
    history.send(response, scanHistoryRevision(), () => ({ scans: loadScanHistory() })),
  ),
  route('GET', '/api/anilist/search', async ({ response, url }) => {
    const query = String(url.searchParams.get('q') || '').trim()
    if (query.length < 2) throw new HttpError(400, 'Enter at least two characters')
    sendJson(response, 200, { results: await anilistRuntime().search(query) })
  }),
  route('POST', '/api/mapping-overrides', async ({ request, response }) => {
    requireIdleScan()
    const data = await readJson(request)
    requireIdleScan()
    const libraryKey = String(data.library_key || '').trim()
    const results = currentResults().results.filter(result => result.library_key === libraryKey)
    if (!libraryKey || !results.length) throw new HttpError(404, 'Library title not found — run a scan first')
    if (data.season !== undefined) {
      const season = data.season
      if (!Number.isSafeInteger(season) || season <= 0)
        throw new HttpError(400, 'A positive Sonarr season number is required')
      if (!results.some(result => result.arr === 'Sonarr' && result.season === season))
        throw new HttpError(404, 'Season not found — run a scan first')
      const ids = data.anilist_ids
      if (ids !== null && !validSeasonMappingIds(ids))
        throw new HttpError(
          400,
          'Choose 1–20 distinct AniList IDs in episode order, or null to restore automatic matching',
        )
      await setSeasonMapping(libraryKey, season, ids)
      log(
        'INFO',
        `${ids === null ? 'Removed season AniList match' : `Set season AniList match to ${ids.join(', ')}`} for ${libraryKey} season ${season}`,
      )
      return sendJson(response, 200, { ok: true, season, anilist_ids: ids })
    }
    const anilistId = data.anilist_id == null ? null : Number(data.anilist_id)
    if (anilistId !== null && (!Number.isInteger(anilistId) || anilistId <= 0))
      throw new HttpError(400, 'A valid AniList ID is required')
    await setTitleMapping(libraryKey, anilistId)
    log(
      'INFO',
      `${anilistId === null ? 'Removed manual AniList match' : `Set manual AniList match to ${anilistId}`} for ${libraryKey}`,
    )
    sendJson(response, 200, { ok: true, anilist_id: anilistId })
  }),
  route('POST', '/api/exclusions', async ({ request, response }) => {
    const data = await readJson(request)
    const libraryKey = String(data.library_key || '').trim()
    const season = Number(data.season || 0)
    const part = String(data.part || '').trim()
    const excluded = Boolean(data.excluded)
    const kind: IgnoreKind = data.kind == null ? 'always' : data.kind
    if (!IGNORE_KINDS.includes(kind)) throw new HttpError(400, 'An ignore lasts "always" or "until_targets_change"')
    const findSeason = () =>
      currentResults().results.find(result => result.library_key === libraryKey && (result.season || 0) === season)
    if (!libraryKey || !Number.isInteger(season) || season < 0 || !findSeason()) {
      throw new HttpError(404, 'Season not found — run a scan first')
    }
    const answer = (await resultsChange(async () => {
      // The targets are read as the change's turn comes, so they are those of the results it changes.
      const targets =
        excluded && kind === 'until_targets_change' ? ignoreTargets(findSeason() ?? { releases: [] }, part) : undefined
      if (targets && !targets.length)
        throw new HttpError(400, 'SeaDex lists no target for this to change, so it can only be ignored always')
      await setExclusion(libraryKey, season, part, excluded, targets)
      return { excluded }
    })) satisfies IgnoreRuleChange
    const name = `${libraryKey} season ${season || 'Movie'}${part ? ` ${part}` : ''}`
    log(
      'INFO',
      excluded
        ? `Ignored ${name} ${kind === 'always' ? 'always' : 'until SeaDex changes its targets'}`
        : `Restored ${name}`,
    )
    sendJson(response, 200, answer)
  }),
  route('POST', '/api/release-changes/review', async ({ request, response }) => {
    const { ids } = await readJson(request)
    if (
      !Array.isArray(ids) ||
      !ids.every((id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 100)
    ) {
      throw new HttpError(400, 'Provide the change IDs to mark reviewed')
    }
    sendJson(
      response,
      200,
      (await resultsChange(async () => ({ reviewed: await reviewReleaseChanges(ids) }))) satisfies ReleaseChangeReview,
    )
  }),
  route('POST', '/api/release-changes/restore', async ({ request, response }) => {
    const { changes } = await readJson(request)
    if (
      !Array.isArray(changes) ||
      changes.length > 10_000 ||
      !changes.every(
        (entry: unknown) =>
          isRecord(entry) &&
          typeof entry.key === 'string' &&
          entry.key.length > 0 &&
          entry.key.length <= 2_000 &&
          isReleaseChange(entry.change),
      )
    ) {
      throw new HttpError(400, 'Provide the reviewed changes to restore')
    }
    sendJson(
      response,
      200,
      (await resultsChange(async () => ({
        restored: await restoreReleaseChanges(changes as { key: string; change: ReleaseChange }[]),
      }))) satisfies ReleaseChangeRestore,
    )
  }),
  route('GET', '/api/scanned-data', ({ response }) => {
    const cache = anilistRuntime().cacheInfo()
    const saved = savedResultsInfo()
    const info: ScannedDataInfo = {
      cache_entries: cache.entries,
      results: saved.results,
      last_run: saved.last_run,
      cache_valid: cache.valid,
      results_valid: saved.valid,
    }
    sendJson(response, 200, { ok: true, ...info })
  }),
  route('DELETE', '/api/scanned-data', ({ response }) => {
    if (scanCoordinator().scanning())
      throw new HttpError(409, 'Wait for the current scan to finish before clearing scanned data', { ok: false })
    const cleared = {
      cacheEntries: anilistRuntime().clear(),
      results: clearResults(),
    }
    scanCoordinator().clearProgress()
    usenetRuntime().resultsChanged(readOnlyConfig(), [], readLedger(), 'scanned data cleared')
    log(
      'INFO',
      `Scanned data cleared (saved results: ${cleared.results}; AniList cache entries: ${cleared.cacheEntries})`,
    )
    sendJson(response, 200, { ok: true, cleared })
  }),
]
