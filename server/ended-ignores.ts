// Ending the ignores that last until their targets change (see **Ignored** in `GLOSSARY.md` and ADR 0005). Once a
// scan has assessed its titles, each such ignore on a season of an assessed title is compared with the targets that
// season or part has now. Any difference ends it: a target added, removed or with another torrent, or no target left,
// as on a season the results no longer have. The scan works out which end in memory (`ignoresToEnd`) and ends them in
// the user rules once its results are committed (`endIgnores`); the comparison then carries why each ended, for scan
// history and notifications.

import { errorMessage } from '../shared/errors.js'
import { ignoreTargets, sameIgnoreTargets } from '../shared/ignore-targets.js'
import { seasonPart, unnamedPartName } from '../shared/season-parts.js'
import { log } from './logging.js'
import { endTargetIgnores, libraryItemKey, targetIgnoresOf, type TargetIgnore, type UserRules } from './user-rules.js'
import type { LocalItem, ResultItem } from './types.js'

/** An ignore until its targets change that a scan ends. */
export interface EndedIgnore {
  /** The rule as the scan read it. */
  ignore: TargetIgnore
  /** The title the rule is on, as the log names it. */
  title: string
  /** The season the rule is on, as the scan assessed it; absent when the scan's results no longer have it. */
  season?: ResultItem
  /** Scan history's line for it, which names the season or part and why the ignore ended. */
  description: string
}

/**
 * The ignores until their targets change on the seasons of the titles a scan assessed that the scan ends: each whose
 * stored targets differ from those its season or part has now, and each on a season the scan's results no longer
 * have, which has no target left. A scan whose assessment settings changed says the release preferences picked
 * another release; any other says SeaDex's target changed.
 */
export function ignoresToEnd(
  results: readonly ResultItem[],
  rules: UserRules,
  assessed: readonly LocalItem[],
  settingsChanged: boolean,
): EndedIgnore[] {
  if (!rules.ignore_targets) return []
  const reason = settingsChanged ? 'your preferences now pick another release' : "SeaDex's target changed"
  const seasons = new Map<string, ResultItem>()
  for (const result of results)
    if (result.library_key) seasons.set(`${result.library_key}:${result.season || 0}`, result)
  return assessed.flatMap(item => {
    const libraryKey = libraryItemKey(item)
    return targetIgnoresOf(rules, libraryKey).flatMap((ignore): EndedIgnore[] => {
      const season = seasons.get(`${libraryKey}:${ignore.season}`)
      if (!season) {
        const name = ignore.part || unnamedPartName({ season: ignore.season || null })
        return [
          {
            ignore,
            title: item.title,
            description: `${name} no longer ignored: its season is no longer in the results`,
          },
        ]
      }
      if (sameIgnoreTargets(ignore.targets, ignoreTargets(season, ignore.part))) return []
      const name = seasonPart(season, ignore.part)?.name ?? (ignore.part || unnamedPartName(season))
      return [{ ignore, title: item.title, season, description: `${name} no longer ignored: ${reason}` }]
    })
  })
}

/**
 * Ends these ignores in the user rules, in one write, and resolves with those it ended; a rule switched or set again
 * since the scan read it is kept (`endTargetIgnores`). A failed write is logged and ends none: every rule is kept, and
 * the next scan finds the same differences.
 */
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
