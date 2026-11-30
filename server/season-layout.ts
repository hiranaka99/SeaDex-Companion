// The season layout (see the glossary's "Season layout"): how each Sonarr season of a title divides into parts, laid
// out for every season at once from the library item, its AniList chain, the user's season matches and Sonarr's
// episodes. It reads no SeaDex data; the assessment lists and scopes releases against it.

import type { ChainEntry, ChainPart, LocalItem, LocalSeason, SonarrEpisode } from './types.js'
import { regularEpisodes, type EpisodeAnchor, type EpisodeRef } from './episode-map.js'
import { seriesEpisodes } from './library.js'

/** The user's manual match of one Sonarr season: the AniList IDs chosen, and their entry once AniList has it. */
export interface SeasonMatch {
  /** Null when AniList gave no entry for the IDs, which leaves the season unmatched. */
  entry: ChainEntry | null
  ids: number[]
}

/** What the library holds of one part. */
export interface PartOwnership {
  /** Release groups holding some of the part's episodes. */
  have: string[]
  /** Release groups holding every one of them. */
  owned: string[]
  /** The size of the part's files, or a share of the season's size when the library gives none per episode. */
  size: number
}

/** A stretch of Sonarr's absolute numbering, from its first number to its last. */
export interface AbsoluteStretch {
  first: number
  last: number
}

/** One part of a Sonarr season: its SeaDex entry and the Sonarr episodes it holds. */
export interface LayoutPart {
  /** "Cour n" when the season has several parts, none otherwise. */
  label: string | null
  /** The part's AniList ID, which keys its SeaDex entry. */
  id: number
  /** AniList's episode count of the part's entry; of a split season, that of the whole entry. */
  anilistEpisodes: number
  /** The Sonarr episodes the part holds, or AniList's count for it when Sonarr's episodes of the season are unknown. */
  episodeCount: number
  /** The part's Sonarr episode numbers in the season, when Sonarr's episodes of the season are known. */
  episodeNumbers?: number[]
  /**
   * The stretch of Sonarr's absolute numbering the part holds, its leading episodes included, when it is known: the
   * bundled specials it takes are those inside it.
   */
  absoluteStretch?: AbsoluteStretch
  /**
   * Where the part stands in Sonarr, the episode map's anchor. The first part's carries the season's leading episodes,
   * as the specials Sonarr files them as.
   */
  anchor: EpisodeAnchor
  /**
   * The titles the part's files of a multi-series release are matched by: the part's AniList title and Sonarr's
   * titles for this season alone, as a title for every season names the whole series.
   */
  titles: string[]
  ownership: PartOwnership
}

/**
 * How a split season shares its entry: the title's split seasons, and the Sonarr episodes of all of them,
 * the entry's span.
 */
export interface SeasonSplit {
  seasons: number[]
  spanEpisodes: number
}

/** One Sonarr season of a title, laid out. */
export interface SeasonLayout {
  season: number
  /** The user's manual match of the season, when there is one. */
  match?: SeasonMatch
  /** The season's AniList entry; null when the season has no match, which is assessed as unmatched. */
  entry: ChainEntry | null
  /** The season's parts in order; none without an entry. */
  parts: LayoutPart[]
  /** Whether the library's ownership of the parts is known per episode. */
  preciseOwnership: boolean
  /** Set on a split season. */
  split?: SeasonSplit
  /**
   * The title's other Sonarr seasons with an entry, each with the AniList IDs of its parts, leaving out this season's
   * own: the SeaDex entries a multi-season batch's other seasons list it in. Each also gives every one of its parts
   * with the stretch of Sonarr's absolute numbering it holds, which says whether it takes a bundled special.
   */
  otherSeasons: OtherSeason[]
}

/** Another Sonarr season of the title, as a season's layout knows it. */
export interface OtherSeason {
  season: number
  ids: number[]
  parts: { id: number; absoluteStretch?: AbsoluteStretch }[]
}

/** Every season of a title laid out, and the Sonarr episodes they were laid out against. */
export interface TitleLayout {
  /** Every episode Sonarr lists for the series, specials included. */
  episodes: SonarrEpisode[]
  /** Each season the library shows, in season order. */
  seasons: SeasonLayout[]
}

export interface TitleLayoutInput {
  item: LocalItem
  /** The title's AniList entries in season order; empty when every season is matched manually. */
  chain: ChainEntry[]
  /** The user's manual season matches, by Sonarr season. */
  matches?: ReadonlyMap<number, SeasonMatch>
}

/** How the automatic chain resolves one Sonarr season. */
interface ResolvedSeason {
  entry: ChainEntry | undefined
  split?: SeasonSplit
}

export function entryParts(entry: ChainEntry): ChainPart[] {
  return entry.parts || [{ id: entry.id, episodeCount: entry.episodeCount ?? null }]
}

const episodeCountOf = (local: LocalSeason): number => {
  const count = local.episode_count
  if (Number.isSafeInteger(count) && Number(count) > 0) return Number(count)
  return new Set((local.episode_numbers || []).filter(number => Number.isSafeInteger(number) && number > 0)).size
}

/**
 * Every episode Sonarr lists for the series. An item read without its episode list has those of the regular seasons
 * it shows, read as Sonarr's episodes without absolute numbers are, so numbered absolutely in order.
 */
function sonarrEpisodes(item: LocalItem): SonarrEpisode[] {
  if (item.episodes) return item.episodes
  return seriesEpisodes(
    Object.entries(item.seasons || {}).flatMap(([season, local]) => {
      if (!(Number(season) > 0)) return []
      const numbers = local.episode_numbers?.length
        ? new Set(local.episode_numbers)
        : Array.from({ length: episodeCountOf(local) }, (_, index) => index + 1)
      return [...numbers].map(episodeNumber => ({ seasonNumber: Number(season), episodeNumber }))
    }),
  )
}

/**
 * Which entry of the automatic chain a Sonarr season is, aligning the seasons the library shows with the chain by
 * episode count: one entry split across several seasons whose episodes add up exactly to its count (a split season),
 * several entries in one season whose counts add up exactly to its episodes, and otherwise one entry per season.
 * A title that does not show season 1 is matched season by season. `count` gives a shown season's Sonarr episodes.
 */
function resolveSeason(
  shown: number[],
  count: (season: number) => number,
  season: number,
  chain: ChainEntry[],
): ResolvedSeason {
  if (season === 0) return { entry: chain[0] }
  if (shown[0] !== 1 || !shown.includes(season)) return { entry: chain.find(entry => entry.season === season) }
  let chainIndex = 0
  let seasonIndex = 0
  let aligned = false
  const unresolved = { entry: undefined }
  while (seasonIndex < shown.length && chainIndex < chain.length) {
    const currentSeason = shown[seasonIndex]
    const localCount = count(currentSeason)
    const currentChain = chain[chainIndex]
    const chainCount = Number(currentChain?.episodeCount || 0)
    const nextSeason = shown[seasonIndex + 1]
    const nextLocalCount = nextSeason !== undefined ? count(nextSeason) : 0
    if (currentSeason !== seasonIndex + 1 || (aligned && (!localCount || !chainCount))) return unresolved

    // One continuous AniList entry split across several TVDB seasons (Bleach S01–S16 → 269).
    if (
      currentChain.parts.length === 1 &&
      chainCount > 0 &&
      localCount > 0 &&
      nextLocalCount > 0 &&
      localCount + nextLocalCount <= chainCount
    ) {
      let offset = 0
      let splitIndex = seasonIndex
      const splits: { season: number; count: number }[] = []
      while (splitIndex < shown.length) {
        const splitSeason = shown[splitIndex]
        const splitCount = count(splitSeason)
        if (splitSeason !== splitIndex + 1 || splitCount <= 0 || offset + splitCount > chainCount) break
        splits.push({ season: splitSeason, count: splitCount })
        offset += splitCount
        splitIndex += 1
        if (offset === chainCount) break
      }
      // A partial sum cannot establish that TVDB split a continuous entry.
      // The first season retains its title anchor; later seasons need review.
      if (offset !== chainCount) return currentSeason === season ? { entry: currentChain } : unresolved
      const split = splits.find(part => part.season === season)
      if (split)
        return {
          entry: {
            ...currentChain,
            season,
            episodeCount: split.count,
            parts: [{ ...currentChain.parts[0], episodeCount: split.count }],
          },
          split: { seasons: splits.map(part => part.season), spanEpisodes: chainCount },
        }
      seasonIndex = splitIndex
      aligned = true
      chainIndex += 1
      continue
    }

    // Several AniList sequel entries grouped into one TVDB season (Bleach S17 → Thousand-Year Blood War cours 1–4).
    const nextChainCount = Number(chain[chainIndex + 1]?.episodeCount || 0)
    if (localCount > 0 && chainCount > 0 && nextChainCount > 0 && chainCount + nextChainCount <= localCount) {
      const mergedEntries: ChainEntry[] = []
      let mergedEpisodes = 0
      let mergeIndex = chainIndex
      while (mergeIndex < chain.length) {
        const candidate = chain[mergeIndex]
        const candidateCount = Number(candidate?.episodeCount || 0)
        if (candidateCount <= 0 || mergedEpisodes + candidateCount > localCount) break
        mergedEntries.push(candidate)
        mergedEpisodes += candidateCount
        mergeIndex += 1
      }
      if (mergedEpisodes === localCount && currentSeason === season) {
        const first = mergedEntries[0]
        return {
          entry: {
            season,
            id: first.id,
            ids: mergedEntries.flatMap(merged => merged.ids),
            parts: mergedEntries.flatMap(merged => entryParts(merged)),
            cover: first.cover,
            banner: first.banner,
            episodeCount: mergedEpisodes,
          },
        }
      }
      if (mergedEpisodes === localCount) {
        chainIndex = mergeIndex
        seasonIndex += 1
        aligned = true
        continue
      }
    }

    if (currentSeason === season) return { entry: currentChain }
    if (nextSeason !== undefined && !nextLocalCount && chainCount > localCount) return unresolved
    seasonIndex += 1
    chainIndex += 1
  }
  return unresolved
}

/**
 * The chain a title whose every season the user matched is laid out by: the matched entries in season order, when
 * resolving each season against them gives back its own match, so continuous entries keep their split seasons'
 * episode offsets. Unrelated manual entries never form a split, and give no chain.
 */
function matchedChain(
  seasons: number[],
  resolve: (season: number, chain: ChainEntry[]) => ResolvedSeason,
  matches: ReadonlyMap<number, SeasonMatch>,
): ChainEntry[] {
  const entries = seasons.map(season => matches.get(season)?.entry)
  if (!entries.every(entry => entry)) return []
  const selected: ChainEntry[] = []
  for (const entry of entries as ChainEntry[]) {
    if (entry.ids.join(',') !== selected.at(-1)?.ids.join(',')) selected.push({ ...entry, season: selected.length + 1 })
  }
  const agrees = seasons.every(
    season => resolve(season, selected).entry?.ids.join(',') === matches.get(season)?.entry?.ids.join(','),
  )
  return agrees ? selected : []
}

/**
 * The leading episodes (see `GLOSSARY.md`) of a Sonarr season, as the specials Sonarr files them as, in Sonarr's
 * absolute order: AniList counts `anilistEpisodes` for the season, k more than the season's regular episodes `own`,
 * and Sonarr's absolute numbering puts k specials directly before the season's first episode. None when either does
 * not hold. A special without an absolute number is never a leading episode, and the library reader gives a special
 * none when the series' regular episodes do not carry Sonarr's own absolute numbers (`seriesEpisodes`).
 */
function leadingSpecials(episodes: SonarrEpisode[], own: SonarrEpisode[], anilistEpisodes: number): EpisodeRef[] {
  const leading = anilistEpisodes - own.length
  const start = own[0]?.absolute
  if (!own.length || leading <= 0 || !start) return []
  const byAbsolute = new Map(
    episodes.flatMap(episode => (episode.season === 0 && episode.absolute ? [[episode.absolute, episode]] : [])),
  )
  const before = Array.from({ length: leading }, (_, index) => byAbsolute.get(start - leading + index))
  return before.every(special => special !== undefined)
    ? before.map(special => ({ season: special.season, episode: special.episode }))
    : []
}

/**
 * The Sonarr episode numbers each part holds: each part takes its AniList count of the season's episodes, the first
 * without its `leading` episodes, which Sonarr files as specials, and the last part takes what is left, correcting
 * stale AniList totals. Without leading episodes, the episodes the Sonarr season is short of fall on the last part.
 * Unknown when Sonarr lists no episode of the season.
 */
function partEpisodes(own: number[], parts: ChainPart[], leading: number): (number[] | undefined)[] {
  if (!own.length) return parts.map(() => undefined)
  if (parts.length === 1) return [own]
  let offset = 0
  return parts.map((part, index) => {
    const count = Math.max(0, Number(part.episodeCount || 0) - (index === 0 ? leading : 0))
    const numbers = index === parts.length - 1 ? own.slice(offset) : own.slice(offset, offset + count)
    offset += numbers.length
    return numbers
  })
}

/**
 * What the library holds of each part: by the release groups Sonarr names per episode when it does (`precise`), else
 * the season's groups for every part. A part's size is the size of its episodes' files; without per-episode sizes,
 * a part of several is given its share of the season's size by episode count.
 */
function partOwnership(
  local: LocalSeason,
  parts: { episodeCount: number; episodeNumbers?: number[] }[],
): { ownership: PartOwnership[]; precise: boolean } {
  const groups: string[] = [...(local.groups || [])]
  const episodeEntries = Object.entries(local.groups_by_episode || {})
    .map(
      ([group, episodes]) =>
        [group, new Set((episodes as unknown[]).map(Number).filter(episode => episode > 0))] as const,
    )
    .filter(([, episodes]) => episodes.size > 0)
  const precise = episodeEntries.length > 0
  const episodeSizes = new Map(
    Object.entries(local.sizes_by_episode || {}).map(([episode, size]) => [Number(episode), Number(size || 0)]),
  )
  let offset = 0
  const ownership = parts.map((part): PartOwnership => {
    const count = part.episodeCount
    const expected = part.episodeNumbers || Array.from({ length: count }, (_, index) => offset + index + 1)
    offset += count
    if (!precise) {
      const sorted = [...groups].sort()
      return { have: sorted, owned: [...sorted], size: parts.length > 1 ? 0 : Number(local.size || 0) }
    }
    return {
      have: episodeEntries
        .filter(([, episodes]) => expected.some(episode => episodes.has(episode)))
        .map(([group]) => group)
        .sort(),
      owned: episodeEntries
        .filter(([, episodes]) => expected.length > 0 && expected.every(episode => episodes.has(episode)))
        .map(([group]) => group)
        .sort(),
      size: expected.reduce((total, episode) => total + (episodeSizes.get(episode) || 0), 0),
    }
  })
  const totalEpisodes = parts.reduce((total, part) => total + part.episodeCount, 0)
  const localSize = Number(local.size || 0)
  // The proportional estimate only stands in when per-episode file sizes are unavailable. When they exist, a part
  // summing to zero is genuinely unowned, so it stays at zero.
  if (parts.length > 1 && localSize > 0 && totalEpisodes > 0 && !episodeSizes.size) {
    parts.forEach((part, index) => {
      if (!ownership[index].size) ownership[index].size = (localSize * part.episodeCount) / totalEpisodes
    })
  }
  return { ownership, precise }
}

/**
 * Lays out every season the library shows of a title. Sonarr's episodes are read once, from the item's episode list
 * (`sonarrEpisodes`); the seasons the chain is aligned with are those the library shows.
 *
 * A season's entry is its chain entry (`resolveSeason`), or the user's manual match, which keeps a split season's
 * offset when it names the same single entry the chain splits. When every season is matched manually the chain is
 * built from the matches (`matchedChain`). A season with no entry is laid out with no parts.
 *
 * A split season's entry counts the episodes of every split season, so it has no leading episodes of its own.
 */
export function layoutSeasons({ item, chain, matches = new Map() }: TitleLayoutInput): TitleLayout {
  const episodes = sonarrEpisodes(item)
  const regular = regularEpisodes(episodes)
  // A season's own episodes: of Sonarr's season of specials, its specials.
  const ownEpisodes = (season: number) =>
    episodes
      .filter(episode => episode.season === season && episode.episode > 0)
      .sort((left, right) => left.episode - right.episode)
  const shownSeasons = Object.keys(item.seasons || {})
    .map(Number)
    .sort((left, right) => left - right)
  const shown = shownSeasons.filter(season => Number.isInteger(season) && season > 0)
  const count = (season: number) => ownEpisodes(season).length
  const resolve = (season: number, entries: ChainEntry[]) => resolveSeason(shown, count, season, entries)
  const automatic = shownSeasons.every(season => matches.has(season))
    ? matchedChain(shownSeasons, resolve, matches)
    : chain
  const specialAbsolute = new Map(
    episodes.flatMap(episode => (episode.season === 0 ? [[episode.episode, episode.absolute]] : [])),
  )
  // Where each part of a season's entry stands among the season's episodes: its Sonarr episode numbers, the first's
  // leading episodes, and the stretch of Sonarr's absolute numbering they hold.
  const shape = (season: number, anilistParts: ChainPart[], split: SeasonSplit | undefined) => {
    const seasonEpisodes = ownEpisodes(season)
    // Only a regular Sonarr season has leading episodes: a movie or the specials of season 0 have no regular episodes.
    const own = item.arr === 'Sonarr' && season > 0 ? seasonEpisodes : []
    const leading = split
      ? []
      : leadingSpecials(
          episodes,
          own,
          anilistParts.reduce((sum, part) => sum + Math.max(0, Number(part.episodeCount || 0)), 0),
        )
    const numbers = partEpisodes(
      seasonEpisodes.map(episode => episode.episode),
      anilistParts,
      leading.length,
    )
    const absoluteOf = new Map(seasonEpisodes.map(episode => [episode.episode, episode.absolute]))
    return anilistParts.map((_, index) => {
      const partLeading = index === 0 ? leading : []
      const episodeNumbers = numbers[index]
      const absolutes = [
        ...partLeading.map(special => specialAbsolute.get(special.episode)),
        ...(episodeNumbers || []).map(episode => absoluteOf.get(episode)),
      ]
      const known = absolutes.filter((absolute): absolute is number => absolute !== undefined)
      const absoluteStretch: AbsoluteStretch | undefined =
        episodeNumbers?.length && known.length === absolutes.length
          ? { first: Math.min(...known), last: Math.max(...known) }
          : undefined
      return { leading: partLeading, episodeNumbers, ...(absoluteStretch ? { absoluteStretch } : {}) }
    })
  }
  const otherSeasons = [...new Set(regular.map(episode => episode.season))].flatMap(other => {
    const { entry, split } = resolve(other, automatic)
    if (!entry) return []
    const parts = entryParts(entry)
    const shapes = shape(other, parts, split)
    return [
      {
        season: other,
        entry,
        parts: parts.map((part, index) => {
          const { absoluteStretch } = shapes[index]
          return { id: part.id, ...(absoluteStretch ? { absoluteStretch } : {}) }
        }),
      },
    ]
  })

  const layOut = (season: number): SeasonLayout => {
    const local = item.seasons[season]
    const match = matches.get(season)
    const resolved = resolve(season, automatic)
    const sameContinuousEntry =
      match?.entry && resolved.split && match.entry.ids.length === 1 && match.entry.id === resolved.entry?.id
    const { entry, split } = match
      ? sameContinuousEntry
        ? resolved
        : { entry: match.entry, split: undefined }
      : resolved
    const matched = match ? { match } : {}
    if (!entry) return { season, ...matched, entry: null, parts: [], preciseOwnership: false, otherSeasons: [] }

    const anilistParts = entryParts(entry)
    const shapes = shape(season, anilistParts, split)
    const counted = anilistParts.map((part, index) => ({
      episodeCount: shapes[index].episodeNumbers?.length ?? Number(part.episodeCount || 0),
      ...(shapes[index].episodeNumbers ? { episodeNumbers: shapes[index].episodeNumbers } : {}),
    }))
    const { ownership, precise } = partOwnership(local, counted)
    const seasonTitles = (item.alternate_titles || [])
      .filter(alternate => alternate.season === season)
      .map(alternate => alternate.title)
    // A share of a split season is anchored where its entry starts, at the first split season's first episode.
    const entryStart = split ? regular.findIndex(episode => episode.season === split.seasons[0]) + 1 : 0
    const parts = anilistParts.map((part, index): LayoutPart => {
      const { leading: partLeading, episodeNumbers, absoluteStretch } = shapes[index]
      return {
        label: anilistParts.length > 1 ? `Cour ${index + 1}` : null,
        id: part.id,
        anilistEpisodes: split ? split.spanEpisodes : Number(part.episodeCount || 0),
        ...counted[index],
        ...(absoluteStretch ? { absoluteStretch } : {}),
        anchor: {
          season,
          episodes: episodeNumbers || [],
          ...(entryStart > 0 ? { entryStart } : {}),
          ...(partLeading.length ? { leading: partLeading } : {}),
        },
        titles: [...(part.title ? [part.title] : []), ...seasonTitles],
        ownership: ownership[index],
      }
    })
    const ownIds = new Set(anilistParts.map(part => part.id))
    return {
      season,
      ...matched,
      entry,
      parts,
      preciseOwnership: precise,
      ...(split ? { split } : {}),
      otherSeasons: otherSeasons.flatMap(other =>
        other.season === season
          ? []
          : [
              {
                season: other.season,
                ids: entryParts(other.entry).flatMap(part => (ownIds.has(part.id) ? [] : [part.id])),
                parts: other.parts,
              },
            ],
      ),
    }
  }
  return { episodes, seasons: shownSeasons.map(layOut) }
}
