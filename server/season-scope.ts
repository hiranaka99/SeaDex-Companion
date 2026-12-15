// The season scope: which files of a listed release one season, part or split season takes, read under one set of
// rules for the catalog, the assessment and saved results alike. See the glossary's "Season scope".

import { normalizeTorrentPath, planTorrents, torrentHashes } from '../shared/download-plan.js'
import { VIDEO_FILE } from '../shared/releases.js'
import type {
  BundledSpecialFile,
  LocalItem,
  ReleaseCandidate,
  ScopedCandidate,
  SeaDexEntry,
  SeasonScope,
  SonarrEpisode,
} from './types.js'
import type { AbsoluteStretch, LayoutPart, SeasonLayout } from './season-layout.js'
import {
  episodeKey,
  heldEpisodes,
  holdsOnlySpecials,
  holdsUnreadEpisodes,
  listedFiles,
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
 * - Version 9 targets an accepted alternative smaller than the best release when the smallest release is preferred, a
 *   dual-audio alternative when dual audio is preferred and no best release has it, and an alternative in place of an
 *   unreachable target when the preferences rule out every best release that can be fetched; version 8 kept the best.
 * - Version 8 judges a release's ownership on its covered episodes and settles a part episode by episode, so several
 *   releases can settle it between them, and a part whose releases cover only some of its episodes is partly listed;
 *   version 7 judged every release on all of the part's episodes.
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
export const SEASON_SCOPE_VERSION = 9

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
function episodeBytes(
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
function unscoped(release: ReleaseCandidate): ReleaseCandidate {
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
interface MovieOrSpecialsPart {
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
function movieOrSpecialsScope(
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
function labelledSeason(release: ReleaseCandidate, season: number): Pick<ReleaseCandidate, 'size' | 'file_count'> {
  const numbered = numberedEpisodes(listedFiles(release))
  const primary = readSeason(numbered, season)
  if (primary === null) return { size: release.size, file_count: release.file_count }
  const files = uniqueFiles(
    numbered.filter(({ episode }) => episode.season === primary),
    item => item.file,
  ).map(item => item.file)
  return { size: files.reduce((sum, file) => sum + (file.length || 0), 0), file_count: files.length }
}

/** What a listing's source is known by: its torrents, and its private-tracker torrents' file lists. */
const releaseSources = (release: ReleaseCandidate): string[] => [
  ...torrentHashes(release),
  ...(release.private_sources || []).map(source => source.id),
]

/** One season, part or split season, as the episode map reads the releases of its SeaDex entry. */
interface MappedPart {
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
interface MappedSeason {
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
type ScopedRelease = ReleaseCandidate & { season_scope: SeasonScope }

/**
 * Items grouped by the source of their release: those sharing a torrent, or a private tracker's file list, are one.
 * An item joins the first group, in the order they were begun, any member of which shares a source with it.
 */
function bySource<Item extends { candidate: ReleaseCandidate }>(items: Item[]): Item[][] {
  const groups: Item[][] = []
  // The first group a member of which has each source.
  const groupOf = new Map<string, number>()
  for (const item of items) {
    const sources = releaseSources(item.candidate)
    const joined = Math.min(...sources.map(source => groupOf.get(source) ?? Infinity))
    const group = Number.isFinite(joined) ? joined : groups.push([]) - 1
    groups[group].push(item)
    for (const source of sources) groupOf.set(source, group)
  }
  return groups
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
function mappedSeasonScopes({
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
    const takenFiles = new Set(map.taken)
    const unplaced = new Set(map.missing)
    const placesAny = map.files.some(item => item.episode)
    for (const { index, at, candidate } of members) {
      const own = parts[index].anchor
      const ownEpisodes = new Set(own.episodes)
      const onOwn = (item: PlacedFile) => item.episode?.season === own.season && ownEpisodes.has(item.episode.episode)
      // A split season lists only the releases holding every one of its episodes.
      if (own.entryStart !== undefined && own.episodes.some(episode => unplaced.has(episode))) continue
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
        item => takenFiles.has(item.file) && (onOwn(item) || (takesLeading && leadingFiles.has(item.file))),
      )
      const names = new Set(listedFiles(candidate).map(file => normalizeTorrentPath(file.name)))
      const files = uniqueFiles(
        taken.filter(item => names.has(normalizeTorrentPath(item.file.name))),
        item => item.file,
      )
      // A release the map places files of, none on this part's own episodes, is another part's.
      if (!map.whole && !files.length && placesAny) continue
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
          episode_files: files.map(item => ({
            file: item.file,
            episodes: heldEpisodes(item)
              .filter(episode => episode.season === own.season)
              .map(episode => episode.episode),
          })),
        },
      }
    }
  }
  return scopes
}

/** One Sonarr season of a title as `mappedSeasonScopes` scoped it, the parts in order. */
interface ScopedSeason {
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
function withTitleBundledSpecials(episodes: SonarrEpisode[], seasons: ScopedSeason[]): (ScopedRelease | null)[][][] {
  const scopes = seasons.map(season => season.scopes.map(part => [...part]))
  // Every copy of a release a part takes, in season and part order.
  const copies = seasons.flatMap((season, seasonIndex) =>
    season.scopes.flatMap((part, partIndex) =>
      part.flatMap((candidate, at) => {
        if (!candidate || candidate.episode_misfit) return []
        const files = listedFiles(candidate)
        const paths = new Set(files.map(file => normalizeTorrentPath(file.name)))
        return [{ season: seasonIndex, part: partIndex, at, candidate, files, paths }]
      }),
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
      const holders = members.filter(({ paths }) => paths.has(path))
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
  const labels = new Map<SonarrEpisode, number>()
  for (const { special } of labelled) labels.set(special, (labels.get(special) || 0) + 1)
  return labelled.filter(item => labels.get(item.special) === 1)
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
function withBundledSpecials(release: ReleaseCandidate, bundled: BundledSpecialFile[] = []): ReleaseCandidate {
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

/**
 * The title's other Sonarr seasons whose SeaDex entries list the same source as a release of the season laid out, the
 * evidence that it is a multi-season batch: a split season's other split seasons, as a split season's releases are
 * its entry's, and the other seasons with a part whose SeaDex entry lists it.
 */
function seasonsAlsoListing(
  laid: SeasonLayout,
  catalog: Map<number, SeaDexEntry>,
): (release: ReleaseCandidate) => number[] {
  const split = (laid.split?.seasons || []).filter(other => other !== laid.season)
  // Every source each other season's SeaDex entries list, gathered when a release is first looked up.
  let listedSources: { season: number; sources: Set<string> }[] | undefined
  return release => {
    listedSources ??= laid.otherSeasons.map(other => ({
      season: other.season,
      sources: new Set(other.ids.flatMap(id => (catalog.get(id)?.releases || []).flatMap(releaseSources))),
    }))
    const own = releaseSources(release)
    return [
      ...split,
      ...listedSources.flatMap(other => (own.some(source => other.sources.has(source)) ? [other.season] : [])),
    ]
  }
}

/** A title as its season scope is worked out: its library item, the SeaDex entries of its parts and its layout. */
export interface TitleScopeInput {
  item: Pick<LocalItem, 'arr' | 'episode_order'>
  /** The SeaDex entries by AniList ID. */
  catalog: Map<number, SeaDexEntry>
  /** Every episode Sonarr lists for the series, as the season layout reads them. */
  episodes: SonarrEpisode[]
  /** Every season the library shows, as the season layout lays them out. */
  seasons: SeasonLayout[]
}

/**
 * Each matched season's parts in order, each part's releases in the order its SeaDex entry lists them: the release
 * as the part lists it, what the pick compares it on and what the part takes of it, or null where the part does not
 * list it.
 */
export type TitleScope = Map<SeasonLayout, (ScopedCandidate | null)[][]>

/**
 * The season scope of every release each part of a title's matched seasons lists of its SeaDex entry (see
 * `GLOSSARY.md`), before its target is picked.
 *
 * A Sonarr season's files are looked up among Sonarr's episodes through the episode map, every season's before the
 * bundled specials are given out across the title's seasons and parts, so each special goes with one part. Such a
 * part lists only the releases of its entry the map places on its own episodes, or that it takes whole, and a split
 * season only those holding all its own episodes; a split season's release is listed as its own episodes, any other
 * as the whole release. The pick compares it on the part's files: their size and episodes, whether it holds every
 * episode of the part, and the size of one episode over the episodes they are placed on. A release the part takes
 * whole or that does not fit the episode order is measured per episode by count (`episodeBytes`).
 *
 * A Radarr movie or Sonarr's season 0 has no regular episodes to look its files up in: it lists every release of its
 * entry whole, the pick compares it on its files labelled with the season it is read in, and it takes its files by
 * count (`movieOrSpecialsScope`).
 */
export function scopeTitle({ item, catalog, episodes, seasons }: TitleScopeInput): TitleScope {
  const releasesOf = (part: LayoutPart) => catalog.get(part.id)?.releases || []
  const lookedUp = seasons.flatMap(laid =>
    laid.entry && item.arr === 'Sonarr' && laid.season > 0
      ? [
          {
            laid,
            parts: laid.parts,
            scopes: mappedSeasonScopes({
              episodes,
              parts: laid.parts.map(part => ({
                anchor: part.anchor,
                titles: part.titles,
                anilistEpisodes: part.anilistEpisodes,
                candidates: releasesOf(part),
              })),
              alsoListedFor: seasonsAlsoListing(laid, catalog),
              ...(item.episode_order ? { episodeOrder: item.episode_order } : {}),
            }),
          },
        ]
      : [],
  )
  const bundled = withTitleBundledSpecials(episodes, lookedUp)
  const mappedOf = new Map(lookedUp.map(({ laid }, index) => [laid, bundled[index]]))
  return new Map(
    seasons.flatMap(laid => (laid.entry ? [[laid, seasonCandidates(laid, releasesOf, mappedOf.get(laid))]] : [])),
  )
}

/** One matched season's parts as `scopeTitle` gives them; `mapped` are a Sonarr season's, as the episode map read them. */
function seasonCandidates(
  { season, split, parts }: SeasonLayout,
  releasesOf: (part: LayoutPart) => ReleaseCandidate[],
  mapped?: (ScopedRelease | null)[][],
): (ScopedCandidate | null)[][] {
  // The episodes the parts before each part take, where a movie or a specials season takes its share of a release.
  let partStart = 0
  return parts.map((part, partIndex) => {
    const start = partStart
    partStart += part.episodeCount
    const releases = releasesOf(part)
    const countedBytes = (release: ReleaseCandidate) =>
      episodeBytes(
        release,
        split ? part.episodeNumbers?.length || part.episodeCount : part.episodeCount,
        season,
        part.titles,
      )
    const holdsEvery = (fileCount: number) => part.episodeCount > 0 && fileCount === part.episodeCount
    if (!mapped)
      return releases.map((release): ScopedCandidate => {
        const labelled = labelledSeason(release, season)
        const taken = movieOrSpecialsScope(release, { season, titles: part.titles, episodes: part.episodeCount, start })
        return {
          release,
          facts: {
            size: labelled.size,
            file_count: labelled.file_count,
            complete: holdsEvery(labelled.file_count),
            episode_bytes: countedBytes(release),
          },
          ...(taken === release
            ? {}
            : { scope: { size: taken.size, file_count: taken.file_count, selected_files: taken.selected_files } }),
        }
      })
    return mapped[partIndex].map((scoped, index): ScopedCandidate | null => {
      if (!scoped) return null
      const { season_scope: scope, ...listed } = scoped
      const missing = scope.missing_episodes
      return {
        release: split
          ? listed
          : {
              ...unscoped(releases[index]),
              ...(listed.episode_misfit ? { episode_misfit: listed.episode_misfit } : {}),
            },
        facts: {
          size: scope.size,
          file_count: scope.file_count,
          complete: missing ? !missing.length : holdsEvery(scope.file_count),
          episode_bytes: missing ? scope.size / Math.max(1, scope.file_count) : countedBytes(releases[index]),
        },
        scope,
      }
    })
  })
}

/**
 * A listed release as its season or part downloads it, once its target is picked: the files its season scope selects
 * of its own episodes, with their size and count, and its bundled specials, whose sizes the release's size adds. The
 * release keeps what the assessment added to it, such as its exclusion. A release whose numbering does not fit the
 * episode order selects none.
 */
export function listedRelease({ release, scope }: ScopedCandidate): ReleaseCandidate {
  if (!scope) return release
  const { missing_episodes: _missing, episode_files: _placed, bundled_specials: bundled, ...files } = scope
  return withBundledSpecials({ ...unscoped(release), ...files }, bundled)
}

/** The torrents a release's season scope takes files of: all of them unless it selects files of only some. */
export function scopeHashes(release: Pick<ReleaseCandidate, 'info_hashes' | 'selected_files' | 'torrent_files'>) {
  return planTorrents([{ release, category: '' }]).map(torrent => torrent.hash)
}
