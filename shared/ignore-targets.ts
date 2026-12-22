import type { EpisodeSelection } from './contracts.js'
import { isRecord } from './guards.js'
import { listedHashes } from './releases.js'

export interface IgnoredTarget {
  part: string
  group: string
  tracker: string
  info_hashes: string[]
  /** Missing on a target saved by 3.5.3 or earlier, which left out the torrents whose episodes the library held. */
  listed?: true
}

interface TargetRelease {
  part?: string
  releaseGroup: string
  tracker: string
  info_hashes: string[]
  target?: boolean
  episode_selection?: Pick<EpisodeSelection, 'listed_hashes'>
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
        info_hashes: listedHashes(release),
        listed: true,
      })),
  )
}

export function sameIgnoreTargets(left: readonly IgnoredTarget[], right: readonly IgnoredTarget[]): boolean {
  const a = canonical(left).map(targetKey)
  const b = canonical(right).map(targetKey)
  return a.length === b.length && a.every((key, index) => key === b[index])
}

function holdsTarget(stored: IgnoredTarget, current: IgnoredTarget): boolean {
  if (targetKey(stored) === targetKey(current)) return true
  return (
    !stored.listed &&
    stored.info_hashes.length > 0 &&
    stored.info_hashes.every(hash => current.info_hashes.includes(hash)) &&
    targetKey({ ...stored, info_hashes: current.info_hashes }) === targetKey(current)
  )
}

export function ignoreHolds(stored: readonly IgnoredTarget[], current: readonly IgnoredTarget[]): boolean {
  const unmatched = canonical(current)
  for (const target of canonical(stored)) {
    const index = unmatched.findIndex(candidate => holdsTarget(target, candidate))
    if (index < 0) return false
    unmatched.splice(index, 1)
  }
  return !unmatched.length
}

export const savedBeforeListing = (targets: readonly IgnoredTarget[]): boolean => targets.some(target => !target.listed)

export function parseIgnoreTargets(value: unknown): IgnoredTarget[] | null {
  if (!Array.isArray(value)) return null
  const targets = value.filter(
    (target): target is IgnoredTarget =>
      isRecord(target) &&
      typeof target.part === 'string' &&
      typeof target.group === 'string' &&
      typeof target.tracker === 'string' &&
      Array.isArray(target.info_hashes) &&
      target.info_hashes.every(hash => typeof hash === 'string') &&
      (target.listed === undefined || target.listed === true),
  )
  return targets.length ? canonical(targets) : null
}
