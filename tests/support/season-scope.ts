import { seasonScope } from '../../server/season-scope.js'
import type { ReleaseCandidate } from '../../server/types.js'

/**
 * The season scope a season or part takes of a listed release: `episodes` episodes of Sonarr season `season`
 * (default 1), the `part`th (from 0) of `parts`, starting `offset` episodes into the season (default: the parts before
 * it, each of `episodes` episodes), of a season of `total` episodes (default: `parts` parts of `episodes` each),
 * `leading` of them leading episodes (default: none).
 */
export function partScope(
  release: ReleaseCandidate,
  options: {
    episodes: number
    season?: number
    part?: number
    parts?: number
    offset?: number
    total?: number
    leading?: number
    titles?: string[]
  },
): ReleaseCandidate {
  const { episodes, season = 1, part = 0, parts = 1, titles = [] } = options
  return seasonScope(release, {
    season,
    offset: options.offset ?? part * episodes,
    titles,
    take: { parts, episodes, total: options.total ?? parts * episodes, leading: options.leading ?? 0 },
  })
}
