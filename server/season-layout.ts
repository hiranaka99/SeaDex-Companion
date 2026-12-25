import type { ChainEntry, ChainPart, LocalItem, LocalSeason, SonarrEpisode } from './types.js'
import { regularEpisodes, type EpisodeAnchor, type EpisodeRef } from './episode-map.js'
import { seriesEpisodes } from './library.js'
import { addToList, getOrCreate } from '../shared/maps.js'
import { partLabel } from '../shared/season-parts.js'

export interface SeasonMatch {
  entry: ChainEntry | null
  ids: number[]
}

export interface AbsoluteStretch {
  first: number
  last: number
}

export interface LayoutPart {
  label: string | null
  id: number
  anilistEpisodes: number
  episodeCount: number
  episodeNumbers?: number[]
  absoluteStretch?: AbsoluteStretch
  anchor: EpisodeAnchor
  titles: string[]
}

export interface SeasonSplit {
  seasons: number[]
  spanEpisodes: number
}

export interface SeasonLayout {
  season: number
  match?: SeasonMatch
  entry: ChainEntry | null
  parts: LayoutPart[]
  split?: SeasonSplit
  laterPartAnnounced?: boolean
  otherSeasons: { season: number; ids: number[]; titles: string[] }[]
}

export interface TitleLayout {
  episodes: SonarrEpisode[]
  seasons: SeasonLayout[]
}

export interface TitleLayoutInput {
  item: LocalItem
  chain: ChainEntry[]
  matches?: ReadonlyMap<number, SeasonMatch>
}

interface ResolvedSeason {
  entry: ChainEntry | undefined
  split?: SeasonSplit
  /** The entry's next part, which no season the library shows takes. */
  laterPartAwaited?: ChainPart
}

export function entryParts(entry: ChainEntry): ChainPart[] {
  return entry.parts || [{ id: entry.id, episodeCount: entry.episodeCount ?? null }]
}

const episodeCountOf = (local: LocalSeason): number => {
  const count = local.episode_count
  if (Number.isSafeInteger(count) && Number(count) > 0) return Number(count)
  return new Set((local.episode_numbers || []).filter(number => Number.isSafeInteger(number) && number > 0)).size
}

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

interface ChainStep {
  part: ChainPart
  entry: ChainEntry
  count: number | null
  continues: boolean
}

type AlignedSeason = { steps: ChainStep[] } | { split: ChainStep; seasons: number[] }

const EXACT = 100
const NEAR = 30
const FAR = 10
const WITH_LEADING = 95
const NEAR_EPISODES = 2
const SPECIALS_EPISODES = 6
const NEAR_YEARS = 1
const WEEK_MS = 7 * 86_400_000
const BREAK_MS = 4 * WEEK_MS

/**
 * Of all alignments that keep seasons and entries in order, the one that explains most episode counts is kept: exact
 * matches first (one entry, several added up, or one split across seasons), then counts within `NEAR_EPISODES`, then
 * any pairing. Short entries TVDB files as specials may be skipped. The first season always takes the first entry.
 */
function alignSeasons(
  counts: number[],
  chain: ChainEntry[],
  leading: (season: number, parts: ChainPart[]) => number,
  airedTogether: (season: number, part: ChainPart) => boolean,
  airingSeason: number | undefined,
): Map<number, AlignedSeason> {
  const steps: ChainStep[] = chain.flatMap(entry =>
    entryParts(entry).map((part, index) => ({ part, entry, count: part.episodeCount ?? null, continues: index > 0 })),
  )
  interface Plan {
    score: number
    season?: AlignedSeason
    seasons?: number
    next?: Plan
  }
  const done: Plan = { score: 0 }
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
  const filedAsSpecials = (season: number, { count, part }: ChainStep): boolean =>
    season > 0 &&
    count !== null &&
    count <= SPECIALS_EPISODES &&
    (count * 2 < counts[season] || !airedTogether(season + 1, part))
  const plan = (season: number, step: number, skipped = false): Plan => {
    if (season >= counts.length) return skipped && step < steps.length ? refused : done
    const key = `${season}:${step}:${skipped}`
    const known = memo.get(key)
    if (known) return known
    const count = counts[season]
    const options: Plan[] = []
    const offer = (score: number, taken: AlignedSeason | undefined, seasons: number, next: Plan) =>
      options.push({ score: score + next.score, ...(taken ? { season: taken } : {}), seasons, next })
    const keepsGroup = (after: number) => (steps[after]?.continues ? 0 : 1)
    const current = steps[step]
    if (current) {
      const fit = closeness(count, current.count)
      const maySkip = filedAsSpecials(season, current)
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
      let total = current.count
      let grouped = true
      let aired = airedTogether(season + 1, current.part)
      for (let length = 2; step + length <= steps.length; length++) {
        const added = steps[step + length - 1]
        grouped &&= added.continues
        total = total === null || added.count === null ? null : total + added.count
        aired &&= airedTogether(season + 1, added.part)
        if (!grouped && !aired) break
        const over = total === null ? 0 : total - count
        const onlySpecials = current.count !== null && current.count <= over && maySkip
        const score =
          total !== null && over === 0
            ? EXACT * length
            : total !== null &&
                over > 0 &&
                over <= NEAR_EPISODES &&
                !onlySpecials &&
                leading(
                  season + 1,
                  steps.slice(step, step + length).map(({ part }) => part),
                ) === over
              ? WITH_LEADING * length
              : grouped
                ? closeness(count, total)
                : 0
        if (score)
          offer(
            score + keepsGroup(step + length),
            { steps: steps.slice(step, step + length) },
            1,
            plan(season + 1, step + length, skipped),
          )
      }
      const nearlyFills = current.count !== null && current.count - count <= NEAR_EPISODES
      if (current.count !== null && !(nearlyFills && step + 1 < steps.length)) {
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
      if (maySkip) offer(0, undefined, 0, plan(season, step + 1, skipped))
    }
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
  const airing = airingSeason ? aligned.get(airingSeason) : undefined
  if (airingSeason && airing && 'steps' in airing)
    aligned.set(airingSeason, { steps: reachedParts(airing.steps, steps, counts[airingSeason - 1]) })
  return aligned
}

/**
 * Episodes of a season still airing past its parts' counts are the first ones of the next part, however close those counts
 * are. Of a finished season, they are TVDB counting otherwise than AniList.
 */
function reachedParts(taken: ChainStep[], steps: ChainStep[], count: number): ChainStep[] {
  const reached = [...taken]
  const total = () => reached.reduce((sum, step) => sum + Number(step.count ?? Infinity), 0)
  for (let next = steps.indexOf(taken[taken.length - 1]) + 1; total() < count && steps[next]?.continues; next++)
    reached.push(steps[next])
  return total() < count ? taken : reached
}

function resolveSeason(
  shown: number[],
  unbroken: number[],
  count: (season: number) => number,
  season: number,
  chain: ChainEntry[],
  alignment: (chain: ChainEntry[]) => Map<number, AlignedSeason>,
): ResolvedSeason {
  if (season === 0) return { entry: chain[0] }
  if (shown[0] !== 1 || !shown.includes(season)) return { entry: chain.find(entry => entry.season === season) }
  const alignedSeasons = alignment(chain)
  const aligned = alignedSeasons.get(season)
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
  const whole = entryParts(first.entry).length === aligned.steps.length && !first.continues
  return {
    entry: whole ? first.entry : partsEntry(season, aligned.steps),
    laterPartAwaited: partAwaitedAfter(aligned.steps[aligned.steps.length - 1], alignedSeasons),
  }
}

function partAwaitedAfter(
  { entry, part }: ChainStep,
  alignedSeasons: Map<number, AlignedSeason>,
): ChainPart | undefined {
  const parts = entryParts(entry)
  const next = parts[parts.indexOf(part) + 1]
  const taken = [...alignedSeasons.values()].some(aligned =>
    'steps' in aligned ? aligned.steps.some(step => step.part === next) : aligned.split.part === next,
  )
  return taken ? undefined : next
}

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
 * Whether a season is short of AniList's count by episodes before it, not by ones Sonarr lacks. Several parts must break
 * where the `leading` episodes put their ends and not where the counts alone do; one part must have its finale.
 */
function shortAtItsStart(own: SonarrEpisode[], counts: number[], leading: number): boolean {
  if (counts.length === 1) return own.at(-1)?.finale === true
  const breakAfter = (episodes: number) => {
    const [last, next] = [own[episodes - 1], own[episodes]].map(episode => Date.parse(episode?.air_date ?? ''))
    return next - last > BREAK_MS
  }
  let end = 0
  return counts.slice(0, -1).every(count => {
    end += count
    return breakAfter(end - leading) && !breakAfter(end)
  })
}

/**
 * The k specials directly before a season whose AniList count is k more than its regular episodes: by Sonarr's absolute
 * numbers, else the only k without one that aired in the k weeks before it, as a preview does too (`shortAtItsStart`).
 */
function leadingSpecials(specials: SonarrEpisode[], own: SonarrEpisode[], parts: ChainPart[]): EpisodeRef[] {
  const counts = parts.map(part => Math.max(0, Number(part.episodeCount || 0)))
  const leading = counts.reduce((sum, count) => sum + count, 0) - own.length
  if (!own.length || leading <= 0) return []
  const [first] = own
  const start = first.absolute ?? 0
  const numbered = specials.filter(({ absolute }) => absolute && absolute < start && absolute >= start - leading)
  const premiere = Date.parse(first.air_date ?? '')
  const aired = specials.filter(({ absolute, air_date }) => {
    const before = premiere - Date.parse(air_date ?? '')
    return !absolute && before > 0 && before <= leading * WEEK_MS
  })
  const before =
    numbered.length === leading
      ? numbered
      : aired.length === leading && shortAtItsStart(own, counts, leading)
        ? aired
        : []
  return before.map(({ season, episode }) => ({ season, episode }))
}

/** The last part takes what is left, correcting stale AniList totals, and so does one AniList has no count for yet. */
function partEpisodes(own: number[], parts: ChainPart[], leading: number): (number[] | undefined)[] {
  if (!own.length) return parts.map(() => undefined)
  if (parts.length === 1) return [own]
  let offset = 0
  return parts.map((part, index) => {
    const count = Math.max(0, Number(part.episodeCount || 0) - (index === 0 ? leading : 0))
    const takesRest = index === parts.length - 1 || !part.episodeCount
    const numbers = takesRest ? own.slice(offset) : own.slice(offset, offset + count)
    offset += numbers.length
    return numbers
  })
}

export function layoutSeasons({ item, chain, matches = new Map() }: TitleLayoutInput): TitleLayout {
  const episodes = sonarrEpisodes(item)
  const regular = regularEpisodes(episodes)
  const bySeason = new Map<number, SonarrEpisode[]>()
  for (const episode of episodes) {
    if (episode.episode > 0) addToList(bySeason, episode.season, episode)
  }
  for (const own of bySeason.values()) own.sort((left, right) => left.episode - right.episode)
  const ownEpisodes = (season: number) => bySeason.get(season) ?? []
  const specials = episodes
    .filter(episode => episode.season === 0)
    .sort((left, right) => (left.absolute ?? 0) - (right.absolute ?? 0) || left.episode - right.episode)
  const specialAbsolute = new Map(
    episodes.flatMap(episode => (episode.season === 0 ? [[episode.episode, episode.absolute]] : [])),
  )
  const shownSeasons = Object.keys(item.seasons || {})
    .map(Number)
    .sort((left, right) => left - right)
  const shown = shownSeasons.filter(season => Number.isInteger(season) && season > 0)
  const unbroken = shown.filter((number, index) => number === index + 1)
  const count = (season: number) => ownEpisodes(season).length
  const lastSeason = Math.max(...bySeason.keys())
  const lastListed = ownEpisodes(lastSeason).at(-1)
  const finished = lastListed?.finale || Date.parse(lastListed?.air_date ?? '') < Date.now() - BREAK_MS
  const airingSeason = finished ? undefined : lastSeason
  const leadingOf = (season: number, parts: ChainPart[]) =>
    item.arr === 'Sonarr' ? leadingSpecials(specials, ownEpisodes(season), parts).length : 0
  const airYears = new Map(
    [...bySeason].map(([season, own]) => {
      const years = own.flatMap(({ air_date: date }) => Number(date?.slice(0, 4)) || [])
      return [season, { first: Math.min(...years), last: Math.max(...years) }]
    }),
  )
  const airedTogether = (season: number, { year }: ChainPart): boolean => {
    const aired = airYears.get(season)
    if (!year || !aired || aired.first > aired.last) return true
    return year >= aired.first - NEAR_YEARS && year <= aired.last + NEAR_YEARS
  }
  const alignments = new Map<ChainEntry[], Map<number, AlignedSeason>>()
  const alignment = (entries: ChainEntry[]) =>
    getOrCreate(alignments, entries, () =>
      alignSeasons(unbroken.map(count), entries, leadingOf, airedTogether, airingSeason),
    )
  const resolve = (season: number, entries: ChainEntry[]) =>
    resolveSeason(shown, unbroken, count, season, entries, alignment)
  const automatic = shownSeasons.every(season => matches.has(season))
    ? matchedChain(shownSeasons, resolve, matches)
    : chain
  const otherSeasons = [...new Set(regular.map(episode => episode.season))].flatMap(other => {
    const { entry } = resolve(other, automatic)
    return entry ? [{ season: other, entry }] : []
  })

  const titlesOf = (season: number, parts: ChainPart[]): string[] => [
    ...new Set([
      ...parts.flatMap(part => part.titles ?? (part.title ? [part.title] : [])),
      ...(item.alternate_titles || []).flatMap(alternate => (alternate.season === season ? [alternate.title] : [])),
    ]),
  ]

  const layOut = (season: number): SeasonLayout => {
    const match = matches.get(season)
    const resolved = resolve(season, automatic)
    const sameContinuousEntry =
      match?.entry && resolved.split && match.entry.ids.length === 1 && match.entry.id === resolved.entry?.id
    const {
      entry,
      split,
      laterPartAwaited: awaited,
    }: ResolvedSeason = match ? (sameContinuousEntry ? resolved : { entry: match.entry ?? undefined }) : resolved
    const matched = match ? { match } : {}
    if (!entry) return { season, ...matched, entry: null, parts: [], otherSeasons: [] }

    const seasonEpisodes = ownEpisodes(season)
    const own = item.arr === 'Sonarr' && season > 0 ? seasonEpisodes : []
    const divide = (anilistParts: ChainPart[]) => {
      const leading = split ? [] : leadingSpecials(specials, own, anilistParts)
      const numbers = partEpisodes(
        seasonEpisodes.map(episode => episode.episode),
        anilistParts,
        leading.length,
      )
      return { anilistParts, leading, numbers }
    }
    const listedParts = entryParts(entry)
    let division = divide(listedParts)
    while (!match && own.length && division.anilistParts.length > 1 && !division.numbers.at(-1)?.length)
      division = divide(division.anilistParts.slice(0, -1))
    const { anilistParts, leading, numbers } = division
    const laterPartAnnounced = (awaited && !awaited.episodeCount) || anilistParts.length < listedParts.length
    const named = listedParts.length > 1 || (awaited !== undefined && season === lastSeason)
    const counted = anilistParts.map((part, index) => ({
      episodeCount: numbers[index]?.length ?? Number(part.episodeCount || 0),
      ...(numbers[index] ? { episodeNumbers: numbers[index] } : {}),
    }))
    const absoluteOf = new Map(seasonEpisodes.map(episode => [episode.episode, episode.absolute]))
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
        label: named ? partLabel(index) : null,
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
        titles: titlesOf(season, [part]),
      }
    })
    const ownIds = new Set(anilistParts.map(part => part.id))
    return {
      season,
      ...matched,
      entry,
      parts,
      ...(split ? { split } : {}),
      ...(laterPartAnnounced ? { laterPartAnnounced } : {}),
      otherSeasons: otherSeasons.flatMap(other => {
        if (other.season === season) return []
        const parts = entryParts(other.entry).filter(part => !ownIds.has(part.id))
        return [
          {
            season: other.season,
            ids: parts.map(part => part.id),
            titles: parts.length ? titlesOf(other.season, parts) : [],
          },
        ]
      }),
    }
  }
  return { episodes, seasons: shownSeasons.map(layOut) }
}
