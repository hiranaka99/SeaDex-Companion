import { apiResource } from './http.js'
import { arrWrite, forEachArrInstance, inEditBatches, isAbort, type ArrWriteInput } from './arr-writes.js'
import { log } from './logging.js'
import { withArrApi } from './library.js'
import type { ArrInstance } from '../shared/arr-instances.js'
import { libraryItemKey } from './user-rules.js'
import { seasonIgnored } from '../shared/download-plan.js'
import { seasonStatus } from '../shared/season-status.js'
import type { Config, JsonObject, LocalItem, LocalSeason, ResultItem } from './types.js'

/**
 * Whether a result's precise season status is Best owned, it is not Ignored, and the library season it was loaded
 * from is still monitored: the whole rule for a Radarr movie (whose library season is its season 0, carrying the
 * movie's own flag), and the start of `seasonToUnmonitor`.
 */
function monitoredBestOwned(result: ResultItem, loaded: LocalSeason | undefined): loaded is LocalSeason {
  return !!loaded && !seasonIgnored(result) && loaded.monitored === true && seasonStatus(result).precise.kind === 'best'
}

/**
 * Whether a scan's season result and the Sonarr season it was loaded from call for unmonitoring the season: its
 * precise season status is Best owned, it is not Ignored, it is not Sonarr's season of specials, every episode Sonarr
 * lists for it has a file (unaired ones included), and Sonarr still monitors it.
 */
export function seasonToUnmonitor(result: ResultItem, season: LocalSeason | undefined): boolean {
  return monitoredBestOwned(result, season) && !!result.season && season.every_episode_has_file === true
}

/** A series a scan loaded, and the numbers of its seasons to unmonitor. */
interface SeriesToUnmonitor {
  item: LocalItem
  seasons: number[]
}

/** The series of one instance with at least one season to unmonitor. */
function seriesToUnmonitor(items: LocalItem[], seasonsByTitle: Map<string, ResultItem[]>): SeriesToUnmonitor[] {
  return items.flatMap(item => {
    const seasons = (seasonsByTitle.get(libraryItemKey(item)) || [])
      .filter(result => seasonToUnmonitor(result, item.seasons[Number(result.season)]))
      .map(result => Number(result.season))
      .sort((left, right) => left - right)
    return seasons.length ? [{ item, seasons }] : []
  })
}

/**
 * Reads the series fresh and writes it back with only `seasons` unmonitored, which Sonarr's series update passes on
 * to their episodes. The series flag and every other field go back as read. Answers the seasons it unmonitored: a
 * season the fresh read shows unmonitored already is not changed, and a series Sonarr no longer has is skipped.
 */
async function unmonitorSeasons(instance: ArrInstance, base: string, target: SeriesToUnmonitor): Promise<number[]> {
  const url = `${base}/series/${target.item.id}`
  const series = (await apiResource(url, instance.key, {}, true)) as JsonObject | null
  if (!series || !Array.isArray(series.seasons)) return []
  const seasons = series.seasons as JsonObject[]
  const changed = seasons
    .filter(season => season.monitored !== false && target.seasons.includes(Number(season.seasonNumber)))
    .map(season => Number(season.seasonNumber))
  if (!changed.length) return []
  await arrWrite(instance, url, 'PUT', {
    ...series,
    seasons: seasons.map(season =>
      changed.includes(Number(season.seasonNumber)) ? { ...season, monitored: false } : season,
    ),
  })
  return changed
}

/**
 * Unmonitors the Sonarr seasons `seasonToUnmonitor` picks, one series at a time, logging each season it changed. A
 * series whose read or write fails does not stop the next; once every series has been tried, the first failure is
 * thrown, so the instance gets one warning. A cancelled scan is passed on at once.
 */
async function unmonitorSonarr(instance: ArrInstance, items: LocalItem[], seasonsByTitle: Map<string, ResultItem[]>) {
  const targets = seriesToUnmonitor(items, seasonsByTitle)
  if (!targets.length) return
  await withArrApi(instance, async base => {
    const failures: unknown[] = []
    for (const target of targets) {
      try {
        for (const season of await unmonitorSeasons(instance, base, target))
          log('INFO', `Unmonitored ${target.item.title} Season ${season} in ${instance.name}`)
      } catch (error) {
        if (isAbort(error)) throw error
        failures.push(error)
      }
    }
    if (failures.length) throw failures[0]
  })
}

/**
 * Unmonitors the Radarr movies `monitoredBestOwned` picks through the movie editor, in batches as status tags are
 * written, logging each movie once its batch is written. Nothing else about the movies is written.
 */
async function unmonitorRadarr(instance: ArrInstance, items: LocalItem[], seasonsByTitle: Map<string, ResultItem[]>) {
  const movies = items.filter(item =>
    (seasonsByTitle.get(libraryItemKey(item)) || []).some(result => monitoredBestOwned(result, item.seasons[0])),
  )
  if (!movies.length) return
  await withArrApi(instance, base =>
    inEditBatches(movies, async batch => {
      await arrWrite(instance, `${base}/movie/editor`, 'PUT', {
        movieIds: batch.map(movie => movie.id),
        monitored: false,
      })
      for (const movie of batch) log('INFO', `Unmonitored ${movie.title} in ${instance.name}`)
    }),
  )
}

/**
 * Unmonitors each Sonarr season that `seasonToUnmonitor` picks and each Radarr movie that `monitoredBestOwned` picks,
 * so Sonarr and Radarr stop searching for a release to replace a Best owned one. Only titles this scan loaded are
 * considered, and nothing is saved: each scan picks them again, so a season or movie monitored again by hand is
 * unmonitored again while it still qualifies. Never monitors anything. Nothing is read or written unless the setting
 * is on.
 */
export async function unmonitorBestOwned(config: Config, input: ArrWriteInput): Promise<void> {
  if (!config.arr_unmonitor_best_owned) return
  await forEachArrInstance(input, config, 'Monitoring changes', (instance, items, seasonsByTitle) =>
    (instance.kind === 'sonarr' ? unmonitorSonarr : unmonitorRadarr)(instance, items, seasonsByTitle),
  )
}
