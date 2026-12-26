import assert from 'node:assert/strict'
import { assessTitle as assess, type AssessmentSettings, type TitleAssessment } from '../../server/assessment.js'
import { pickPart, type PartPick, type PickedPart } from '../../server/part-pick.js'
import type { ChainEntry, LocalFile, ReleaseCandidate, ResultItem, ScopedCandidate } from '../../server/types.js'
import type { Release } from '../../shared/contracts.js'
import { DEFAULT_RELEASE_PREFERENCES, DEFAULT_TRACKER_MODE } from '../../shared/settings.js'
import { groupKey } from '../../shared/season-parts.js'
import { withEpisodes, type CountedItem } from './library-items.js'
import { listingViolations } from './listing-invariants.js'
import { seadexEntry } from './seadex-entry.js'

export const DEFAULT_ASSESSMENT: AssessmentSettings = {
  preferences: DEFAULT_RELEASE_PREFERENCES,
  verify: true,
  trackers: DEFAULT_TRACKER_MODE,
}

interface CountedAssessment
  extends
    Omit<TitleAssessment, 'item' | 'settings' | 'groupId'>,
    Partial<Pick<TitleAssessment, 'settings' | 'groupId'>> {
  item: CountedItem
}

export function assessTitle({ item, ...input }: CountedAssessment): ResultItem[] {
  const results = assess({
    settings: DEFAULT_ASSESSMENT,
    groupId: input.chain[0]?.id ?? null,
    ...input,
    item: withEpisodes(item),
  })
  for (const result of results)
    assert.deepEqual(listingViolations(result), [], `${result.title} season ${result.season} breaks a listing rule`)
  return results
}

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
  const numbers = Array.from({ length: episodes }, (_, index) => index + 1)
  return pickPart(
    {
      label: options.label ?? null,
      entry: seadexEntry(releases, { url: 'https://seadex.moe/1/' }),
      candidates: releases.map(release => listedWhole(release, episodes)),
      holdings: {
        ...(options.files ? { files: options.files } : {}),
        ...(owned.length
          ? { episodes: numbers, episodesByGroup: new Map(owned.map(group => [groupKey(group), new Set(numbers)])) }
          : {}),
        wholeSeason: !options.label,
        named: owned,
        partial: owned,
        size: 0,
      },
    },
    { season, settings: { ...DEFAULT_ASSESSMENT, ...options.settings } },
  )
}

export function pickedPart(pick: PartPick): PickedPart {
  assert.ok(pick.picked, `the part has releases to judge, not ${pick.outcome}`)
  return pick
}

export function assessedSeason(results: ResultItem[], season: number): ResultItem {
  const result = results.find(found => found.season === season)
  assert.ok(result, `season ${season} is assessed`)
  return result
}

export function listedScope(
  release: ReleaseCandidate,
  options: { seasons: Record<number, number>; season?: number; cours?: number[]; part?: number },
): Release | undefined {
  const { season = 1, part = 0 } = options
  const seasons = Object.fromEntries(
    Object.entries(options.seasons).map(([number, count]) => [number, { groups: [], size: 0, episode_count: count }]),
  )
  const item: CountedItem = { arr: 'Sonarr', id: 1, title: 'Show', seasons }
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
