import { apiResource } from './http.js'
import { arrWrite, type ArrWriteInput } from './arr-writes.js'
import { log } from './logging.js'
import { forEachBounded } from './concurrency.js'
import { errorMessage } from '../shared/errors.js'
import { withArrApi } from './library.js'
import { configuredArrInstances, instanceSourceKey, sourceKeyOf, type ArrInstance } from '../shared/arr-instances.js'
import { libraryItemKey } from './user-rules.js'
import { seasonStatus } from '../shared/season-status.js'
import { addToList } from '../shared/maps.js'
import type { Config, JsonObject, LocalItem, LocalSeason, ResultItem } from './types.js'

/**
 * Whether a scan's season result and the Sonarr season it was loaded from call for unmonitoring the season: its
 * precise season status is Best owned, it is not Ignored, it is not Sonarr's season of specials, every episode Sonarr
 * lists for it has a file (unaired ones included), and Sonarr still monitors it.
 */
export function seasonToUnmonitor(result: ResultItem, season: LocalSeason | undefined): boolean {
  return (
    !!season &&
    !result.excluded &&
    !!result.season &&
    season.every_episode_has_file === true &&
    season.monitored === true &&
    seasonStatus(result).precise.kind === 'best'
  )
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
 * Unmonitors in Sonarr each season this scan loaded that `seasonToUnmonitor` picks, so Sonarr stops searching for a
 * release to replace its Best owned one. Only seasons the scan covered are considered, and nothing is saved: each scan
 * picks them again, so a season monitored again by hand is unmonitored again while it still qualifies. Never
 * monitors anything. Nothing is read or written unless the setting is on.
 */
export async function unmonitorBestOwned(config: Config, input: ArrWriteInput): Promise<void> {
  if (!config.arr_unmonitor_best_owned) return
  const seasonsByTitle = new Map<string, ResultItem[]>()
  for (const result of input.results) if (result.library_key) addToList(seasonsByTitle, result.library_key, result)
  const instances = configuredArrInstances(config).filter(instance => instance.kind === 'sonarr')
  // Instances are written at the same time, each catching its own failures; a cancelled scan is passed on once
  // every instance has settled.
  await forEachBounded(instances, instances.length, async instance => {
    if (input.sourceErrors[instance.name]) return
    const items = input.items.filter(item => sourceKeyOf(item) === instanceSourceKey(instance))
    const targets = seriesToUnmonitor(items, seasonsByTitle)
    if (!targets.length) return
    try {
      await withArrApi(instance, async base => {
        for (const target of targets)
          for (const season of await unmonitorSeasons(instance, base, target))
            log('INFO', `Unmonitored ${target.item.title} Season ${season} in ${instance.name}`)
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      log('WARNING', `Monitoring changes could not be written to ${instance.name}: ${errorMessage(error)}`)
    }
  })
}
