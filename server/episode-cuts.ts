import type { EpisodeCuts } from '../shared/contracts.js'
import { sameEpisodes } from '../shared/releases.js'
import { cutNames } from './episode-map.js'
import type { SeasonScope } from './types.js'

/** Only cuts that fill the same episodes can take each other's place in a download. */
export function episodeCuts(scope: SeasonScope | undefined, selected: readonly string[] = []): EpisodeCuts[] {
  return (scope?.episode_files || []).flatMap(({ file, episodes }) => {
    if (!selected.includes(file.name)) return []
    const others = (scope?.alternate_cuts || []).filter(cut => sameEpisodes(new Set(cut.episodes), new Set(episodes)))
    if (!others.length) return []
    const files = [file, ...others.map(cut => cut.file)]
    const labels = cutNames(files.map(each => each.name))
    return [
      { episodes, cuts: files.map(({ name, length }, index) => ({ file: name, label: labels[index], size: length })) },
    ]
  })
}
