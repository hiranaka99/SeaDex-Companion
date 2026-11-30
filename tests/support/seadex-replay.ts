import { readFileSync } from 'node:fs'
import { assessSeason, DEFAULT_ASSESSMENT, type SeasonAssessment } from '../../server/assessment.js'
import { seadexBest } from '../../server/catalog.js'
import { seriesEpisodes } from '../../server/library.js'
import { normalizeResults } from '../../server/result-model.js'
import { seadexSlot, VIDEO_FILE } from '../../server/matching.js'
import type { ResultItem, TrackerMode } from '../../shared/contracts.js'
import type { ChainEntry, JsonObject, LocalFile, LocalItem, LocalSeason, SonarrEpisode } from '../../server/types.js'
import { episodeRangeLabel } from '../../shared/releases.js'
import { releaseForbidden } from '../../shared/download-plan.js'
import { listingViolations } from './listing-invariants.js'

/** One SeaDex entry of a season: its AniList ID, AniList's episode count and, for a multi-series release, its title. */
export interface ReplayPart {
  alid: number
  episodes: number
  title?: string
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
    episodeCount: parts.reduce((sum, part) => sum + part.episodes, 0),
    parts: parts.map(part => ({
      id: part.alid,
      episodeCount: part.episodes,
      ...(part.title ? { title: part.title } : {}),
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
      count = (season.parts || []).reduce((sum, part) => sum + part.episodes, 0)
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

/** A Sonarr season of the library item that holds every one of its episodes. */
function heldSeason(episodes: SonarrEpisode[], season: number, own: string[], files?: LocalFile[]): LocalSeason {
  const numbers = episodes.filter(episode => episode.season === season).map(episode => episode.episode)
  return {
    groups: own,
    size: own.length ? 1 : 0,
    episode_count: numbers.length,
    episode_numbers: numbers,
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
  /** Release groups the library holds for every episode of the season, known by name. */
  own?: string[]
  /**
   * Release groups whose listed files the library holds byte for byte: the group's first listed release of the
   * season, its video files on the season's episodes in file-name order, one file per episode.
   */
  ownFiles?: string[]
  trackers?: TrackerMode
  title?: string
  /** Receives each listed release through today's season scope and the episode map's (`SeasonAssessment`). */
  compareScopes?: SeasonAssessment['compareScopes']
}

/**
 * Runs SeaDex catalog entries, as its API returns them (`items` with `expand.trs`), through the scan's catalog
 * reading and season assessment, for a one-title Sonarr library whose season holds every episode. The library item
 * has the series' Sonarr episodes, of every season given, and shows the replayed season.
 * Returns the season's result as saved results serve it, the listing rules it breaks, the library item, and the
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
  const files: LocalFile[] = ownFiles.flatMap(group => {
    const listed = parts
      .flatMap(part => {
        const entry = best.get(part.alid)
        return (entry && seadexSlot(entry, options.season)?.candidates) || []
      })
      .find(candidate => candidate.releaseGroup.trim().toLowerCase() === group.trim().toLowerCase())
    const videos = (listed?.source_files || [])
      .filter(file => VIDEO_FILE.test(file.name))
      .sort((left, right) => left.name.localeCompare(right.name))
    return videos.slice(0, total).map((file, index) => ({ size: file.length, episodes: [index + 1], group }))
  })
  const local = heldSeason(episodes, options.season, own, files)
  const item: LocalItem = {
    arr: 'Sonarr',
    id: 1,
    title: options.title || 'Replay',
    ...(options.episodeOrder ? { episode_order: options.episodeOrder } : {}),
    episodes,
    seasons: { [options.season]: local },
  }
  const [result] = normalizeResults([
    assessSeason({
      item,
      season: options.season,
      local,
      chain: options.seasons
        .flatMap(season => (season.parts?.length ? [chainSeason(season.season, season.parts)] : []))
        .sort((left, right) => left.season - right.season),
      best,
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      settings: { ...DEFAULT_ASSESSMENT, ...(options.trackers ? { trackers: options.trackers } : {}) },
      ...(options.compareScopes ? { compareScopes: options.compareScopes } : {}),
    }),
  ])
  return { result, violations: listingViolations(result), item, assumed }
}

export interface SplitReplayOptions {
  /** The one SeaDex entry TVDB splits into several Sonarr seasons. */
  alid: number
  /** Episode count of each split season, from season 1 on; together they make the entry's episode count. */
  seasons: number[]
  /** Release groups the library holds in every split season. */
  own?: string[]
  trackers?: TrackerMode
  title?: string
  compareScopes?: SeasonAssessment['compareScopes']
}

/**
 * Runs one SeaDex entry through the scan's assessment as a title whose Sonarr seasons split it, and normalizes and
 * links the split seasons the way saved results are served. The split seasons are the title's Sonarr seasons, their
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
  const results = normalizeResults(
    options.seasons.map((_, index) =>
      assessSeason({
        item,
        season: index + 1,
        local: seasons[index + 1],
        chain,
        best,
        libraryKey: 'Sonarr:item1',
        arrUrl: null,
        settings: { ...DEFAULT_ASSESSMENT, ...(options.trackers ? { trackers: options.trackers } : {}) },
        ...(options.compareScopes ? { compareScopes: options.compareScopes } : {}),
      }),
    ),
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
 * One way to replay a fixture: a season and the title's Sonarr seasons, or the seasons TVDB splits one entry into.
 * `sonarrEpisodes` names a saved Sonarr episode list under `tests/fixtures/sonarr/`.
 */
export type ReplayCase = { name: string } & (
  | (Omit<ReplayOptions, 'sonarrEpisodes'> & { sonarrEpisodes?: string })
  | { split: Pick<SplitReplayOptions, 'alid' | 'seasons'>; own?: string[]; trackers?: TrackerMode; title?: string }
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
 * whose episode count the case leaves to AniList's. `compareScopes` receives each listed release through today's
 * season scope and the episode map's.
 */
export async function replayFixtureCase(
  fixture: FixtureCases,
  replay: ReplayCase,
  compareScopes?: SeasonAssessment['compareScopes'],
): Promise<{ results: ResultItem[]; violations: string[]; assumed: number[] }> {
  const items = fixtureItems(fixture)
  if ('split' in replay) {
    const { results, violations } = await replaySplitCatalog(items, {
      ...replay.split,
      ...(replay.own ? { own: replay.own } : {}),
      ...(replay.trackers ? { trackers: replay.trackers } : {}),
      ...(replay.title ? { title: replay.title } : {}),
      ...(compareScopes ? { compareScopes } : {}),
    })
    return { results, violations, assumed: [] }
  }
  const { sonarrEpisodes, ...options } = replay
  const { result, violations, assumed } = await replayCatalog(items, {
    ...options,
    ...(sonarrEpisodes ? { sonarrEpisodes: sonarrEpisodeList(sonarrEpisodes) } : {}),
    ...(compareScopes ? { compareScopes } : {}),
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
 * The listing of replayed results, one line per season and per release, as `<fixture>.listing.txt` records it:
 * status and best group, unavailable parts, and each release's kind, files, size, torrents, target, exclusion,
 * proven files and whole release.
 */
export function listingText(results: ResultItem[]): string {
  const lines: string[] = []
  for (const result of results) {
    lines.push(
      `Season ${result.season}: ${result.status} · best ${result.best_group ?? 'none'} · ${result.best_size} bytes`,
    )
    for (const part of result.unavailable_parts || []) lines.push(`  ${part.label}: ${part.reason}`)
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
        release.files_match && 'files match',
        release.excluded_by && `excluded (${release.excluded_kind || 'preferences'}): ${release.excluded_by}`,
        release.whole_release && `whole release: seasons ${release.whole_release.seasons.join(', ')}`,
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
