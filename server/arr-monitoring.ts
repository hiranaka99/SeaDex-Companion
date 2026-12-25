import { apiResource } from './http.js'
import { forEachBounded } from './concurrency.js'
import { arrWrite, editTitles, forEachArrInstance, isAbort, type ArrWriteInput } from './arr-writes.js'
import { log } from './logging.js'
import { withArrApi } from './library.js'
import type { ArrInstance } from '../shared/arr-instances.js'
import { libraryItemKey } from './user-rules.js'
import { anyPartIgnored } from '../shared/download-plan.js'
import { seasonStatus } from '../shared/season-status.js'
import type { Config, JsonObject, LocalItem, LocalSeason, ResultItem } from './types.js'

function monitoredBestOwned(result: ResultItem, loaded: LocalSeason | undefined): loaded is LocalSeason {
  return (
    !!loaded && !anyPartIgnored(result) && loaded.monitored === true && seasonStatus(result).precise.kind === 'best'
  )
}

export function seasonToUnmonitor(result: ResultItem, season: LocalSeason | undefined): boolean {
  return (
    monitoredBestOwned(result, season) &&
    !!result.season &&
    !result.later_part_announced &&
    season.every_episode_has_file === true
  )
}

interface SeriesToUnmonitor {
  item: LocalItem
  seasons: number[]
}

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
 * The series goes back exactly as read, with only `seasons` unmonitored.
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

async function unmonitorSonarr(instance: ArrInstance, items: LocalItem[], seasonsByTitle: Map<string, ResultItem[]>) {
  const targets = seriesToUnmonitor(items, seasonsByTitle)
  if (!targets.length) return
  await withArrApi(instance, async base => {
    const distinct = new Set(targets.map(target => target.item.id)).size === targets.length
    const completed: number[][] = []
    let failure: { index: number; error: unknown } | undefined
    try {
      await forEachBounded(targets, distinct ? 4 : 1, async (target, index) => {
        try {
          completed[index] = await unmonitorSeasons(instance, base, target)
        } catch (error) {
          if (isAbort(error)) throw error
          if (!failure || index < failure.index) failure = { index, error }
        }
      })
    } finally {
      completed.forEach((seasons, index) => {
        for (const season of seasons)
          log('INFO', `Unmonitored ${targets[index].item.title} Season ${season} in ${instance.name}`)
      })
    }
    if (failure) throw failure.error
  })
}

async function unmonitorRadarr(instance: ArrInstance, items: LocalItem[], seasonsByTitle: Map<string, ResultItem[]>) {
  const movies = items.filter(item =>
    (seasonsByTitle.get(libraryItemKey(item)) || []).some(result => monitoredBestOwned(result, item.seasons[0])),
  )
  if (!movies.length) return
  const titles = new Map(movies.map(movie => [Number(movie.id), movie.title]))
  await withArrApi(instance, base =>
    editTitles(instance, base, [...titles.keys()], { monitored: false }, written => {
      for (const id of written) log('INFO', `Unmonitored ${titles.get(id)} in ${instance.name}`)
    }),
  )
}

export async function unmonitorBestOwned(config: Config, input: ArrWriteInput): Promise<void> {
  if (!config.arr_unmonitor_best_owned) return
  await forEachArrInstance(input, config, 'Monitoring changes', (instance, items, seasonsByTitle) =>
    (instance.kind === 'sonarr' ? unmonitorSonarr : unmonitorRadarr)(instance, items, seasonsByTitle),
  )
}
