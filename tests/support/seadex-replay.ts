import { readFileSync } from 'node:fs'
import { assessTitle, DEFAULT_ASSESSMENT } from '../../server/assessment.js'
import { seadexBest } from '../../server/catalog.js'
import { seriesEpisodes } from '../../server/library.js'
import { finishResults, LEGACY_REASONS } from '../../server/result-model.js'
import type { PartOutcome, ResultItem, TrackerMode } from '../../shared/contracts.js'
import type { ChainEntry, JsonObject, LocalFile, LocalItem, LocalSeason, SonarrEpisode } from '../../server/types.js'
import { VIDEO_FILE, bundledSpecialLabel, episodeRangeLabel } from '../../shared/releases.js'
import { releaseForbidden } from '../../shared/download-plan.js'
import { groupKey, seasonParts, unavailableParts } from '../../shared/season-parts.js'
import { listingViolations } from './listing-invariants.js'

/**
 * One SeaDex entry of a season: its AniList ID, AniList's episode count and, for a multi-series release, its title, or
 * every title AniList gives it (English and romaji) as a scan reads them.
 */
export interface ReplayPart {
  alid: number
  /** Null while AniList gives no count, as for an entry still airing. */
  episodes: number | null
  title?: string
  titles?: string[]
}

/** A special of the title, which Sonarr files under season 0. */
export interface ReplaySpecial {
  /** Its episode number in season 0; by default the one after the special given before it. */
  episode?: number
  title?: string
  /** `YYYY-MM-DD`, as Sonarr reports it. */
  air_date?: string
}

/** One of the title's Sonarr seasons, as TVDB cuts the title under the series' episode order. */
export interface ReplaySeason {
  season: number
  /**
   * The regular episodes Sonarr has in the season. They are numbered from 1, and absolutely through the series in
   * season order. With a saved Sonarr episode list, the season's episodes are read from it instead. Left out, the
   * count is assumed from AniList's: the season has its parts' episodes.
   */
  episodes?: number
  /** Specials Sonarr files under season 0 for the season, in order. */
  specials?: ReplaySpecial[]
  /**
   * The season's SeaDex entries in order, by AniList ID, as the title's AniList chain has them. The replayed season
   * needs them. On another season they let a multi-season batch be read against it, as a scan reads a release against
   * the title's whole chain.
   */
  parts?: ReplayPart[]
}

/** A season of the title's chain, as AniList's entries make it. */
function chainSeason(season: number, parts: ReplayPart[]): ChainEntry {
  return {
    season,
    id: parts[0].alid,
    ids: parts.map(part => part.alid),
    episodeCount: parts.every(part => part.episodes !== null)
      ? parts.reduce((sum, part) => sum + (part.episodes ?? 0), 0)
      : null,
    parts: parts.map(part => ({
      id: part.alid,
      episodeCount: part.episodes,
      ...(part.title ? { title: part.title } : {}),
      ...(part.titles?.length ? { titles: part.titles } : {}),
    })),
  }
}

/** The episodes of a library item, and the seasons whose episode count was assumed from AniList's. */
interface ReplayLibrary {
  episodes: SonarrEpisode[]
  assumed: number[]
}

/**
 * The series' Sonarr episodes, built as the library reader builds them from Sonarr's episode list: from a saved list,
 * or else from each season's episode count and specials.
 */
function replayEpisodes(seasons: ReplaySeason[], saved?: JsonObject[]): ReplayLibrary {
  if (saved) {
    const episodes = seriesEpisodes(saved)
    for (const season of seasons) {
      if (season.specials?.length)
        throw new Error(`Season ${season.season} gives specials beside a saved Sonarr episode list`)
      const held = episodes.filter(episode => episode.season === season.season).length
      if (season.episodes !== undefined && season.episodes !== held)
        throw new Error(`Season ${season.season} gives ${season.episodes} episodes; the saved list has ${held}`)
    }
    return { episodes, assumed: [] }
  }
  const listed: JsonObject[] = []
  const assumed: number[] = []
  let special = 0
  for (const season of [...seasons].sort((left, right) => left.season - right.season)) {
    let count = season.episodes
    if (count === undefined) {
      count = (season.parts || []).reduce((sum, part) => sum + (part.episodes ?? 0), 0)
      assumed.push(season.season)
    }
    for (let episode = 1; episode <= count; episode++)
      listed.push({ seasonNumber: season.season, episodeNumber: episode })
    for (const { episode, title, air_date: airDate } of season.specials || []) {
      special = episode ?? special + 1
      listed.push({
        seasonNumber: 0,
        episodeNumber: special,
        ...(title ? { title } : {}),
        ...(airDate ? { airDate } : {}),
      })
    }
  }
  // Without absolute numbers, the reader numbers the regular episodes absolutely in season and episode order.
  return { episodes: seriesEpisodes(listed), assumed }
}

/**
 * A Sonarr season holding each named group's files. A bare group holds the season, while `Group:1-51` holds
 * that stretch only. Multiple ranges for the same group contribute their union.
 */
function heldSeason(episodes: SonarrEpisode[], season: number, own: string[], files?: LocalFile[]): LocalSeason {
  const numbers = episodes.filter(episode => episode.season === season).map(episode => episode.episode)
  const held = new Map<string, { group: string; episodes: Set<number> }>()
  let ranged = false
  for (const entry of own) {
    const match = /^(.*):(\d+)-(\d+)$/.exec(entry)
    const group = match ? match[1] : entry
    const key = groupKey(group)
    const holding = held.get(key) ?? { group, episodes: new Set<number>() }
    if (match) ranged = true
    for (const episode of numbers)
      if (!match || (episode >= Number(match[2]) && episode <= Number(match[3]))) holding.episodes.add(episode)
    held.set(key, holding)
  }
  const groups = [...held.values()]
  return {
    groups: groups.map(({ group }) => group),
    size: own.length ? 1 : 0,
    episode_count: numbers.length,
    episode_numbers: numbers,
    ...(ranged
      ? { groups_by_episode: Object.fromEntries(groups.map(({ group, episodes }) => [group, [...episodes]])) }
      : {}),
    ...(files?.length ? { files } : {}),
  }
}

export interface ReplayOptions {
  /** The Sonarr season replayed; one of `seasons`, with its parts. */
  season: number
  /** The title's Sonarr seasons: the replayed one and any others the series has. */
  seasons: ReplaySeason[]
  /**
   * A saved Sonarr episode list, the episode resources of its `/episode` answer for the series, in place of the
   * seasons' episode counts and specials.
   */
  sonarrEpisodes?: JsonObject[]
  /** The series' episode order as Sonarr v5 names it (`official`, `dvd`…); absent is Sonarr v3, which reports none. */
  episodeOrder?: string
  /** Release groups the library holds for every episode of the season, known by name; `Group:1-51` holds that stretch. */
  own?: string[]
  /**
   * Release groups whose listed files the library holds byte for byte: the files the season lists of the group's first
   * listed release (its selected files, or its every video file when it is taken whole), on the season's episodes in
   * file-name order, one file per episode.
   */
  ownFiles?: string[]
  trackers?: TrackerMode
  title?: string
}

/**
 * Runs SeaDex catalog entries, as its API returns them (`items` with `expand.trs`), through the scan's catalog
 * reading and title assessment, for a one-title Sonarr library whose season holds every episode. The library item
 * has the series' Sonarr episodes, of every season given, and shows the replayed season.
 * Returns the season's result as a scan adds it, the listing rules it breaks, the library item, and the
 * seasons whose episode count was assumed from AniList's.
 */
export async function replayCatalog(
  items: JsonObject[],
  options: ReplayOptions,
): Promise<{ result: ResultItem; violations: string[]; item: LocalItem; assumed: number[] }> {
  const replayed = options.seasons.find(season => season.season === options.season)
  if (!replayed?.parts?.length) throw new Error(`The replayed season ${options.season} is given no parts`)
  const parts = replayed.parts
  const { episodes, assumed } = replayEpisodes(options.seasons, options.sonarrEpisodes)
  const best = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
  const total = episodes.filter(episode => episode.season === options.season).length
  const ownFiles = options.ownFiles || []
  const own = [...new Set([...(options.own || []), ...ownFiles])]
  const chain = options.seasons
    .flatMap(season => (season.parts?.length ? [chainSeason(season.season, season.parts)] : []))
    .sort((left, right) => left.season - right.season)
  const assess = (files: LocalFile[]) => {
    const local = heldSeason(episodes, options.season, own, files)
    const item: LocalItem = {
      arr: 'Sonarr',
      id: 1,
      title: options.title || 'Replay',
      ...(options.episodeOrder ? { episode_order: options.episodeOrder } : {}),
      episodes,
      seasons: { [options.season]: local },
    }
    const [result] = finishResults(
      assessTitle({
        item,
        chain,
        catalog: best,
        libraryKey: 'Sonarr:item1',
        arrUrl: null,
        settings: { ...DEFAULT_ASSESSMENT, ...(options.trackers ? { trackers: options.trackers } : {}) },
      }),
    )
    return { result, item }
  }
  // The files the season lists of each group's release are read from the season's listing, held by name alone.
  const listed = ownFiles.length ? assess([]).result.releases : []
  const releases = parts.flatMap(part => best.get(part.alid)?.releases || [])
  const files: LocalFile[] = ownFiles.flatMap(group => {
    const sameGroup = (name: string) => name.trim().toLowerCase() === group.trim().toLowerCase()
    const rows = listed.filter(row => sameGroup(row.releaseGroup))
    const release = releases.find(candidate => sameGroup(candidate.releaseGroup))
    const selected = new Set(rows.flatMap(row => row.selected_files || []))
    const videos = (release?.source_files || [])
      .filter(file => VIDEO_FILE.test(file.name) && (!selected.size || selected.has(file.name)))
      .sort((left, right) => left.name.localeCompare(right.name))
    return videos.slice(0, total).map((file, index) => ({ size: file.length, episodes: [index + 1], group }))
  })
  const { result, item } = assess(files)
  return { result, violations: listingViolations(result), item, assumed }
}

export interface TitleReplayOptions {
  /**
   * AniList's chain for the title, as a scan fetches it: its seasons in order, each with its parts. Neither is tied to a
   * Sonarr season; the season layout aligns them with the library's seasons, as a scan does.
   */
  chain: ReplayPart[][]
  /** The series' Sonarr episode list: the episode resources of Sonarr's `/episode` answer, or TVDB's through Sonarr. */
  sonarrEpisodes: JsonObject[]
  /** The Sonarr seasons the library shows; by default every regular season with an episode aired by `now`. */
  shown?: number[]
  /** The day the library is read on, which decides the seasons shown by default (`YYYY-MM-DD`; default today). */
  now?: string
  /** The series' episode order as Sonarr v5 names it; absent is Sonarr v3, which reports none. */
  episodeOrder?: string
  /** Groups held in each season shown. A range uses that season's own episode numbers. */
  own?: string[]
  trackers?: TrackerMode
  title?: string
}

/**
 * Runs SeaDex catalog entries through the scan's title assessment for a Sonarr title as the library reads it: every
 * season it shows, from its Sonarr episode list, against AniList's chain as a scan fetches it. Which AniList entries
 * each season takes is the season layout's to decide, so a replay of the whole title checks the alignment too.
 * Returns every season's result as a scan adds them, the listing rules they break, the library item and the
 * chain.
 */
export async function replayTitle(
  items: JsonObject[],
  options: TitleReplayOptions,
): Promise<{ results: ResultItem[]; violations: string[]; item: LocalItem; chain: ChainEntry[] }> {
  const best = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
  const episodes = seriesEpisodes(options.sonarrEpisodes)
  const day = Date.parse(options.now ?? new Date().toISOString().slice(0, 10))
  const aired = (season: number) =>
    options.sonarrEpisodes.some(
      episode => Number(episode.seasonNumber) === season && Date.parse(String(episode.airDate || '')) <= day,
    )
  const shown =
    options.shown ??
    [...new Set(episodes.filter(episode => episode.season > 0).map(episode => episode.season))].filter(aired)
  const own = options.own || []
  const item: LocalItem = {
    arr: 'Sonarr',
    id: 1,
    title: options.title || 'Replay',
    ...(options.episodeOrder ? { episode_order: options.episodeOrder } : {}),
    episodes,
    seasons: Object.fromEntries(shown.map(season => [season, heldSeason(episodes, season, own)])),
  }
  const chain = options.chain.map((parts, index) => chainSeason(index + 1, parts))
  const results = finishResults(
    assessTitle({
      item,
      chain,
      catalog: best,
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      settings: { ...DEFAULT_ASSESSMENT, ...(options.trackers ? { trackers: options.trackers } : {}) },
    }),
  )
  return {
    results,
    violations: results.flatMap(result =>
      listingViolations(result).map(violation => `Season ${result.season}: ${violation}`),
    ),
    item,
    chain,
  }
}

export interface SplitReplayOptions {
  /** The one SeaDex entry TVDB splits into several Sonarr seasons. */
  alid: number
  /** Episode count of each split season, from season 1 on; together they make the entry's episode count. */
  seasons: number[]
  /** Groups held in each split season. A range uses that season's own episode numbers. */
  own?: string[]
  trackers?: TrackerMode
  title?: string
}

/**
 * Runs one SeaDex entry through the scan's assessment as a title whose Sonarr seasons split it, and finishes the
 * results, linking the split seasons, as a scan does. The split seasons are the title's Sonarr seasons, their
 * episodes numbered in order. Returns every split season's result, the listing rules each breaks, and the library item.
 */
export async function replaySplitCatalog(
  items: JsonObject[],
  options: SplitReplayOptions,
): Promise<{ results: ResultItem[]; violations: string[]; item: LocalItem }> {
  const best = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
  const own = options.own || []
  const total = options.seasons.reduce((sum, count) => sum + count, 0)
  const { episodes } = replayEpisodes(options.seasons.map((count, index) => ({ season: index + 1, episodes: count })))
  const seasons: LocalItem['seasons'] = Object.fromEntries(
    options.seasons.map((_, index) => [index + 1, heldSeason(episodes, index + 1, own)]),
  )
  const item: LocalItem = { arr: 'Sonarr', id: 1, title: options.title || 'Replay', episodes, seasons }
  const chain = [
    {
      season: 1,
      id: options.alid,
      ids: [options.alid],
      episodeCount: total,
      parts: [{ id: options.alid, episodeCount: total }],
    },
  ]
  const results = finishResults(
    assessTitle({
      item,
      chain,
      catalog: best,
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      settings: { ...DEFAULT_ASSESSMENT, ...(options.trackers ? { trackers: options.trackers } : {}) },
    }),
  )
  return {
    results,
    violations: results.flatMap(result =>
      listingViolations(result).map(violation => `Season ${result.season}: ${violation}`),
    ),
    item,
  }
}

/**
 * One way to replay a fixture: a season and the title's Sonarr seasons, the seasons TVDB splits one entry into, or a
 * whole title, AniList's chain against a saved Sonarr episode list. `sonarrEpisodes` names a saved Sonarr episode list
 * under `tests/fixtures/sonarr/`.
 */
export type ReplayCase = { name: string } & (
  | (Omit<ReplayOptions, 'sonarrEpisodes'> & { sonarrEpisodes?: string })
  | { split: Pick<SplitReplayOptions, 'alid' | 'seasons'>; own?: string[]; trackers?: TrackerMode; title?: string }
  | (Omit<TitleReplayOptions, 'sonarrEpisodes'> & { sonarrEpisodes: string })
)

/** A saved SeaDex fixture under `tests/fixtures/seadex/`, what it holds, and the cases it is replayed in. */
export interface FixtureCases {
  /** The fixture's file name. */
  fixture: string
  /** The day SeaDex's API returned the entries. */
  fetched: string
  about: string
  /** Entries replayed under another AniList ID, as copies of a fixture entry. */
  copies?: { alid: number; from: number }[]
  cases: ReplayCase[]
}

/** `tests/fixtures/seadex/`, from this module in `dist/tests/support/`. */
export const SEADEX_FIXTURES = new URL('../../../tests/fixtures/seadex/', import.meta.url)
/** `tests/fixtures/sonarr/`, where saved Sonarr episode lists live. */
export const SONARR_FIXTURES = new URL('../../../tests/fixtures/sonarr/', import.meta.url)

/** Every saved SeaDex fixture and its replay cases, from `tests/fixtures/seadex/cases.json`. */
export function seadexCases(): FixtureCases[] {
  return JSON.parse(readFileSync(new URL('cases.json', SEADEX_FIXTURES), 'utf8')) as FixtureCases[]
}

/** A fixture's SeaDex entries, with its copies under their own AniList IDs. */
export function fixtureItems(fixture: FixtureCases): JsonObject[] {
  const items = JSON.parse(readFileSync(new URL(fixture.fixture, SEADEX_FIXTURES), 'utf8')).items as JsonObject[]
  const copies = (fixture.copies || []).map(copy => ({
    ...items.find(item => Number(item.alID) === copy.from),
    alID: copy.alid,
  }))
  return [...items, ...copies]
}

/** A saved Sonarr episode list under `tests/fixtures/sonarr/`: the episode resources of Sonarr's `/episode` answer. */
export function sonarrEpisodeList(file: string): JsonObject[] {
  const saved: unknown = JSON.parse(readFileSync(new URL(file, SONARR_FIXTURES), 'utf8'))
  if (!Array.isArray(saved)) throw new Error(`${file} holds no list of Sonarr episodes`)
  return saved as JsonObject[]
}

/**
 * Replays one case of a fixture. Returns every season's result, the listing rules they break, and the Sonarr seasons
 * whose episode count the case leaves to AniList's.
 */
export async function replayFixtureCase(
  fixture: FixtureCases,
  replay: ReplayCase,
): Promise<{ results: ResultItem[]; violations: string[]; assumed: number[] }> {
  const items = fixtureItems(fixture)
  if ('split' in replay) {
    const { results, violations } = await replaySplitCatalog(items, {
      ...replay.split,
      ...(replay.own ? { own: replay.own } : {}),
      ...(replay.trackers ? { trackers: replay.trackers } : {}),
      ...(replay.title ? { title: replay.title } : {}),
    })
    return { results, violations, assumed: [] }
  }
  if ('chain' in replay) {
    const { sonarrEpisodes, name: _name, ...options } = replay
    const { results, violations } = await replayTitle(items, {
      ...options,
      sonarrEpisodes: sonarrEpisodeList(sonarrEpisodes),
    })
    return { results, violations, assumed: [] }
  }
  const { sonarrEpisodes, ...options } = replay
  const { result, violations, assumed } = await replayCatalog(items, {
    ...options,
    ...(sonarrEpisodes ? { sonarrEpisodes: sonarrEpisodeList(sonarrEpisodes) } : {}),
  })
  return { results: [result], violations, assumed }
}

/** Replays the case `name` of the fixture `file` in `cases.json`. */
export async function replayCase(
  file: string,
  name: string,
): Promise<{ results: ResultItem[]; violations: string[]; assumed: number[] }> {
  const fixture = seadexCases().find(candidate => candidate.fixture === file)
  const replay = fixture?.cases.find(candidate => candidate.name === name)
  if (!fixture || !replay) throw new Error(`cases.json has no case "${name}" of ${file}`)
  return replayFixtureCase(fixture, replay)
}

/**
 * The lines a listing gives a season's parts: each unavailable part with its reason, the parts outside the release
 * preferences last, then each settled part, the unnamed one as `Season`. A split season's part with no releases in its
 * scope reads as one SeaDex lists none for.
 */
export function partListing(result: ResultItem): string[] {
  // The release details say it the same way (`partUnavailable` in frontend/src/season-summary.ts).
  const reason = (outcome: Exclude<PartOutcome, 'listed'>) =>
    LEGACY_REASONS[outcome === 'none_in_scope' && result.split_seasons?.length ? 'no_releases' : outcome]
  return [
    ...unavailableParts(result).map(part => `  ${part.name}: ${reason(part.outcome)}`),
    ...seasonParts(result)
      .filter(part => part.settled)
      .map(part => `  ${part.key || 'Season'}: settled`),
  ]
}

/**
 * The listing of replayed results, one line per season and per release, as `<fixture>.listing.txt` records it:
 * status and best group, unavailable and settled parts, and each release's kind, files, size, torrents, target,
 * ownership, exclusion, whole release and bundled specials.
 */
export function listingText(results: ResultItem[]): string {
  const lines: string[] = []
  for (const result of results) {
    lines.push(
      `Season ${result.season}: ${result.status} · best ${result.best_group ?? 'none'} · ${result.best_size} bytes`,
    )
    lines.push(...partListing(result))
    for (const release of result.releases) {
      const selected = release.selected_files || []
      const files = releaseForbidden(release)
        ? 'never downloaded'
        : selected.length
          ? `${selected.length} files, ${episodeRangeLabel(selected) || 'unlabelled episodes'}`
          : 'whole torrent'
      const torrents = release.info_hashes.length
        ? `${release.info_hashes.length} torrent${release.info_hashes.length > 1 ? 's' : ''}`
        : `${(release.private_sources || []).length} private source(s)`
      const flags = [
        release.target && 'target',
        release.ownership && `ownership: ${release.ownership}`,
        release.excluded_by && `excluded (${release.excluded_kind || 'preferences'}): ${release.excluded_by}`,
        release.whole_release && `whole release: seasons ${release.whole_release.seasons.join(', ')}`,
        ...(release.bundled_specials || []).map(special => `bundled special: ${bundledSpecialLabel(special)}`),
      ].filter(Boolean)
      lines.push(
        `  ${release.part || 'Season'} · ${release.kind} ${release.releaseGroup} (${release.tracker}) · ${files} · ${release.size} bytes · ${torrents}`,
        ...flags.map(flag => `      ${flag}`),
      )
    }
  }
  return lines.join('\n')
}

/** Every case of a fixture replayed, with the listing rules any case breaks. */
export async function fixtureListing(fixture: FixtureCases): Promise<string> {
  const sections: string[] = []
  for (const replay of fixture.cases) {
    const { results, violations } = await replayFixtureCase(fixture, replay)
    sections.push(
      [
        `## ${replay.name}`,
        listingText(results),
        ...(violations.length ? ['Listing rules broken:', ...violations.map(violation => `  ${violation}`)] : []),
      ].join('\n'),
    )
  }
  return `${sections.join('\n\n')}\n`
}
