import type { EpisodeCuts } from './contracts.js'
import { normalizeTorrentPath, planTorrents, type PlannedTorrent } from './download-plan.js'
import type { EstimatableRelease } from './download-estimate.js'
import { cutInScope } from './episode-cuts.js'
import { namedFiles, namesEveryFile, type AnyFiles } from './file-summaries.js'

export interface WantedFiles {
  /** Undefined means every file of the source. */
  files?: readonly string[]
  /** Every file of the source, or undefined when its list is not complete. */
  listed?: readonly string[]
  releases: readonly { cuts?: EpisodeCuts[] }[]
}

type SourcedRelease = EstimatableRelease & { private_sources?: ({ id: string } & AnyFiles)[] }

const everyName = (lists: readonly AnyFiles[]): string[] | undefined =>
  lists.length && lists.every(list => namedFiles(list).length && namesEveryFile(list))
    ? lists.flatMap(list => namedFiles(list).map(file => file.name))
    : undefined

export function plannedFiles({ hash, selectedFiles, releases }: PlannedTorrent): WantedFiles {
  const lists = releases.flatMap(release =>
    (release.torrent_files || []).filter(list => list.hash.toLowerCase() === hash),
  )
  return { files: selectedFiles, listed: everyName(lists), releases }
}

function privateFiles(release: SourcedRelease, source: AnyFiles): WantedFiles | null {
  const paths = (list: AnyFiles) => namedFiles(list).map(file => normalizeTorrentPath(file.name))
  const selected = release.selected_files?.length ? release.selected_files : undefined
  const own = new Set(paths(source))
  const known = new Set((release.private_sources || []).flatMap(paths))
  const placed = selected?.every(name => known.has(normalizeTorrentPath(name)))
  const files = placed ? selected?.filter(name => own.has(normalizeTorrentPath(name))) : selected
  if (files && !files.length) return null
  return {
    files,
    listed: everyName([source]),
    releases: [release],
  }
}

/** The files a release takes from one of its sources, or null when it takes none. */
export function wantedFiles(release: SourcedRelease, sourceId: string): WantedFiles | null {
  const source = release.private_sources?.find(each => each.id === sourceId)
  if (source) return privateFiles(release, source)
  const planned = planTorrents([{ release, category: '' }]).find(entry => entry.hash === sourceId.toLowerCase())
  return planned ? plannedFiles(planned) : null
}

/** The wanted files a download does not fetch, or undefined when some are missing but which ones is not known. */
export function missingFiles(scope: readonly string[] | undefined, wanted: WantedFiles): string[] | undefined {
  if (!scope?.length) return []
  const names = wanted.files ?? wanted.listed
  if (!names) return undefined
  const held = cutInScope(wanted.files ? wanted.releases : [], new Set(scope.map(normalizeTorrentPath)))
  return [...new Map(names.map(name => [normalizeTorrentPath(name), name])).values()].filter(name => !held(name))
}

/** Tells whether a download that fetches `scope`, or everything without one, fetches every file of a send. */
export const downloadCovers = (scope: readonly string[] | undefined, wanted: WantedFiles): boolean =>
  missingFiles(scope, wanted)?.length === 0
