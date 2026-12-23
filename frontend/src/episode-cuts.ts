import type { AnyRelease } from '../../shared/contracts.js'
import { cutTaken } from '../../shared/episode-cuts.js'
import { episodeNumbersLabel } from '../../shared/releases.js'
import { formatBytes } from './utils.js'

export interface CutChoice {
  episodes: string
  cuts: { file: string; label: string; size: string; checked: boolean }[]
}

export interface CutsView {
  chosen: readonly string[]
  choices: CutChoice[]
  /** An NZB brings every cut, so there is nothing to choose. */
  usenet: boolean
}

export function cutsView(
  release: Pick<AnyRelease, 'cuts'>,
  chosen: readonly string[],
  protocol: 'torrent' | 'usenet',
): CutsView | null {
  if (!release.cuts?.length) return null
  return {
    chosen,
    usenet: protocol === 'usenet',
    choices: release.cuts.map(each => ({
      episodes: episodeNumbersLabel(each.episodes) ?? '',
      cuts: each.cuts.map(cut => ({
        file: cut.file,
        label: cut.label,
        size: formatBytes(cut.size) || '0 B',
        checked: cut === cutTaken(each, chosen),
      })),
    })),
  }
}

export function chooseCut(release: Pick<AnyRelease, 'cuts'>, chosen: readonly string[], file: string): string[] {
  return (release.cuts || []).flatMap(each => {
    const taken = each.cuts.find(cut => cut.file === file) ?? cutTaken(each, chosen)
    return taken === each.cuts[0] ? [] : [taken.file]
  })
}
