// The season scope: which files of a listed release one season, part or split season takes, read under one set of
// rules for the catalog, the assessment and saved results alike. See the glossary's "Season scope".

import { normalizeTorrentPath, planTorrents, torrentHashes } from '../shared/download-plan.js'
import { VIDEO_FILE, episodeFromFilename } from '../shared/releases.js'
import type { ReleaseCandidate, SeasonScope, SonarrEpisode } from './types.js'
import {
  episodeKey,
  holdsOnlySpecials,
  holdsUnreadEpisodes,
  mapEpisodes,
  numberedEpisodes,
  seriesFiles,
  type EpisodeAnchor,
  type EpisodeFile,
  type ListedFile,
  type PlacedFile,
} from './episode-map.js'

/** The season a file's own `SxxEyy` label names; null for a file with none. */
function fileSeason(name: string): number | null {
  const episode = episodeFromFilename(name)
  return episode?.explicit ? episode.season : null
}

/** The seasons a torrent's files label as `SxxEyy`, which are the seasons SeaDex lists it under. */
export function numberedSeasons(files: ListedFile[]): Set<number> {
  return new Set(files.flatMap(file => fileSeason(file.name) ?? []))
}

/**
 * The files one torrent holds for a season it is listed under: those labelled with that season when the torrent
 * labels several, else all of them. Size and count are those of the season's labelled files, or of the unlabelled
 * ones when none carries the season's label: a special labelled `S00Exx` is no file of a regular season.
 */
export function seasonFiles(
  files: ListedFile[],
  season: number,
  numbered: Set<number> = numberedSeasons(files),
): { files: ListedFile[]; size: number; count: number } {
  // A file without a label counts with season 0, as SeaDex's unlabelled torrents are listed there.
  const labelled = (target: number) => files.filter(file => (fileSeason(file.name) ?? 0) === target)
  const own = labelled(season)
  const counted = own.length || season === 0 ? own : files.filter(file => fileSeason(file.name) === null)
  return {
    files: numbered.size > 1 ? own : files,
    size: counted.reduce((sum, file) => sum + (file.length || 0), 0),
    count: counted.length,
  }
}

/** Every file a release lists for its season, or every file of its torrents when SeaDex's listing has none. */
const listedFiles = (release: ReleaseCandidate): ListedFile[] =>
  release.source_files?.length ? release.source_files : release.torrent_files?.flatMap(torrent => torrent.files) || []

/** The files a release lists beside every file of its torrents, as the catalog may list only one season's files. */
const everyFile = (release: ReleaseCandidate): ListedFile[] => [
  ...listedFiles(release),
  ...(release.torrent_files || []).flatMap(torrent => torrent.files),
]

/**
 * Whether a torrent numbers regular episodes without a season label. A batch can do so and still label a special
 * `S00Exx`, which then says nothing about the season its regular episodes belong to.
 */
export function hasUnlabelledEpisodes(files: ListedFile[]): boolean {
  return numberedEpisodes(files).some(item => !item.episode.explicit)
}

/** Episode numbers of a release's regular episodes, which tell complementary uploads from overlapping ones. */
export function listedEpisodes(release: ReleaseCandidate): number[] {
  return [...new Set(numberedEpisodes(listedFiles(release)).map(item => item.episode.episode))].sort(
    (left, right) => left - right,
  )
}

/** An episode as a file name gives it: its number with its season label, or with none when the name has no label. */
export interface LabelledEpisode {
  season: number | null
  episode: number
}

/**
 * A release's episodes as its file names give them, each with its season label, so `S01E01` and `S02E01` are two
 * episodes. They tell the complementary uploads of a whole SeaDex entry from overlapping ones.
 */
export function labelledEpisodes(release: ReleaseCandidate): LabelledEpisode[] {
  const episodes = new Map<string, LabelledEpisode>()
  for (const { episode } of numberedEpisodes(listedFiles(release)))
    episodes.set(`${episode.season}:${episode.episode}`, { season: episode.season, episode: episode.episode })
  return [...episodes.values()].sort(
    (left, right) => (left.season ?? -1) - (right.season ?? -1) || left.episode - right.episode,
  )
}

/**
 * The regular episodes a release numbers a season with: a release labelled by season is read in the target season,
 * else in its most frequent one, and a release numbered absolutely is read whole. `S00` specials never count. Of a
 * multi-series release, only the series named like one of `titles` counts.
 */
function seasonEpisodes(release: ReleaseCandidate, season: number, titles: string[]): EpisodeFile[] {
  const numbered = numberedEpisodes(listedFiles(release))
  const frequency = new Map<number, number>()
  for (const { episode } of numbered)
    if (episode.season && episode.season > 0) frequency.set(episode.season, (frequency.get(episode.season) || 0) + 1)
  const primary = frequency.has(season)
    ? season
    : ([...frequency].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null)
  return seriesFiles(
    numbered.filter(({ episode }) => episode.season === primary),
    titles,
  )
}

const distinctEpisodes = (files: EpisodeFile[]): number => new Set(files.map(item => item.episode.episode)).size

/**
 * Average size of one regular episode file of a season, so a season batch and a single cour compare on the same
 * scale; without numbered episodes, the release's size over its episode or file count.
 */
export function episodeBytes(
  release: ReleaseCandidate,
  episodeCount?: number | null,
  season?: number,
  titles: string[] = [],
): number {
  const episodes = seasonEpisodes(release, season ?? 0, titles)
  const count = distinctEpisodes(episodes)
  if (count > 0) return episodes.reduce((total, item) => total + (item.file.length || 0), 0) / count
  return (
    (release.size || 0) /
    (episodeCount && episodeCount > 0 ? episodeCount : release.file_count > 0 ? release.file_count : 1)
  )
}

/** How many episodes a release numbers ahead of episode 1 in a season: an episode 0. */
export function episodesNumberedAhead(release: ReleaseCandidate, season: number, titles: string[]): number {
  return new Set(
    seasonEpisodes(release, season, titles)
      .map(({ episode }) => episode.episode)
      .filter(number => number <= 0),
  ).size
}

/** Each file once, by its torrent path: of several items holding one file, the last. */
const uniqueFiles = <Item>(items: Item[], fileOf: (item: Item) => ListedFile): Item[] => [
  ...new Map(items.map(item => [normalizeTorrentPath(fileOf(item).name), item])).values(),
]

/** A listed release without the files a season scope selected of it. */
export function unscoped(release: ReleaseCandidate): ReleaseCandidate {
  const { selected_files: _selected, ...rest } = release
  return rest
}

const withFiles = (release: ReleaseCandidate, files: ListedFile[], episodes: number): ReleaseCandidate => ({
  ...release,
  file_count: episodes,
  size: files.reduce((sum, file) => sum + file.length, 0),
  selected_files: files.map(file => file.name),
})

/** A Radarr movie's or a Sonarr season 0's part, as it takes the files of a release. */
export interface MovieOrSpecialsPart {
  /** The Sonarr season, 0, or the season a Radarr movie is read as. */
  season: number
  /** Titles of the part's own series, which pick its files of a multi-series release. */
  titles: string[]
  /** The episodes the part takes: a movie's one, or its share of the specials. */
  episodes: number | null
  /** The episodes the part's earlier parts take. */
  start: number
}

/**
 * The season scope of a Radarr movie or a Sonarr season 0, which the episode map does not read, as Sonarr has no
 * regular episodes there to look files up in: a part takes as many episodes as it has of the first the release
 * numbers, in its most-labelled season, so a torrent of several movies listed for one gives it the first movie's file.
 * A release with more episodes than the part is read after the earlier parts' episodes; a part-sized one is taken as
 * uploaded. A release with fewer episodes than the part, or whose episodes cannot be read, is taken whole, as is one
 * whose taken files are all its files.
 */
export function movieOrSpecialsScope(
  release: ReleaseCandidate,
  { season, titles, episodes, start }: MovieOrSpecialsPart,
): ReleaseCandidate {
  const listed = listedFiles(release)
  if (!episodes || episodes <= 0 || !listed.length) return release
  const numbered = seasonEpisodes(release, season, titles)
  const numbers = [...new Set(numbered.map(({ episode }) => episode.episode))].sort((left, right) => left - right)
  if (numbers.length < episodes) return release
  const from = numbers.length > episodes ? start : 0
  const chosen = numbers.slice(from, from + episodes)
  if (!chosen.length || (chosen.length < episodes && holdsUnreadEpisodes(listed))) return release
  const selected = new Set(chosen)
  const files = uniqueFiles(
    numbered.filter(({ episode }) => selected.has(episode.episode)),
    item => item.file,
  ).map(item => item.file)
  // The catalog may already list only one season's files while the torrent holds other seasons or extras.
  const paths = new Set(files.map(file => normalizeTorrentPath(file.name)))
  if (everyFile(release).every(file => paths.has(normalizeTorrentPath(file.name)))) return release
  return withFiles(release, files, chosen.length)
}

/** Whether two listings are of one source: they share a torrent, or a private-tracker torrent's file list. */
export function sameSource(left: ReleaseCandidate, right: ReleaseCandidate): boolean {
  const sources = (release: ReleaseCandidate) => [
    ...torrentHashes(release),
    ...(release.private_sources || []).map(source => source.id),
  ]
  const own = new Set(sources(left))
  return sources(right).some(source => own.has(source))
}

/** One season, part or split season, as the episode map reads the releases SeaDex lists for it. */
export interface MappedPart {
  /** Where the part stands in Sonarr; a split season's anchor says where its entry starts. */
  anchor: EpisodeAnchor
  /** Titles of the part's own series, which pick its files of a multi-series release. */
  titles: string[]
  /** AniList's episode count of the part's entry; of a split season, that of the whole entry. */
  anilistEpisodes: number
  /** Every release of the part's SeaDex entry; the map says which of them the part lists. */
  candidates: ReleaseCandidate[]
}

/** A Sonarr season's parts, and what the episode map reads their releases against. */
export interface MappedSeason {
  /** Every episode Sonarr lists for the series, specials included. */
  episodes: SonarrEpisode[]
  /** The season's parts in order: its only part, its cours, or the season's share of a split season. */
  parts: MappedPart[]
  /** The title's other Sonarr seasons whose SeaDex entries list the same source as a release. */
  alsoListedFor: (release: ReleaseCandidate) => number[]
  /** The series' episode order, when Sonarr reports one. */
  episodeOrder?: string
}

/** A release as one Sonarr season's part lists it, with what the part takes of it, its `season_scope`. */
export type ScopedRelease = ReleaseCandidate & { season_scope: SeasonScope }

/**
 * The season scope of every release SeaDex lists for a season, through the episode map: for each part, each of its
 * candidates as the part lists and scopes it. Null where the part does not list the release: one whose video files are
 * all specials, extras or creditless openings and endings, a split season lacking any of its episodes, or a part none
 * of whose own episodes the release has files of, where it has files of others.
 * A release whose numbering does not fit the series' episode order selects no files and carries the misfit; one
 * taken whole, whose own episodes are every file it has, or none of whose files is any episode the series has,
 * selects none either.
 *
 * Each listed release carries its season scope: the part's files, their size and the episodes they are placed on,
 * with the part's episodes no file lands on. A leading-episode file is placed on a special, so it adds an episode
 * placed on and neither fills nor misses one of the part's. A release taken whole, whose episodes cannot be read or
 * land on none the series has, carries its full size and its video file count instead, and no missing episodes.
 *
 * A release listed for several parts of the season is mapped once, against the episodes of every part that lists it:
 * it numbers its episodes one way for all of them, and each part takes the files placed on its own episodes, the
 * entry's leading-episode file with the part holding the season's first episode.
 */
export function mappedSeasonScopes({
  episodes,
  parts,
  alsoListedFor,
  episodeOrder,
}: MappedSeason): (ScopedRelease | null)[][] {
  // A release of only specials, extras and creditless videos is no regular season's.
  const listings = parts.flatMap((part, index) =>
    part.candidates.flatMap((candidate, at) =>
      holdsOnlySpecials(listedFiles(candidate)) ? [] : [{ index, at, candidate }],
    ),
  )
  const sources: (typeof listings)[] = []
  for (const listing of listings) {
    const source = sources.find(members => members.some(member => sameSource(member.candidate, listing.candidate)))
    if (source) source.push(listing)
    else sources.push([listing])
  }
  const scopes = parts.map(part => part.candidates.map((): ScopedRelease | null => null))
  for (const members of sources) {
    const listing = [...new Set(members.map(member => member.index))].map(index => parts[index])
    const season = listing[0].anchor.season
    const anchor: EpisodeAnchor = {
      season,
      episodes: [...new Set(listing.flatMap(part => part.anchor.episodes))].sort((left, right) => left - right),
      ...(listing[0].anchor.entryStart === undefined ? {} : { entryStart: listing[0].anchor.entryStart }),
    }
    const map = mapEpisodes({
      files: uniqueFiles(
        members.flatMap(({ candidate }) => listedFiles(candidate)),
        file => file,
      ),
      episodes,
      anchor,
      titles: [...new Set(listing.flatMap(part => part.titles))],
      alsoListedFor: [...new Set(members.flatMap(({ candidate }) => alsoListedFor(candidate)))],
      anilistEpisodes: listing.reduce((sum, part) => sum + part.anilistEpisodes, 0),
      ...(episodeOrder ? { episodeOrder } : {}),
    })
    const leading = new Set(map.files.filter(item => item.episode?.season === 0).map(item => item.file))
    for (const { index, at, candidate } of members) {
      const own = parts[index].anchor
      const onOwn = (item: PlacedFile) =>
        item.episode?.season === own.season && own.episodes.includes(item.episode.episode)
      // A split season lists only the releases holding every one of its episodes.
      if (own.entryStart !== undefined && own.episodes.some(episode => map.missing.includes(episode))) continue
      if (map.misfit) {
        const listed = unscoped(candidate)
        scopes[index][at] = {
          ...listed,
          episode_misfit: map.misfit,
          season_scope: { file_count: listed.file_count, size: listed.size },
        }
        continue
      }
      const firstPart = own.episodes[0] === anchor.episodes[0]
      const taken = map.files.filter(
        item => map.taken.includes(item.file) && (onOwn(item) || (firstPart && leading.has(item.file))),
      )
      const names = new Set(listedFiles(candidate).map(file => normalizeTorrentPath(file.name)))
      const files = uniqueFiles(
        taken.filter(item => names.has(normalizeTorrentPath(item.file.name))),
        item => item.file,
      )
      // A release the map places files of, none on this part's own episodes, is another part's.
      if (!map.whole && !files.length && map.files.some(item => item.episode)) continue
      // A release none of whose files the map places on an episode the series has is taken whole, as nothing says
      // which of its files are the part's.
      if (map.whole || !files.length) {
        scopes[index][at] = {
          ...candidate,
          season_scope: {
            file_count: listedFiles(candidate).filter(file => VIDEO_FILE.test(file.name)).length,
            size: candidate.size,
          },
        }
        continue
      }
      const placedOn = new Set(files.flatMap(item => (item.episode ? [episodeKey(item.episode)] : []))).size
      const missing = own.episodes.filter(
        episode => !files.some(item => onOwn(item) && item.episode?.episode === episode),
      )
      const paths = new Set(files.map(item => normalizeTorrentPath(item.file.name)))
      const every = everyFile(candidate).every(file => paths.has(normalizeTorrentPath(file.name)))
      const scoped = every
        ? candidate
        : withFiles(
            candidate,
            files.map(item => item.file),
            placedOn,
          )
      scopes[index][at] = {
        ...scoped,
        season_scope: {
          file_count: placedOn,
          size: scoped.size,
          ...(scoped.selected_files ? { selected_files: scoped.selected_files } : {}),
          missing_episodes: missing,
        },
      }
    }
  }
  return scopes
}

/** The torrents a release's season scope takes files of: all of them unless it selects files of only some. */
export function scopeHashes(release: Pick<ReleaseCandidate, 'info_hashes' | 'selected_files' | 'torrent_files'>) {
  return planTorrents([{ release, category: '' }]).map(torrent => torrent.hash)
}
