import assert from 'node:assert/strict'
import { assessTitle, type AssessmentSettings } from '../../server/assessment.js'
import type {
  ChainEntry,
  LocalItem,
  LocalSeason,
  ReleaseCandidate,
  ResultItem,
  SeaDexEntry,
} from '../../server/types.js'
import type { Release } from '../../shared/contracts.js'
import { listingViolations } from './listing-invariants.js'
import { seadexEntry } from './seadex-entry.js'

/** TEMPORARY: the old per-season call, through the title assessment. */
export function assessSeason(args: {
  item: LocalItem
  season: number
  local?: LocalSeason
  chain: ChainEntry[]
  best: Map<number, SeaDexEntry>
  libraryKey: string
  mappingId?: number
  arrUrl: string | null
  override?: { entry: ChainEntry | null; groupId: number | null; ids: number[] }
  settings?: AssessmentSettings
}): ResultItem {
  const results = assessTitle({
    item: args.item,
    chain: args.chain,
    ...(args.override
      ? { matches: new Map([[args.season, { entry: args.override.entry, ids: args.override.ids }]]) }
      : {}),
    catalog: args.best,
    libraryKey: args.libraryKey,
    ...(args.mappingId ? { mappingId: args.mappingId } : {}),
    arrUrl: args.arrUrl,
    ...(args.override ? { groupId: args.override.groupId } : {}),
    ...(args.settings ? { settings: args.settings } : {}),
  })
  for (const result of results)
    assert.deepEqual(listingViolations(result), [], `${result.title} season ${result.season} breaks a listing rule`)
  const result = results.find(found => found.season === args.season)
  assert.ok(result, `season ${args.season} is shown`)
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
    best: new Map([[listed, seadexEntry([release])]]),
    libraryKey: 'Sonarr:item1',
    arrUrl: null,
  })
  const label = options.cours && options.cours.length > 1 ? `Cour ${part + 1}` : undefined
  return result.releases.find(row => row.releaseGroup === release.releaseGroup && (!label || row.part === label))
}
