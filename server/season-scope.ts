import { normalizeTorrentPath, planTorrents, torrentHashes } from '../shared/download-plan.js'
import { PATH_SEPARATOR, VIDEO_FILE, episodeFromFilename, episodeTitle } from '../shared/releases.js'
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
  ROMAN_NUMERALS,
  episodeKey,
  episodeVideo,
  heldEpisodes,
  holdsOnlySpecials,
  holdsUnreadEpisodes,
  listedFiles,
  mapEpisodes,
  numberedEpisodes,
  seriesFiles,
  titleWords,
  type EpisodeAnchor,
  type EpisodeFile,
  type ListingSeason,
  type PartUpload,
  type PlacedFile,
} from './episode-map.js'
import type { ListedFile } from '../shared/file-summaries.js'

/**
 * Raise with every change to the rules that decide which AniList entry a title is matched to, which releases a season
 * lists, which files it takes or accepts as held, or which one is the target: results judged under an earlier version are
 * not comparable, so the next full scan is a baseline.
 */
export const SEASON_SCOPE_VERSION = 17

function seasonEpisodes(release: ReleaseCandidate, season: number, titles: string[]): EpisodeFile[] {
  const numbered = numberedEpisodes(listedFiles(release))
  const primary = readSeason(numbered, season)
  return seriesFiles(
    numbered.filter(({ episode }) => episode.season === primary),
    titles,
  )
}

function readSeason(numbered: EpisodeFile[], season: number): number | null {
  const frequency = new Map<number, number>()
  for (const { episode } of numbered)
    if (episode.season && episode.season > 0) frequency.set(episode.season, (frequency.get(episode.season) || 0) + 1)
  return frequency.has(season) ? season : ([...frequency].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null)
}

const distinctEpisodes = (files: EpisodeFile[]): number => new Set(files.map(item => item.episode.episode)).size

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

const uniqueFiles = <Item>(items: Item[], fileOf: (item: Item) => ListedFile): Item[] => [
  ...new Map(items.map(item => [normalizeTorrentPath(fileOf(item).name), item])).values(),
]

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

interface SpecialsPart {
  season: number
  titles: string[]
  episodes: number | null
  start: number
}

function specialsScope(release: ReleaseCandidate, { season, titles, episodes, start }: SpecialsPart): ReleaseCandidate {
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

const COMMON_WORDS = new Set(['the', 'and', 'movie', 'part', 'chapter'])
const COUNT = `(\\d{1,2}|${ROMAN_NUMERALS.join('|')})(?![\\p{L}\\p{N}])`
const NAMED_NUMBER = new RegExp(`(?:\\b(?:part|chapter|movie)\\s+|#)${COUNT}`, 'iu')
const BARE_NUMBER = new RegExp(`\\s${COUNT}(?=\\s*(?::|$|[-–]\\s)|\\.\\s)`, 'u')
const OTHER_NUMBER = new RegExp(`\\b(?:season|cour|volume|special|episode)\\s+${COUNT}`, 'iu')

function writtenNumber(title: string, ...patterns: RegExp[]): number[] {
  for (const pattern of patterns) {
    const written = title.match(pattern)?.[1]
    if (written) return [Number(written) || ROMAN_NUMERALS.indexOf(written.toUpperCase()) + 1]
  }
  return []
}

function movieNumber(titles: string[]): number | 'none' | 'doubtful' {
  const others = titles.flatMap(title => writtenNumber(title, OTHER_NUMBER))
  const written = titles.map(title => writtenNumber(title, NAMED_NUMBER, BARE_NUMBER))
  const numbers = new Set(written.flat().filter(number => !others.includes(number)))
  if (!numbers.size) return 'none'
  if (numbers.size > 1) return 'doubtful'
  const [number] = numbers
  const named = titles.some(title => writtenNumber(title, NAMED_NUMBER).length > 0)
  return number === 1 || named || written.every(found => found.length > 0) ? number : 'doubtful'
}

function bestNamed(videos: ListedFile[], titles: string[]): { files: ListedFile[]; fit: number } {
  const names = videos.map(file => titleWords(file.name.split(PATH_SEPARATOR).at(-1) || ''))
  const byTitle = titles.map(title => {
    const wanted = [...titleWords(title)].filter(word => word.length > 2 && !COMMON_WORDS.has(word))
    const fits = names.map(name => wanted.filter(word => name.has(word)).length / (wanted.length || 1))
    const fit = Math.max(0, ...fits)
    return { fit, files: videos.filter((_, index) => fits[index] === fit) }
  })
  const fit = Math.max(0, ...byTitle.map(title => title.fit))
  const fullest = byTitle.filter(title => title.fit === fit)
  const agreed = videos.filter(file => fullest.every(title => title.files.includes(file)))
  const best = new Set(agreed.length ? agreed : fullest.flatMap(title => title.files))
  const disputed = byTitle.filter(title => title.fit > 0 && !title.files.some(file => best.has(file)))
  for (const title of disputed) for (const file of title.files) best.add(file)
  return { files: [...best], fit }
}

function movieFile(videos: ListedFile[], titles: string[]): ListedFile | undefined {
  const { files, fit } = bestNamed(videos, titles)
  if (files.length === 1) return files[0]
  const number = movieNumber(titles)
  if (number === 'doubtful') return undefined
  const numbered = files.flatMap(file => {
    const episode = episodeFromFilename(file.name)
    return episode ? [{ file, episode }] : []
  })
  const unnumbered = files.filter(file => !numbered.some(item => item.file === file))
  const besideEpisodes = fit > 0 && numbered.length > 1
  const fitting =
    number !== 'none' && !countsSeries(numbered, number)
      ? numbered.filter(({ episode }) => episode.season !== 0 && episode.episode === number).map(({ file }) => file)
      : besideEpisodes
        ? unnumbered
        : []
  return fitting.length === 1 ? fitting[0] : undefined
}

const spacedTitle = (title: string): string => (/\s/.test(title) ? title : title.replace(/[._]+/g, ' '))

const countsSeries = (files: EpisodeFile[], number: number): boolean =>
  files.some(
    ({ file, episode }) =>
      (number > 1 && episode.season === number) ||
      writtenNumber(spacedTitle(episodeTitle(file.name) ?? ''), NAMED_NUMBER, BARE_NUMBER).includes(number),
  )

const BONUS_NAME =
  /(?<![A-Za-z])(?:(?:BD|DVD)?Menus?|PV|CM|Previews?|Trailers?|Teasers?|Promos?|Omake|Interviews?|Credits)(?![A-Za-z])/i

const namesBonus = (file: ListedFile, titles: string[]): boolean =>
  BONUS_NAME.test(file.name.split(PATH_SEPARATOR).at(-1) || '') && !titles.some(title => BONUS_NAME.test(title))

function movieCandidate(release: ReleaseCandidate, titles: string[]): ScopedCandidate {
  const videos = uniqueFiles(
    listedFiles(release).filter(file => VIDEO_FILE.test(file.name)),
    file => file,
  )
  const found =
    videos.length > 1
      ? movieFile(
          videos.filter(video => episodeVideo(video.name)),
          titles,
        )
      : undefined
  const file = found && !namesBonus(found, titles) ? found : undefined
  const size = file ? file.length : release.size
  return {
    release,
    facts: { size, file_count: 1, complete: true, episode_bytes: size },
    ...(file ? { scope: { size, file_count: 1, selected_files: [file.name], movie_file: file } } : {}),
  }
}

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

const releaseSources = (release: ReleaseCandidate): string[] => [
  ...torrentHashes(release),
  ...(release.private_sources || []).map(source => source.id),
]

interface MappedPart {
  anchor: EpisodeAnchor
  titles: string[]
  anilistEpisodes: number
  candidates: ReleaseCandidate[]
}

interface MappedSeason {
  episodes: SonarrEpisode[]
  parts: MappedPart[]
  alsoListedFor: (release: ReleaseCandidate) => ListingSeason[]
  episodeOrder?: string
}

type ScopedRelease = ReleaseCandidate & { season_scope: SeasonScope }

function bySource<Item extends { candidate: ReleaseCandidate }>(items: Item[]): Item[][] {
  const groups: Item[][] = []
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

function namesEveryFile(release: ReleaseCandidate, names: string[]): boolean {
  const paths = new Set(names.map(normalizeTorrentPath))
  return listedFiles(release).every(file => paths.has(normalizeTorrentPath(file.name)))
}

const holdsLeadingPart = (release: ReleaseCandidate, { episodes, leading = [] }: EpisodeAnchor): boolean => {
  const specials = new Set(leading.map(episodeKey))
  return (
    !episodes.length && numberedEpisodes(listedFiles(release)).some(({ episode }) => specials.has(episodeKey(episode)))
  )
}

function partUploads(files: ListedFile[], { anchor, candidates }: MappedPart): PartUpload[] {
  const videos = files.filter(file => episodeVideo(file.name) && file.length > 0)
  const { episodes } = anchor
  if (videos.length <= episodes.length) return []
  const nameOf = new Map(videos.map(file => [file.length, file.name]))
  return candidates.flatMap(candidate => {
    const held = listedFiles(candidate).filter(file => episodeVideo(file.name))
    const names = new Set(held.flatMap(file => nameOf.get(file.length) ?? []))
    return held.length === episodes.length && names.size === held.length ? [{ files: names, episodes }] : []
  })
}

/**
 * Null where the part does not list the release. A release that does not fit the series' episode order selects no files
 * and carries the misfit. One none of whose files can be placed is taken whole.
 */
function mappedSeasonScopes({
  episodes,
  parts,
  alsoListedFor,
  episodeOrder,
}: MappedSeason): (ScopedRelease | null)[][] {
  const listings = parts.flatMap((part, index) =>
    part.candidates.flatMap((candidate, at) =>
      holdsOnlySpecials(listedFiles(candidate)) && !holdsLeadingPart(candidate, part.anchor)
        ? []
        : [{ index, at, candidate }],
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
    const allFiles = uniqueFiles(
      members.flatMap(({ candidate }) => listedFiles(candidate)),
      file => file,
    )
    const map = mapEpisodes({
      files: allFiles,
      episodes,
      anchor,
      titles: [...new Set(listing.flatMap(part => part.titles))],
      uploads: listing.flatMap(part => partUploads(allFiles, part)),
      partSeries: listing.map(part => ({ titles: part.titles, episodes: part.anchor.episodes })),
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
      if (own.entryStart !== undefined && own.episodes.every(episode => unplaced.has(episode))) continue
      if (map.misfit) {
        const listed = unscoped(candidate)
        scopes[index][at] = {
          ...listed,
          episode_misfit: map.misfit,
          season_scope: { file_count: listed.file_count, size: listed.size },
        }
        continue
      }
      const takesLeading = Boolean(own.leading?.length)
      const taken = map.files.filter(
        item => takenFiles.has(item.file) && (onOwn(item) || (takesLeading && leadingFiles.has(item.file))),
      )
      const names = new Set(listedFiles(candidate).map(file => normalizeTorrentPath(file.name)))
      const files = uniqueFiles(
        taken.filter(item => names.has(normalizeTorrentPath(item.file.name))),
        item => item.file,
      )
      if (!map.whole && !files.length && placesAny) continue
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
      const placedOn = new Set(files.flatMap(item => heldEpisodes(item).map(episodeKey))).size
      const held = new Set(
        map.files
          .filter(item => names.has(normalizeTorrentPath(item.file.name)))
          .flatMap(item => heldEpisodes(item).filter(episode => episode.season === own.season))
          .map(episode => episode.episode),
      )
      const missing = own.episodes.filter(episode => !held.has(episode))
      const placements = (items: PlacedFile[]) =>
        items.map(item => ({
          file: item.file,
          episodes: heldEpisodes(item)
            .filter(episode => episode.season === own.season)
            .map(episode => episode.episode),
          ...(item.piece ? { piece: item.piece } : {}),
        }))
      const cuts = map.alternateCuts.filter(item => onOwn(item) && names.has(normalizeTorrentPath(item.file.name)))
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
          episode_files: placements(files),
          ...(cuts.length ? { alternate_cuts: placements(cuts) } : {}),
        },
      }
    }
  }
  return scopes
}

interface ScopedSeason {
  parts: { anchor: EpisodeAnchor; absoluteStretch?: AbsoluteStretch }[]
  scopes: (ScopedRelease | null)[][]
}

interface TakingPart {
  season: number
  part: number
  stretch?: AbsoluteStretch
}

/**
 * Each bundled special goes with one part of the title. They sit outside the size, files and episodes the pick judges;
 * `withBundledSpecials` adds them once the target is picked.
 */
function withTitleBundledSpecials(episodes: SonarrEpisode[], seasons: ScopedSeason[]): (ScopedRelease | null)[][][] {
  const scopes = seasons.map(season => season.scopes.map(part => [...part]))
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

function bundlingPart(special: SonarrEpisode, parts: TakingPart[]): TakingPart {
  const { absolute } = special
  const holding =
    absolute === undefined
      ? undefined
      : parts.find(({ stretch }) => stretch && stretch.first <= absolute && absolute <= stretch.last)
  return holding ?? parts[parts.length - 1]
}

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

function seasonsAlsoListing(
  laid: SeasonLayout,
  catalog: Map<number, SeaDexEntry>,
): (release: ReleaseCandidate) => ListingSeason[] {
  const split = (laid.split?.seasons || []).flatMap(season => (season === laid.season ? [] : [{ season }]))
  let listedSources: (ListingSeason & { sources: Set<string> })[] | undefined
  return release => {
    listedSources ??= laid.otherSeasons.map(other => ({
      season: other.season,
      titles: other.titles,
      sources: new Set(other.ids.flatMap(id => (catalog.get(id)?.releases || []).flatMap(releaseSources))),
    }))
    const own = releaseSources(release)
    return [...split, ...listedSources.flatMap(other => (own.some(source => other.sources.has(source)) ? [other] : []))]
  }
}

export interface TitleScopeInput {
  item: Pick<LocalItem, 'arr' | 'episode_order'>
  catalog: Map<number, SeaDexEntry>
  episodes: SonarrEpisode[]
  seasons: SeasonLayout[]
}

export type TitleScope = Map<SeasonLayout, (ScopedCandidate | null)[][]>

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
    seasons.flatMap(laid => {
      if (!laid.entry) return []
      return [
        [
          laid,
          item.arr === 'Radarr'
            ? laid.parts.map(part => releasesOf(part).map(release => movieCandidate(release, part.titles)))
            : seasonCandidates(laid, releasesOf, mappedOf.get(laid)),
        ],
      ]
    }),
  )
}

function seasonCandidates(
  { season, split, parts }: SeasonLayout,
  releasesOf: (part: LayoutPart) => ReleaseCandidate[],
  mapped?: (ScopedRelease | null)[][],
): (ScopedCandidate | null)[][] {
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
        const taken = specialsScope(release, { season, titles: part.titles, episodes: part.episodeCount, start })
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
          ? { ...listed, listed_size: releases[index].size }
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

export function listedRelease({ release, scope }: Pick<ScopedCandidate, 'release' | 'scope'>): ReleaseCandidate {
  if (!scope) return release
  const {
    missing_episodes: _missing,
    episode_files: _placed,
    alternate_cuts: _cuts,
    movie_file: _movie,
    bundled_specials: bundled,
    ...files
  } = scope
  const listed_size = release.listed_size ?? release.size
  return withBundledSpecials({ ...unscoped(release), ...files, listed_size }, bundled)
}

export function scopeHashes(release: Pick<ReleaseCandidate, 'info_hashes' | 'selected_files' | 'torrent_files'>) {
  if (!release.selected_files?.length) return torrentHashes(release)
  return planTorrents([{ release, category: '' }]).map(torrent => torrent.hash)
}
