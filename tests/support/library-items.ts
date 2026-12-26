import { seriesEpisodes } from '../../server/library.js'
import type { LocalItem, LocalSeason } from '../../server/types.js'

export interface CountedSeason extends LocalSeason {
  episode_count?: number
  episode_numbers?: number[]
}

export type CountedItem = Omit<LocalItem, 'seasons'> & { seasons: Record<number, CountedSeason> }

const numbersOf = ({ episode_count: count = 0, episode_numbers: numbers }: CountedSeason): number[] =>
  numbers ?? Array.from({ length: count }, (_, index) => index + 1)

/** Lists the episodes that a fixture only counts per season. */
export function withEpisodes({ seasons, ...item }: CountedItem): LocalItem {
  return {
    ...item,
    ...(item.arr === 'Sonarr' && !item.episodes
      ? {
          episodes: seriesEpisodes(
            Object.entries(seasons).flatMap(([season, held]) =>
              numbersOf(held).map(episodeNumber => ({ seasonNumber: Number(season), episodeNumber })),
            ),
          ),
        }
      : {}),
    seasons: Object.fromEntries(
      Object.entries(seasons).map(([season, { episode_count: _count, episode_numbers: _numbers, ...held }]) => [
        season,
        held,
      ]),
    ),
  }
}
