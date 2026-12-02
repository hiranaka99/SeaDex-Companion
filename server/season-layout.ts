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
export interface NamedOwnership {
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
   * The titles the part's files of a multi-series release are matched by: the part's AniList titles, English and
   * romaji, and Sonarr's titles for this season alone, as a title for every season names the whole series.
   */
  titles: string[]
  ownership: NamedOwnership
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
   * own: the SeaDex entries a multi-season batch's other seasons list it in.
   */
  otherSeasons: { season: number; ids: number[] }[]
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

/** One AniList entry of the chain as the alignment reads it. */
interface ChainStep {
  part: ChainPart
  /** The chain entry that holds the part. */
  entry: ChainEntry
  /** AniList's episode count; null while AniList gives none. */
  count: number | null
  /** Whether the chain groups the part with the one before it, as its title names it a later part of one season. */
  continues: boolean
}

/** What the alignment gives one Sonarr season: entries of the chain in order, or its share of one entry. */
type AlignedSeason = { steps: ChainStep[] } | { split: ChainStep; seasons: number[] }

/** A season explained exactly; one whose count is within `NEAR_EPISODES` of AniList's; and any other pairing. */
const EXACT = 100
const NEAR = 30
const FAR = 10
/** A season explained by its entries' count less its leading episodes, a little below an exact count. */
const WITH_LEADING = 95
/** Episodes a season may differ from AniList's count by and still read as the same season: a recap, a special. */
const NEAR_EPISODES = 2
/** The episodes of the longest entry TVDB may file wholly as specials, so it holds no season. */
const SPECIALS_EPISODES = 6

/**
 * Aligns the Sonarr seasons 1 to n, given their episode counts, with the chain's entries in order, and gives each
 * season what it is aligned with. Of all alignments that keep both in order, the one that explains most is kept:
 * - a season of exactly an entry's episodes, of the episodes of several entries in a row added up, or one of several
 *   seasons whose episodes add up to one entry's (a split season), each explained exactly;
 * - several entries in a row whose count is more than the season's by its leading episodes (`leading` gives how many
 *   Sonarr's absolute numbers show for a season and a count);
 * - a season within `NEAR_EPISODES` of an entry, or of the entries the chain groups as one season's parts, or whose
 *   count is unknown; and failing all of these, a season and an entry in turn.
 * An entry of at most `SPECIALS_EPISODES` episodes and under half the season's is skipped when that explains more:
 * TVDB files it as specials. A season is left without an entry when that explains more and the seasons after it use
 * up the chain, as when the chain has none for it; with entries to spare, the seasons take them in turn. The first
 * season always takes the first entry, which the title was looked up by.
 *
 * An entry longer than its season and the next together, yet no exact sum of seasons, is a continuous entry whose
 * split TVDB's seasons do not show: its season keeps it, and no later season is aligned.
 */
function alignSeasons(
  counts: number[],
  chain: ChainEntry[],
  leading: (season: number, anilistEpisodes: number) => number,
): Map<number, AlignedSeason> {
  const steps: ChainStep[] = chain.flatMap(entry =>
    entryParts(entry).map((part, index) => ({ part, entry, count: part.episodeCount ?? null, continues: index > 0 })),
  )
  interface Plan {
    score: number
    season?: AlignedSeason
    /** How many seasons the step takes, and the plan for what follows; absent at the end. */
    seasons?: number
    next?: Plan
  }
  const done: Plan = { score: 0 }
  // An alignment that leaves a season without an entry and entries of the chain unused explains nothing.
  const refused: Plan = { score: Number.NEGATIVE_INFINITY }
  const memo = new Map<string, Plan>()
  const closeness = (season: number, anilist: number | null) =>
    !season || anilist === null
      ? NEAR
      : season === anilist
        ? EXACT
        : Math.abs(season - anilist) <= NEAR_EPISODES
          ? NEAR
          : FAR
  const plan = (season: number, step: number, skipped = false): Plan => {
    if (season >= counts.length) return skipped && step < steps.length ? refused : done
    const key = `${season}:${step}:${skipped}`
    const known = memo.get(key)
    if (known) return known
    const count = counts[season]
    const options: Plan[] = []
    const offer = (score: number, taken: AlignedSeason | undefined, seasons: number, next: Plan) =>
      options.push({ score: score + next.score, ...(taken ? { season: taken } : {}), seasons, next })
    // Between alignments that explain as much, the one that keeps the parts the chain groups together is kept.
    const keepsGroup = (after: number) => (steps[after]?.continues ? 0 : 1)
    const current = steps[step]
    if (current) {
      // One entry for the season.
      const fit = closeness(count, current.count)
      const continuous =
        fit === FAR &&
        current.count !== null &&
        current.count > count &&
        current.count >= count + (counts[season + 1] ?? 0)
      offer(
        fit + keepsGroup(step + 1),
        { steps: [current] },
        1,
        continuous ? done : plan(season + 1, step + 1, skipped),
      )
      // Several entries in a row for the season.
      for (let length = 2; step + length <= steps.length; length++) {
        const merged = steps.slice(step, step + length)
        const grouped = merged.slice(1).every(other => other.continues)
        const total = merged.every(other => other.count !== null)
          ? merged.reduce((sum, other) => sum + (other.count ?? 0), 0)
          : null
        const over = total === null ? 0 : total - count
        const score =
          total !== null && over === 0
            ? EXACT * length
            : total !== null && over > 0 && over <= NEAR_EPISODES && leading(season + 1, total) === over
              ? WITH_LEADING * length
              : grouped
                ? closeness(count, total)
                : 0
        if (score)
          offer(score + keepsGroup(step + length), { steps: merged }, 1, plan(season + 1, step + length, skipped))
      }
      // One entry split across several seasons, whose episodes add up to it exactly.
      if (current.count !== null) {
        let total = count
        for (let length = 2; count > 0 && season + length <= counts.length; length++) {
          const further = counts[season + length - 1]
          if (!further || (total += further) > current.count) break
          if (total === current.count) {
            const seasons = Array.from({ length }, (_, index) => season + index + 1)
            offer(EXACT * length, { split: current, seasons }, length, plan(season + length, step + 1, skipped))
          }
        }
      }
      // An entry TVDB files as specials.
      if (season > 0 && current.count !== null && current.count <= SPECIALS_EPISODES && current.count * 2 < count)
        offer(0, undefined, 0, plan(season, step + 1, skipped))
    }
    // A season the chain has no entry for.
    if (season > 0) offer(0, undefined, 1, plan(season + 1, step, true))
    const best = options.reduce((chosen, option) => (option.score > chosen.score ? option : chosen), options[0] ?? done)
    memo.set(key, best)
    return best
  }
  const aligned = new Map<number, AlignedSeason>()
  let season = 0
  for (let step: Plan | undefined = plan(0, 0); step?.next; step = step.next) {
    if (step.season) {
      const numbers = 'split' in step.season ? step.season.seasons : [season + 1]
      for (const number of numbers) aligned.set(number, step.season)
    }
    season += step.seasons ?? 0
  }
  return aligned
}

/**
 * Which entry of the automatic chain a Sonarr season is, by aligning the seasons the library shows with the chain's
 * entries by episode count (`alignSeasons`): one entry split across several seasons (a split season), several
 * entries in one season, one entry per season, an entry TVDB files as specials left out, or no entry at all.
 * The seasons aligned are those the library shows from season 1 on without a gap; a season after a gap has none.
 * A title that does not show season 1 is matched season by season. `count` gives a shown season's Sonarr episodes,
 * and `leading` the leading episodes Sonarr's absolute numbers show for a season of an AniList count.
 */
function resolveSeason(
  shown: number[],
  count: (season: number) => number,
  season: number,
  chain: ChainEntry[],
  leading: (season: number, anilistEpisodes: number) => number,
): ResolvedSeason {
  if (season === 0) return { entry: chain[0] }
  if (shown[0] !== 1 || !shown.includes(season)) return { entry: chain.find(entry => entry.season === season) }
  const unbroken = shown.filter((number, index) => number === index + 1)
  const aligned = alignSeasons(unbroken.map(count), chain, leading).get(season)
  if (!aligned || !unbroken.includes(season)) return { entry: undefined }
  if ('split' in aligned) {
    const { part, entry } = aligned.split
    const own = count(season)
    return {
      entry: { ...partsEntry(season, [aligned.split]), episodeCount: own, parts: [{ ...part, episodeCount: own }] },
      split: { seasons: aligned.seasons, spanEpisodes: Number(part.episodeCount ?? entry.episodeCount ?? 0) },
    }
  }
  const [first] = aligned.steps
  // A season of one whole chain entry is that entry as the chain gives it.
  const whole = entryParts(first.entry).length === aligned.steps.length && !first.continues
  return { entry: whole ? first.entry : partsEntry(season, aligned.steps) }
}

/** The entry of a season aligned with some of the chain's parts: those parts as one entry of the season. */
function partsEntry(season: number, steps: ChainStep[]): ChainEntry {
  const [first] = steps
  const counts = steps.map(step => step.count)
  return {
    season,
    id: first.part.id,
    ids: steps.map(step => step.part.id),
    parts: steps.map(step => step.part),
    cover: first.continues ? (first.part.cover ?? first.entry.cover) : first.entry.cover,
    banner: first.continues ? (first.part.banner ?? first.entry.banner) : first.entry.banner,
    episodeCount: counts.every(known => known !== null)
      ? counts.reduce<number>((sum, known) => sum + (known ?? 0), 0)
      : null,
  }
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
function namedOwnership(
  local: LocalSeason,
  parts: { episodeCount: number; episodeNumbers?: number[] }[],
): { ownership: NamedOwnership[]; precise: boolean } {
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
  const ownership = parts.map((part): NamedOwnership => {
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
  // The leading episodes Sonarr's absolute numbers show for a regular season of an AniList count.
  const leadingOf = (season: number, anilistEpisodes: number) =>
    item.arr === 'Sonarr' ? leadingSpecials(episodes, ownEpisodes(season), anilistEpisodes).length : 0
  const resolve = (season: number, entries: ChainEntry[]) => resolveSeason(shown, count, season, entries, leadingOf)
  const automatic = shownSeasons.every(season => matches.has(season))
    ? matchedChain(shownSeasons, resolve, matches)
    : chain
  const otherSeasons = [...new Set(regular.map(episode => episode.season))].flatMap(other => {
    const { entry } = resolve(other, automatic)
    return entry ? [{ season: other, entry }] : []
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
    const counted = anilistParts.map((part, index) => ({
      episodeCount: numbers[index]?.length ?? Number(part.episodeCount || 0),
      ...(numbers[index] ? { episodeNumbers: numbers[index] } : {}),
    }))
    const { ownership, precise } = namedOwnership(local, counted)
    const absoluteOf = new Map(seasonEpisodes.map(episode => [episode.episode, episode.absolute]))
    const specialAbsolute = new Map(
      episodes.flatMap(episode => (episode.season === 0 ? [[episode.episode, episode.absolute]] : [])),
    )
    const seasonTitles = (item.alternate_titles || [])
      .filter(alternate => alternate.season === season)
      .map(alternate => alternate.title)
    // A share of a split season is anchored where its entry starts, at the first split season's first episode.
    const entryStart = split ? regular.findIndex(episode => episode.season === split.seasons[0]) + 1 : 0
    const parts = anilistParts.map((part, index): LayoutPart => {
      const partLeading = index === 0 ? leading : []
      const episodeNumbers = numbers[index]
      const absolutes = [
        ...partLeading.map(special => specialAbsolute.get(special.episode)),
        ...(episodeNumbers || []).map(episode => absoluteOf.get(episode)),
      ]
      const known = absolutes.filter((absolute): absolute is number => absolute !== undefined)
      return {
        label: anilistParts.length > 1 ? `Cour ${index + 1}` : null,
        id: part.id,
        anilistEpisodes: split ? split.spanEpisodes : Number(part.episodeCount || 0),
        ...counted[index],
        ...(episodeNumbers?.length && known.length === absolutes.length
          ? { absoluteStretch: { first: Math.min(...known), last: Math.max(...known) } }
          : {}),
        anchor: {
          season,
          episodes: episodeNumbers || [],
          ...(entryStart > 0 ? { entryStart } : {}),
          ...(partLeading.length ? { leading: partLeading } : {}),
        },
        titles: [...new Set([...(part.titles ?? (part.title ? [part.title] : [])), ...seasonTitles])],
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
              },
            ],
      ),
    }
  }
  return { episodes, seasons: shownSeasons.map(layOut) }
}
