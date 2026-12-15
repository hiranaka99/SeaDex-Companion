import { isRecord } from './guards.js'

export interface IgnoredTarget {
  part: string
  group: string
  tracker: string
  info_hashes: string[]
}

interface TargetRelease {
  part?: string
  releaseGroup: string
  tracker: string
  info_hashes: readonly string[]
  target?: boolean
}

const targetKey = (target: IgnoredTarget): string =>
  JSON.stringify([target.part, target.group, target.tracker, target.info_hashes])

function canonical(targets: readonly IgnoredTarget[]): IgnoredTarget[] {
  const byKey = new Map<string, IgnoredTarget>()
  for (const target of targets) {
    const copy = { ...target, info_hashes: [...new Set(target.info_hashes.map(hash => hash.toLowerCase()))].sort() }
    byKey.set(targetKey(copy), copy)
  }
  return [...byKey.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, t]) => t)
}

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

export function sameIgnoreTargets(left: readonly IgnoredTarget[], right: readonly IgnoredTarget[]): boolean {
  const a = canonical(left).map(targetKey)
  const b = canonical(right).map(targetKey)
  return a.length === b.length && a.every((key, index) => key === b[index])
}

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
