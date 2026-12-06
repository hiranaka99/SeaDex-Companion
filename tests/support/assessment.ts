import assert from 'node:assert/strict'
import {
  assessTitle as assess,
  DEFAULT_ASSESSMENT,
  type AssessmentSettings,
  type TitleAssessment,
} from '../../server/assessment.js'
import { pickPart, type PartPick, type PickedPart } from '../../server/part-pick.js'
import type { LayoutPart } from '../../server/season-layout.js'
import type {
  ChainEntry,
  LocalFile,
  LocalItem,
  LocalSeason,
  ReleaseCandidate,
  ResultItem,
  ScopedCandidate,
} from '../../server/types.js'
import type { Release } from '../../shared/contracts.js'
import { listingViolations } from './listing-invariants.js'
import { seadexEntry } from './seadex-entry.js'

/**
 * `assessTitle` for tests: every season's result of the title, each of which must keep the listing rules of
 * `listingViolations`.
 */
export function assessTitle(input: TitleAssessment): ResultItem[] {
  const results = assess(input)
  for (const result of results)
    assert.deepEqual(listingViolations(result), [], `${result.title} season ${result.season} breaks a listing rule`)
  return results
}

/**
 * A release as a part of `episodes` episodes lists it whole, with the facts the pick compares it on: its size, its file
 * count, whether that is the part's episode count, and its size over that count. For tests of the pick itself; a
 * title assessment works the facts out from the season scope.
 */
export function listedWhole(release: ReleaseCandidate, episodes: number): ScopedCandidate {
  return {
    release,
    facts: {
      size: release.size,
      file_count: release.file_count,
      complete: release.file_count === episodes,
      episode_bytes: release.size / Math.max(1, release.file_count),
    },
  }
}

/**
 * The part pick of a part of `episodes` episodes whose SeaDex entry lists `releases`, each taken whole (`listedWhole`).
 * The part is season 1's only one unless `season` or `label` says otherwise, and the library holds every episode
 * of it in the files of the `owned` release groups, by name. For tests of the part pick itself; a title assessment
 * lays out its parts and works out what each takes of a release from the season scope.
 */
export function pickWhole(
  releases: ReleaseCandidate[],
  episodes: number,
  options: {
    settings?: Partial<AssessmentSettings>
    owned?: string[]
    files?: LocalFile[]
    season?: number
    label?: string
  } = {},
): PartPick {
  const { season = 1, owned = [] } = options
  const part: LayoutPart = {
    label: options.label ?? null,
    id: 1,
    anilistEpisodes: episodes,
    episodeCount: episodes,
    anchor: { season, episodes: [] },
    titles: [],
    ownership: { owned, have: owned, size: 0 },
  }
  return pickPart(
    part,
    seadexEntry(releases, { url: 'https://seadex.moe/1/' }),
    releases.map(release => listedWhole(release, episodes)),
    {
      season,
      ...(options.files ? { files: options.files } : {}),
      wholeSeason: !options.label,
      settings: { ...DEFAULT_ASSESSMENT, ...options.settings },
    },
  )
}

/** A part pick of a part with releases to judge; fails the test for a part SeaDex offers nothing to pick from. */
export function pickedPart(pick: PartPick): PickedPart {
  assert.ok(pick.picked, `the part has releases to judge, not ${pick.outcome}`)
  return pick
}

/** The result of one season the library shows, among a title assessment's. */
export function assessedSeason(results: ResultItem[], season: number): ResultItem {
  const result = results.find(found => found.season === season)
  assert.ok(result, `season ${season} is assessed`)
  return result
}

/**
 * The season scope a Sonarr season, or one of its cours, takes of a release SeaDex lists for it, read through the
 * title assessment: season `season` (default 1) of a series whose seasons hold `seasons` episodes, the season split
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
  const result = assessedSeason(
    assessTitle({
      item,
      chain,
      catalog: new Map([[listed, seadexEntry([release])]]),
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
    }),
    season,
  )
  const label = options.cours && options.cours.length > 1 ? `Cour ${part + 1}` : undefined
  return result.releases.find(row => row.releaseGroup === release.releaseGroup && (!label || row.part === label))
}
