// Ending the ignores that last until their targets change (see **Ignored** in `GLOSSARY.md` and ADR 0005). Once a
// scan has assessed its titles, each such ignore on an assessed season or part is compared with the targets that
// season or part has now. Any difference ends it: a target added, removed or with another torrent, or no target
// left. The scan's comparison then carries why each ended, for scan history and notifications.

import { ignoreTargets, sameIgnoreTargets, type IgnoredTarget } from '../shared/ignore-targets.js'
import { seasonPart, unnamedPartName } from '../shared/season-parts.js'
import { endTargetIgnores, targetIgnoresOf, type UserRules } from './user-rules.js'
import type { ResultItem } from './types.js'

/** An ignore until its targets change that a scan found other targets for. */
export interface IgnoreLapse {
  ruleKey: string
  /** The season the rule is on, as the scan assessed it. */
  season: ResultItem
  /** The part the rule is on, `''` for a rule on the whole season. */
  part: string
  /** The targets the season or part has now. */
  targets: IgnoredTarget[]
  /** Scan history's line for it, which names the season or part and why the ignore ended. */
  description: string
}

/**
 * The ignores until their targets change, on the seasons of the titles a scan assessed (by library key), whose
 * stored targets differ from those the season or part has now. A scan whose assessment settings changed says the
 * release preferences picked another release; any other says SeaDex's target changed.
 */
export function lapsedIgnores(
  results: readonly ResultItem[],
  rules: UserRules,
  assessed: ReadonlySet<string>,
  settingsChanged: boolean,
): IgnoreLapse[] {
  if (!rules.ignore_targets) return []
  const reason = settingsChanged ? 'your preferences now pick another release' : "SeaDex's target changed"
  return results.flatMap(season => {
    if (!season.library_key || !assessed.has(season.library_key)) return []
    return targetIgnoresOf(rules, season.library_key, season.season).flatMap(rule => {
      const targets = ignoreTargets(season, rule.part)
      if (sameIgnoreTargets(rule.targets, targets)) return []
      const name = seasonPart(season, rule.part)?.name ?? (rule.part || unnamedPartName(season))
      return [
        {
          ruleKey: rule.ruleKey,
          season,
          part: rule.part,
          targets,
          description: `${name} no longer ignored: ${reason}`,
        },
      ]
    })
  })
}

/** Ends the lapsed ignores in the user rules, and resolves with those it ended (`endTargetIgnores`). */
export async function endLapsedIgnores(lapses: readonly IgnoreLapse[]): Promise<IgnoreLapse[]> {
  const ended = new Set(await endTargetIgnores(lapses))
  return lapses.filter(lapse => ended.has(lapse.ruleKey))
}
