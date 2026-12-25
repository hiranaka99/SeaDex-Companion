import { listedHashes } from './download-plan.js'
import { isRecord } from './guards.js'
import { lastingPart, samePart } from './season-parts.js'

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
  torrent_files?: readonly { hash: string }[]
}

interface TargetSeason {
  arr?: string
  releases: readonly TargetRelease[]
}

interface CurrentTarget extends IgnoredTarget {
  torrents: ReadonlySet<string>
}

const targetKey = (target: IgnoredTarget): string =>
  JSON.stringify([lastingPart(target.part), target.group, target.tracker, target.info_hashes])

function canonical<Target extends IgnoredTarget>(targets: readonly Target[]): Target[] {
  const byKey = new Map<string, Target>()
  for (const target of targets) {
    const copy = { ...target, info_hashes: [...new Set(target.info_hashes.map(hash => hash.toLowerCase()))].sort() }
    byKey.set(targetKey(copy), copy)
  }
  return [...byKey.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, t]) => t)
}

function currentTargets(season: TargetSeason, part: string): CurrentTarget[] {
  return canonical(
    season.releases
      .filter(release => release.target === true && (!part || samePart(release.part || '', part)))
      .map(release => {
        const torrents = listedHashes(release)
        return {
          part: release.part || '',
          group: release.releaseGroup,
          tracker: release.tracker,
          // Another movie's torrent in the same release is not this movie's target.
          info_hashes: season.arr === 'Radarr' ? release.info_hashes : torrents,
          listed: true,
          torrents: new Set(torrents),
        }
      }),
  )
}

export const ignoreTargets = (season: TargetSeason, part: string): IgnoredTarget[] =>
  currentTargets(season, part).map(({ torrents: _torrents, ...target }) => target)

export function sameIgnoreTargets(left: readonly IgnoredTarget[], right: readonly IgnoredTarget[]): boolean {
  const a = canonical(left).map(targetKey)
  const b = canonical(right).map(targetKey)
  return a.length === b.length && a.every((key, index) => key === b[index])
}

export function changedTargets(
  previous: TargetSeason,
  current: TargetSeason,
  part: string,
): { lost: IgnoredTarget[]; gained: IgnoredTarget[] } {
  const [before, after] = [previous, current].map(season => currentTargets(season, part))
  const missingFrom = (targets: readonly CurrentTarget[], others: readonly CurrentTarget[]) => {
    const keys = new Set(others.map(targetKey))
    return targets.filter(target => !keys.has(targetKey(target)))
  }
  return { lost: missingFrom(before, after), gained: missingFrom(after, before) }
}

function holdsTarget(stored: IgnoredTarget, current: CurrentTarget): boolean {
  if (targetKey(stored) === targetKey(current)) return true
  return (
    !stored.listed &&
    stored.info_hashes.length > 0 &&
    stored.info_hashes.every(hash => current.torrents.has(hash)) &&
    targetKey({ ...stored, info_hashes: current.info_hashes }) === targetKey(current)
  )
}

export function ignoreHolds(stored: readonly IgnoredTarget[], season: TargetSeason, part: string): boolean {
  const unmatched = currentTargets(season, part)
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
