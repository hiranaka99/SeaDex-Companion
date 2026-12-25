import type { EpisodeCuts } from '../shared/contracts.js'
import { sameEpisodes } from '../shared/releases.js'
import { cutNames } from './episode-map.js'
import type { SeasonScope } from './types.js'

/** Only cuts that fill the same episodes can take each other's place in a download. */
export function episodeCuts(scope: SeasonScope | undefined, selected: readonly string[] = []): EpisodeCuts[] {
  const taken = scope?.episode_files || []
  return taken.flatMap(({ file, episodes }) => {
    if (!selected.includes(file.name)) return []
    const fillsSame = (other: { episodes: number[] }) => sameEpisodes(new Set(other.episodes), new Set(episodes))
    const others = (scope?.alternate_cuts || []).filter(fillsSame)
    if (!others.length || taken.filter(fillsSame).length > 1) return []
    const files = [file, ...others.map(cut => cut.file)]
    const labels = cutNames(files.map(each => each.name))
    return [
      { episodes, cuts: files.map(({ name, length }, index) => ({ file: name, label: labels[index], size: length })) },
    ]
  })
}
