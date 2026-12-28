import { listedHashes } from './download-plan.js'
import { namedFiles, type AnyFiles } from './file-summaries.js'
import { isRecord } from './guards.js'
import { lastingPart, samePart } from './season-parts.js'

export interface IgnoredTarget {
  part: string
  group: string
  tracker: string
  info_hashes: string[]
  /** Missing on a target saved by 3.5.3 or earlier, which left out the torrents whose episodes the library held. */
  listed?: true
  /** The file lists that stand for a private release, which has no hash. Missing on one saved by 3.8.0 or earlier. */
  private_sources?: string[]
}

interface TargetRelease {
  part?: string
  releaseGroup: string
  tracker: string
  info_hashes: string[]
  target?: boolean
  torrent_files?: readonly { hash: string }[]
  selected_files?: readonly string[]
  private_sources?: readonly ({ id: string } & AnyFiles)[]
}

interface TargetSeason {
  arr?: string
  releases: readonly TargetRelease[]
}

interface CurrentTarget extends IgnoredTarget {
  torrents: ReadonlySet<string>
}

const targetKey = (target: IgnoredTarget): string =>
  JSON.stringify([
    lastingPart(target.part),
    target.group,
    target.tracker,
    target.info_hashes,
    target.private_sources ?? [],
  ])

function canonical<Target extends IgnoredTarget>(targets: readonly Target[]): Target[] {
  const byKey = new Map<string, Target>()
  for (const target of targets) {
    const copy = {
      ...target,
      info_hashes: [...new Set(target.info_hashes.map(hash => hash.toLowerCase()))].sort(),
      ...(target.private_sources ? { private_sources: [...new Set(target.private_sources)].sort() } : {}),
    }
    byKey.set(targetKey(copy), copy)
  }
  return [...byKey.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, t]) => t)
}

/** Another movie's files in the same release are not this movie's target. */
function privateSources(season: TargetSeason, release: TargetRelease): string[] {
  const own = new Set(season.arr === 'Radarr' ? release.selected_files : [])
  return (release.private_sources || [])
    .filter(source => !own.size || namedFiles(source).some(file => own.has(file.name)))
    .map(source => source.id)
}

function currentTargets(season: TargetSeason, part: string): CurrentTarget[] {
  return canonical(
    season.releases
      .filter(release => release.target === true && (!part || samePart(release.part || '', part)))
      .map(release => {
        const torrents = listedHashes(release)
        const sources = torrents.length ? [] : privateSources(season, release)
        return {
          part: release.part || '',
          group: release.releaseGroup,
          tracker: release.tracker,
          // Another movie's torrent in the same release is not this movie's target.
          info_hashes: season.arr === 'Radarr' ? release.info_hashes : torrents,
          listed: true,
          ...(sources.length ? { private_sources: sources } : {}),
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

function holdsTarget(saved: IgnoredTarget, current: CurrentTarget): boolean {
  const stored = saved.private_sources ? saved : { ...saved, private_sources: current.private_sources }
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

/** Asked of targets that hold, which then differ only where an earlier version saved less. */
export const savedByEarlierVersion = (stored: readonly IgnoredTarget[], current: readonly IgnoredTarget[]): boolean =>
  stored.some(target => !target.listed) || !sameIgnoreTargets(stored, current)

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
      (target.listed === undefined || target.listed === true) &&
      (target.private_sources === undefined ||
        (Array.isArray(target.private_sources) && target.private_sources.every(id => typeof id === 'string'))),
  )
  return targets.length ? canonical(targets) : null
}
