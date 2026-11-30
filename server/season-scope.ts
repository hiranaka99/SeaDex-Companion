// The season scope: which files of a listed release one season, part or split season takes, read under one set of
// rules for the catalog, the assessment and saved results alike. See the glossary's "Season scope".

import { normalizeTorrentPath, planTorrents, torrentHashes } from '../shared/download-plan.js'
import { VIDEO_FILE } from '../shared/releases.js'
import type { BundledSpecialFile, ReleaseCandidate, SeasonScope, SonarrEpisode } from './types.js'
import type { AbsoluteStretch } from './season-layout.js'
import {
  episodeKey,
  heldEpisodes,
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

/**
 * The version of the season scope, the rules that decide which releases a season lists and which of their files it
 * takes, and which of them is a part's target. Raise it with every change to those rules: the scan signs its results
 * with it, and results judged under an earlier version listed, selected or picked others, so they are not comparable
 * and the next full scan is a baseline.
 * - Version 7 reads bonus material numbered like episodes, creditless cuts and a group's own season tags for what
 *   they are, gives an episode one file and a file of two episodes both, and aligns a title's seasons with its
 *   AniList entries by what explains most of their episode counts, where version 6 took the entries in turn.
 * - Version 6 takes a season's or part's bundled specials with its own episodes, where version 5 left every file
 *   labelled as a special out but a leading episode's.
 * - Version 5 recognises a season's leading episodes from Sonarr's absolute numbers, where version 4 counted the
 *   episodes a listed release numbers ahead of episode 1 and guessed the special by title or air date.
 * - Version 4 picks a part's target by the episodes its releases hold of the part and the size of the part's files,
 *   where version 3 compared them as SeaDex lists them.
 * - Version 3 lists a Sonarr season's releases from its entry's release list through the episode map, where version
 *   2 listed those the catalog filed under the season.
 * - Version 2 looks each file up among Sonarr's episodes, where the results signed without a version counted
 *   episodes.
 */
export const SEASON_SCOPE_VERSION = 7

/** Every file a release lists, or every file of its torrents when it lists none. */
const listedFiles = (release: ReleaseCandidate): ListedFile[] =>
  release.source_files?.length ? release.source_files : release.torrent_files?.flatMap(torrent => torrent.files) || []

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
    episodes.set(episodeKey(episode), { season: episode.season, episode: episode.episode })
  return [...episodes.values()].sort(byLabelledEpisode)
}

/** Orders episodes as file names give them by season, unlabelled ones first, then by number. */
export const byLabelledEpisode = (left: LabelledEpisode, right: LabelledEpisode): number =>
  (left.season ?? -1) - (right.season ?? -1) || left.episode - right.episode

/**
 * The regular episodes a release numbers a season with: a release labelled by season is read in the target season,
 * else in its most frequent one, and a release numbered absolutely is read whole. `S00` specials never count. Of a
 * multi-series release, only the series named like one of `titles` counts.
 */
function seasonEpisodes(release: ReleaseCandidate, season: number, titles: string[]): EpisodeFile[] {
  const numbered = numberedEpisodes(listedFiles(release))
  const primary = readSeason(numbered, season)
  return seriesFiles(
    numbered.filter(({ episode }) => episode.season === primary),
    titles,
  )
}

/** The season a release is read in for a season: that one where it labels it, else its most-labelled regular one. */
function readSeason(numbered: EpisodeFile[], season: number): number | null {
  const frequency = new Map<number, number>()
  for (const { episode } of numbered)
    if (episode.season && episode.season > 0) frequency.set(episode.season, (frequency.get(episode.season) || 0) + 1)
  return frequency.has(season) ? season : ([...frequency].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null)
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
  if (
    namesEveryFile(
      release,
      files.map(file => file.name),
    )
  )
    return release
  return withFiles(release, files, chosen.length)
}

/**
 * The size and file count a Radarr movie's or a Sonarr season 0's pick compares a release at: those of its files
 * labelled with the season `movieOrSpecialsScope` reads it in, so unlabelled extras beside them do not count, else
 * those of the whole release.
 */
export function labelledSeason(
  release: ReleaseCandidate,
  season: number,
): Pick<ReleaseCandidate, 'size' | 'file_count'> {
  const numbered = numberedEpisodes(listedFiles(release))
  const primary = readSeason(numbered, season)
  if (primary === null) return { size: release.size, file_count: release.file_count }
  const files = uniqueFiles(
    numbered.filter(({ episode }) => episode.season === primary),
    item => item.file,
  ).map(item => item.file)
  return { size: files.reduce((sum, file) => sum + (file.length || 0), 0), file_count: files.length }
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

/** One season, part or split season, as the episode map reads the releases of its SeaDex entry. */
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

/** Items grouped by the source of their release: those sharing a torrent, or a private tracker's file list, are one. */
function bySource<Item extends { candidate: ReleaseCandidate }>(items: Item[]): Item[][] {
  const sources: Item[][] = []
  for (const item of items) {
    const source = sources.find(members => members.some(member => sameSource(member.candidate, item.candidate)))
    if (source) source.push(item)
    else sources.push([item])
  }
  return sources
}

/** Whether `names` hold every file a release lists, so a selection of them is the whole release. */
function namesEveryFile(release: ReleaseCandidate, names: string[]): boolean {
  const paths = new Set(names.map(normalizeTorrentPath))
  return listedFiles(release).every(file => paths.has(normalizeTorrentPath(file.name)))
}

/**
 * The season scope of every release of a season's SeaDex entries, through the episode map: for each part, each of its
 * candidates as the part lists and scopes it. Null where the part does not list the release: one whose video files are
 * all specials, extras or creditless openings and endings, a split season lacking any of its episodes, or a part none
 * of whose own episodes the release has files of, where it has files of others.
 * A release whose numbering does not fit the series' episode order selects no files and carries the misfit; one
 * taken whole, whose own episodes are every file it has, or none of whose files is any episode the series has,
 * selects none either.
 *
 * Each listed release carries its season scope: the part's files, their size and the episodes they are placed on,
 * with the part's episodes no file lands on. A leading-episode file is placed on a special, so it adds an episode
 * placed on and neither fills nor misses one of the part's. A file of several episodes goes with the part that holds
 * its first, and fills every episode it holds. A release taken whole, whose episodes cannot be read or
 * land on none the series has, carries its full size and its video file count instead, and no missing episodes.
 *
 * A release listed for several parts of the season is mapped once, against the episodes of every part that lists it:
 * it numbers its episodes one way for all of them, and each part takes the files placed on its own episodes, the
 * files of the season's leading episodes with the first part, whose anchor gives them.
 *
 * The bundled specials beside them are given out across the title's seasons once every season is scoped
 * (`withTitleBundledSpecials`).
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
  const scopes = parts.map(part => part.candidates.map((): ScopedRelease | null => null))
  for (const members of bySource(listings)) {
    const listing = [...new Set(members.map(member => member.index))].map(index => parts[index])
    const season = listing[0].anchor.season
    const leading = listing.find(part => part.anchor.leading?.length)?.anchor.leading
    const anchor: EpisodeAnchor = {
      season,
      episodes: [...new Set(listing.flatMap(part => part.anchor.episodes))].sort((left, right) => left - right),
      ...(listing[0].anchor.entryStart === undefined ? {} : { entryStart: listing[0].anchor.entryStart }),
      ...(leading ? { leading } : {}),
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
    const leadingFiles = new Set(map.files.filter(item => item.episode?.season === 0).map(item => item.file))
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
      // The leading episodes are the first part's, the one whose anchor gives them.
      const takesLeading = Boolean(own.leading?.length)
      const taken = map.files.filter(
        item => map.taken.includes(item.file) && (onOwn(item) || (takesLeading && leadingFiles.has(item.file))),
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
      // A file of several episodes is the part's that holds its first, and fills each of them.
      const placedOn = new Set(files.flatMap(item => heldEpisodes(item).map(episodeKey))).size
      const held = new Set(
        map.files
          .filter(item => names.has(normalizeTorrentPath(item.file.name)))
          .flatMap(item => heldEpisodes(item).filter(episode => episode.season === own.season))
          .map(episode => episode.episode),
      )
      const missing = own.episodes.filter(episode => !held.has(episode))
      const scoped = namesEveryFile(
        candidate,
        files.map(item => item.file.name),
      )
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

/** One Sonarr season of a title as `mappedSeasonScopes` scoped it, the parts in order. */
export interface ScopedSeason {
  /**
   * Each part's anchor, whose leading episodes are no bundled specials, and the stretch of Sonarr's absolute
   * numbering it holds, when it is known.
   */
  parts: { anchor: EpisodeAnchor; absoluteStretch?: AbsoluteStretch }[]
  /** Each part's releases, as `mappedSeasonScopes` gives them. */
  scopes: (ScopedRelease | null)[][]
}

/** A part of a title's seasons that takes files of a release: the season and the part, by position. */
interface TakingPart {
  season: number
  part: number
  stretch?: AbsoluteStretch
}

/**
 * The season scopes of a title's Sonarr seasons, given in season order, with the bundled specials (see `GLOSSARY.md`)
 * each part takes beside its own episodes: a release's files labelled as specials Sonarr lists, other than the leading
 * episodes of a season taking the release. A special goes with one part of the title: of the parts whose season scope
 * takes the release and whose copy of it lists the special's file, in season and part order, the first whose stretch
 * of Sonarr's absolute numbering holds the special, else the last of them (`bundlingPart`). A part taking none of the
 * release's files, as one whose numbering does not fit the episode order, never takes one, so none is dropped. A part
 * taking the release whole takes its specials as well, which its download holds already.
 *
 * Bundled specials sit outside the size, files and episodes the pick and the per-episode size limit judge;
 * `withBundledSpecials` adds them to the listed release once the target is picked.
 */
export function withTitleBundledSpecials(
  episodes: SonarrEpisode[],
  seasons: ScopedSeason[],
): (ScopedRelease | null)[][][] {
  const scopes = seasons.map(season => season.scopes.map(part => [...part]))
  // Every copy of a release a part takes, in season and part order.
  const copies = seasons.flatMap((season, seasonIndex) =>
    season.scopes.flatMap((part, partIndex) =>
      part.flatMap((candidate, at) =>
        candidate && !candidate.episode_misfit
          ? [{ season: seasonIndex, part: partIndex, at, candidate, files: listedFiles(candidate) }]
          : [],
      ),
    ),
  )
  for (const members of bySource(copies)) {
    // A season's leading episodes are its first part's own episodes, never bundled specials.
    const leading = new Set(
      members.flatMap(({ season }) => seasons[season].parts.flatMap(part => part.anchor.leading || []).map(episodeKey)),
    )
    const specials = labelledSpecials(
      uniqueFiles(
        members.flatMap(({ files }) => files),
        file => file,
      ),
      episodes,
    ).filter(({ special }) => !leading.has(episodeKey(special)))
    for (const bundled of specials) {
      const path = normalizeTorrentPath(bundled.file.name)
      const holders = members.filter(({ files }) => files.some(file => normalizeTorrentPath(file.name) === path))
      const taker = bundlingPart(
        bundled.special,
        holders.map(({ season, part }) => ({ season, part, stretch: seasons[season].parts[part].absoluteStretch })),
      )
      for (const { season, part, at, candidate } of holders) {
        if (season !== taker.season || part !== taker.part) continue
        const { season_scope, ...listed } = scopes[season][part][at] || candidate
        scopes[season][part][at] = {
          ...listed,
          season_scope: { ...season_scope, bundled_specials: [...(season_scope.bundled_specials || []), bundled] },
        }
      }
    }
  }
  return scopes
}

/**
 * The files of a release labelled as one of Sonarr's specials (`S00E01`), each with the special: a file named only by
 * number (`17.5`) or by title is none, nor is a file in an extras folder or a creditless video. A special two files
 * are labelled as has neither.
 */
function labelledSpecials(files: ListedFile[], episodes: SonarrEpisode[]): BundledSpecialFile[] {
  const specials = new Map(
    episodes.flatMap(episode => (episode.season === 0 && episode.episode > 0 ? [[episode.episode, episode]] : [])),
  )
  const labelled = numberedEpisodes(files).flatMap(({ file, episode }) => {
    const special = episode.season === 0 && episode.explicit ? specials.get(episode.episode) : undefined
    return special ? [{ special, file }] : []
  })
  return labelled.filter(item => labelled.filter(other => other.special === item.special).length === 1)
}

/**
 * The part that takes a bundled special (see `GLOSSARY.md`), of the `parts` taking the release that list its file, in
 * season and part order: the first whose stretch of Sonarr's absolute numbering holds the special, else the last.
 */
function bundlingPart(special: SonarrEpisode, parts: TakingPart[]): TakingPart {
  const { absolute } = special
  const holding =
    absolute === undefined
      ? undefined
      : parts.find(({ stretch }) => stretch && stretch.first <= absolute && absolute <= stretch.last)
  return holding ?? parts[parts.length - 1]
}

/**
 * A listed release as its season or part downloads it: the files its season scope selects of its own episodes and
 * its bundled specials, whose sizes the release's size adds. A release whose selected files are then every file it
 * has is taken whole. A release taken whole already holds its bundled specials, in its files and its size.
 */
export function withBundledSpecials(release: ReleaseCandidate, bundled: BundledSpecialFile[] = []): ReleaseCandidate {
  if (!bundled.length) return release
  const listed = {
    bundled_specials: bundled.map(({ special, file }) => ({
      episode: special.episode,
      ...(special.title ? { title: special.title } : {}),
      file: file.name,
    })),
  }
  if (!release.selected_files) return { ...release, ...listed }
  const selected = [...release.selected_files, ...bundled.map(({ file }) => file.name)]
  const { selected_files: _selected, ...rest } = release
  return {
    ...rest,
    ...(namesEveryFile(release, selected) ? {} : { selected_files: selected }),
    size: release.size + bundled.reduce((sum, { file }) => sum + file.length, 0),
    ...listed,
  }
}

/** The torrents a release's season scope takes files of: all of them unless it selects files of only some. */
export function scopeHashes(release: Pick<ReleaseCandidate, 'info_hashes' | 'selected_files' | 'torrent_files'>) {
  return planTorrents([{ release, category: '' }]).map(torrent => torrent.hash)
}
