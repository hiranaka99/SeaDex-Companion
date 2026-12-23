import type { EpisodeCuts } from './contracts.js'
import { normalizeTorrentPath } from './download-plan.js'

interface CutRelease {
  size: number
  selected_files?: string[]
  cuts?: EpisodeCuts[]
}

export const cutTaken = ({ cuts }: EpisodeCuts, chosen: readonly string[]): EpisodeCuts['cuts'][number] =>
  cuts.find(cut => chosen.includes(cut.file)) ?? cuts[0]

/** `chosen` names only cuts taken in place of the default one, at most one for each episode. */
export function cutsListed(release: Pick<CutRelease, 'cuts'>, chosen: readonly string[]): boolean {
  const places = chosen.map(file =>
    (release.cuts || []).findIndex(({ cuts }) => cuts.slice(1).some(cut => cut.file === file)),
  )
  return !places.includes(-1) && new Set(places).size === chosen.length
}

export function withCuts<R extends CutRelease>(release: R, chosen: readonly string[] | undefined): R {
  if (!chosen?.length || !release.selected_files) return release
  const replaced = new Map<string, string>()
  let { size } = release
  for (const episode of release.cuts || []) {
    const taken = cutTaken(episode, chosen)
    replaced.set(episode.cuts[0].file, taken.file)
    size += taken.size - episode.cuts[0].size
  }
  return { ...release, size, selected_files: release.selected_files.map(name => replaced.get(name) ?? name) }
}

/** Tells whether files already sent hold a file of the release, or another cut of the same episode. */
export function cutInScope(
  releases: readonly Pick<CutRelease, 'cuts'>[],
  scope: ReadonlySet<string>,
): (name: string) => boolean {
  const held = new Set(scope)
  for (const { cuts: episodes } of releases)
    for (const { cuts } of episodes || []) {
      const paths = cuts.map(cut => normalizeTorrentPath(cut.file))
      if (paths.some(path => scope.has(path))) for (const path of paths) held.add(path)
    }
  return name => held.has(normalizeTorrentPath(name))
}
