import { errorMessage } from '../shared/errors.js'
import {
  changedTargets,
  ignoreHolds,
  ignoreTargets,
  savedBeforeListing,
  type IgnoredTarget,
} from '../shared/ignore-targets.js'
import { sameGroup, samePart, savedPart, seasonPart, seasonParts, unnamedPartName } from '../shared/season-parts.js'
import { trackerKey } from '../shared/send-routes.js'
import { log } from './logging.js'
import type { ScanComparison, SeasonComparison } from './scan-comparison.js'
import { editedReleases } from './seadex-listing.js'
import {
  endTargetIgnores,
  libraryItemKey,
  nameIgnoredEntries,
  renewTargetIgnores,
  targetIgnoresByTitle,
  type TargetIgnore,
  type UserRules,
} from './user-rules.js'
import type { LocalItem, ResultItem } from './types.js'

export interface EndedIgnore {
  ignore: TargetIgnore
  title: string
  season?: ResultItem
  description: string
}

export interface OutdatedIgnore {
  ignore: TargetIgnore
  current: IgnoredTarget[]
}

const TARGET_CHANGED = 'its target changed'
const SEADEX_CHANGED = "SeaDex's target changed"
const PREFERENCES_CHANGED = 'your preferences now pick another release'

type ReleaseName = Pick<IgnoredTarget, 'part' | 'group' | 'tracker'>

const sameRelease = (left: ReleaseName, right: ReleaseName): boolean =>
  left.part === right.part &&
  sameGroup(left.group, right.group) &&
  trackerKey(left.tracker) === trackerKey(right.tracker)

/** An episode another part had before, or has now, only moved: AniList's episode counts decide where a part ends. */
function changedSonarrEpisodes(previous: ResultItem, current: ResultItem, part: string) {
  const episodesOf = (season: ResultItem, only: string) =>
    seasonParts(season).flatMap(({ key, sonarrEpisodes }) => (!only || samePart(key, only) ? sonarrEpisodes : []))
  const [before, after] = [previous, current].map(season => new Set(episodesOf(season, '')))
  if (!before.size || !after.size) return { added: false, removed: false }
  return {
    added: episodesOf(current, part).some(episode => !before.has(episode)),
    removed: episodesOf(previous, part).some(episode => !after.has(episode)),
  }
}

function endedReason(
  { targets, part }: TargetIgnore,
  { previous, current }: SeasonComparison,
  preferencesChanged: boolean,
): string {
  if (!previous || !ignoreHolds(targets, previous, part)) return TARGET_CHANGED
  const { lost, gained } = changedTargets(previous, current, part)
  const changed = [...lost, ...gained]
  const rematched = (key: string) => seasonPart(previous, key)?.anilistId !== seasonPart(current, key)?.anilistId
  if (changed.some(target => rematched(target.part))) return 'its AniList match changed'
  const edited = editedReleases(previous, current)?.filter(
    release => (!part || samePart(release.part, part)) && !rematched(release.part),
  )
  if (!edited) return TARGET_CHANGED
  const editedTargets = changed.filter(target => edited.some(release => sameRelease(release, target)))
  const { added, removed } = changedSonarrEpisodes(previous, current, part)
  const episodesChanged = removed || (added && gained.length > 0)
  const bestLeftNoTarget = !gained.length && edited.some(release => release.best)
  if (preferencesChanged) {
    // Preferences choose between releases, so only a release that stays a target with other torrents rules them out.
    if (
      editedTargets.some(target => [lost, gained].every(targets => targets.some(other => sameRelease(other, target))))
    )
      return SEADEX_CHANGED
    return editedTargets.length || episodesChanged || bestLeftNoTarget ? TARGET_CHANGED : PREFERENCES_CHANGED
  }
  if (editedTargets.length) return SEADEX_CHANGED
  if (episodesChanged) return 'its episodes in Sonarr changed'
  return bestLeftNoTarget ? SEADEX_CHANGED : TARGET_CHANGED
}

export function reviewIgnores(
  comparison: ScanComparison,
  rules: UserRules,
  assessed: readonly LocalItem[],
  preferencesChanged: (title: LocalItem) => boolean,
): { ending: EndedIgnore[]; outdated: OutdatedIgnore[] } {
  const outdated: OutdatedIgnore[] = []
  if (!rules.ignore_targets) return { ending: [], outdated }
  const byTitle = targetIgnoresByTitle(rules)
  const seasons = new Map<string, SeasonComparison>()
  for (const season of comparison.seasons) {
    const { library_key: libraryKey, season: number } = season.current
    if (libraryKey) seasons.set(`${libraryKey}:${number || 0}`, season)
  }
  const ending = assessed.flatMap(item => {
    const libraryKey = libraryItemKey(item)
    const ignores = byTitle.get(libraryKey)
    if (!ignores) return []
    return ignores.flatMap((ignore): EndedIgnore[] => {
      const compared = seasons.get(`${libraryKey}:${ignore.season}`)
      if (!compared) {
        const name = ignore.part || unnamedPartName({ season: ignore.season || null })
        return [
          {
            ignore,
            title: item.title,
            description: `${name} no longer ignored: its season is no longer in the results`,
          },
        ]
      }
      const season = compared.current
      if (ignoreHolds(ignore.targets, season, ignore.part)) {
        if (savedBeforeListing(ignore.targets)) outdated.push({ ignore, current: ignoreTargets(season, ignore.part) })
        return []
      }
      const covered = ignore.part ? savedPart(season, ignore.part) : seasonPart(season, '')
      const name = covered?.name ?? (ignore.part || unnamedPartName(season))
      const reason = endedReason(ignore, compared, preferencesChanged(item))
      return [{ ignore, title: item.title, season, description: `${name} no longer ignored: ${reason}` }]
    })
  })
  return { ending, outdated }
}

async function saveAgain(change: () => Promise<void>): Promise<void> {
  try {
    await change()
  } catch (error) {
    log('WARNING', `Ignores saved by an earlier version could not be saved again: ${errorMessage(error)}`)
  }
}

export const learnIgnoredEntries = (results: readonly ResultItem[]): Promise<void> =>
  saveAgain(() => nameIgnoredEntries(results))

export const renewIgnores = (outdated: readonly OutdatedIgnore[], results: readonly ResultItem[]): Promise<void> =>
  saveAgain(async () => {
    if (outdated.length) await renewTargetIgnores(outdated.map(({ ignore, current }) => ({ ...ignore, current })))
    await nameIgnoredEntries(results)
  })

export async function endIgnores(ending: readonly EndedIgnore[]): Promise<EndedIgnore[]> {
  if (!ending.length) return []
  try {
    const keys = new Set(await endTargetIgnores(ending.map(({ ignore }) => ignore)))
    const ended = ending.filter(({ ignore }) => keys.has(ignore.ruleKey))
    for (const { title, description } of ended) log('INFO', `${title}: ${description}`)
    return ended
  } catch (error) {
    log('WARNING', `Ignores whose targets changed could not be ended: ${errorMessage(error)}`)
    return []
  }
}
