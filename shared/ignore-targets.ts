// The targets an ignore that lasts until its targets change is set against, and compared with once a scan has
// assessed its season again (see **Ignored** in `GLOSSARY.md` and ADR 0005). Used by the server, which stores and
// compares them, and by the browser, which offers that kind of ignore only where there is a target to store.

import { isRecord } from './guards.js'

/** One target torrent of a season or part: the release the saved preferences pick for one of its stretches. */
export interface IgnoredTarget {
  /** The part's label, `''` for the unnamed part. */
  part: string
  group: string
  tracker: string
  /** The torrent's info hashes, lower-cased and sorted. */
  info_hashes: string[]
}

/** The fields of a listed release the targets are read from. */
interface TargetRelease {
  part?: string
  releaseGroup: string
  tracker: string
  info_hashes: readonly string[]
  target?: boolean
}

const targetKey = (target: IgnoredTarget): string =>
  JSON.stringify([target.part, target.group, target.tracker, target.info_hashes])

/** Targets in one order, each once, so two lists of the same targets are equal. */
function canonical(targets: readonly IgnoredTarget[]): IgnoredTarget[] {
  const byKey = new Map<string, IgnoredTarget>()
  for (const target of targets) {
    const copy = { ...target, info_hashes: [...new Set(target.info_hashes.map(hash => hash.toLowerCase()))].sort() }
    byKey.set(targetKey(copy), copy)
  }
  return [...byKey.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, t]) => t)
}

/**
 * The season's target torrents as a rule on this part would store them: those of the part's stretches, or of every
 * part for a rule on the whole season (`part` is `''`). Empty when the season or part has no target.
 */
export function ignoreTargets(season: { releases: readonly TargetRelease[] }, part: string): IgnoredTarget[] {
  return canonical(
    season.releases
      .filter(release => release.target === true && (!part || (release.part || '') === part))
      .map(release => ({
        part: release.part || '',
        group: release.releaseGroup,
        tracker: release.tracker,
        info_hashes: [...release.info_hashes],
      })),
  )
}

/** Whether two lists name the same target torrents, in any order. */
export function sameIgnoreTargets(left: readonly IgnoredTarget[], right: readonly IgnoredTarget[]): boolean {
  const a = canonical(left).map(targetKey)
  const b = canonical(right).map(targetKey)
  return a.length === b.length && a.every((key, index) => key === b[index])
}

/** Stored targets as the rules file holds them, each kept only when it is well formed; null when none is. */
export function parseIgnoreTargets(value: unknown): IgnoredTarget[] | null {
  if (!Array.isArray(value)) return null
  const targets = value.filter(
    (target): target is IgnoredTarget =>
      isRecord(target) &&
      typeof target.part === 'string' &&
      typeof target.group === 'string' &&
      typeof target.tracker === 'string' &&
      Array.isArray(target.info_hashes) &&
      target.info_hashes.every(hash => typeof hash === 'string'),
  )
  return targets.length ? canonical(targets) : null
}
