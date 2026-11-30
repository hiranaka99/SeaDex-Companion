import assert from 'node:assert/strict'
import { assessSeason as assess } from '../../server/assessment.js'
import type { ChainEntry, LocalItem, LocalSeason, ReleaseCandidate } from '../../server/types.js'
import type { Release } from '../../shared/contracts.js'
import { listingViolations } from './listing-invariants.js'

/** `assessSeason` for tests: every result it returns must keep the listing rules of `listingViolations`. */
export function assessSeason(...args: Parameters<typeof assess>): ReturnType<typeof assess> {
  const result = assess(...args)
  assert.deepEqual(listingViolations(result), [], `${result.title} season ${result.season} breaks a listing rule`)
  return result
}

/**
 * The season scope a Sonarr season, or one of its cours, takes of a release SeaDex lists for it, read through the
 * season assessment: season `season` (default 1) of a series whose seasons hold `seasons` episodes, the season split
 * into cours of `cours` episodes (default: one part), the release listed for cour `part` (from 0) alone. Undefined
 * where the part does not list the release.
 */
export function listedScope(
  release: ReleaseCandidate,
  options: { seasons: Record<number, number>; season?: number; cours?: number[]; part?: number },
): Release | undefined {
  const { season = 1, part = 0 } = options
  const numbers = (count: number) => Array.from({ length: count }, (_, index) => index + 1)
  const seasons = Object.fromEntries(
    Object.entries(options.seasons).map(([number, count]): [string, LocalSeason] => [
      number,
      { groups: [], size: 0, episode_count: count, episode_numbers: numbers(count) },
    ]),
  )
  const item: LocalItem = { arr: 'Sonarr', id: 1, title: 'Show', seasons }
  const chain = Object.entries(options.seasons).map(([number, count]): ChainEntry => {
    const counts = Number(number) === season && options.cours ? options.cours : [count]
    const id = Number(number) * 100
    return {
      season: Number(number),
      id,
      ids: counts.map((_, index) => id + index),
      episodeCount: counts.reduce((sum, cour) => sum + cour, 0),
      parts: counts.map((cour, index) => ({ id: id + index, episodeCount: cour })),
    }
  })
  const listed = season * 100 + part
  const result = assessSeason({
    item,
    season,
    local: seasons[season],
    chain,
    best: new Map([
      [listed, { url: 'https://seadex.moe/x/', notes: '-', releases: [], seasons: { 0: { candidates: [release] } } }],
    ]),
    libraryKey: 'Sonarr:item1',
    arrUrl: null,
  })
  const label = options.cours && options.cours.length > 1 ? `Cour ${part + 1}` : undefined
  return result.releases.find(row => row.releaseGroup === release.releaseGroup && (!label || row.part === label))
}
