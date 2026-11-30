import { readFileSync } from 'node:fs'
import { assessSeason, DEFAULT_ASSESSMENT } from '../../server/assessment.js'
import { seadexBest } from '../../server/catalog.js'
import { normalizeResults } from '../../server/result-model.js'
import { seadexSlot, VIDEO_FILE } from '../../server/matching.js'
import type { ResultItem, TrackerMode } from '../../shared/contracts.js'
import type { ChainEntry, JsonObject, LocalFile, LocalItem, LocalSeason } from '../../server/types.js'
import { episodeRangeLabel } from '../../shared/releases.js'
import { releaseForbidden } from '../../shared/download-plan.js'
import { listingViolations } from './listing-invariants.js'

/** One SeaDex entry of a season: its AniList ID, AniList's episode count and, for a multi-series release, its title. */
export interface ReplayPart {
  alid: number
  episodes: number
  title?: string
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

export interface ReplayOptions {
  /** The Sonarr season the entries map to. */
  season: number
  /** The season's parts in order: each SeaDex entry by AniList ID, with its AniList episode count and title. */
  parts: ReplayPart[]
  /**
   * The title's other seasons on AniList, as a scan has them in the title's chain. A release that numbers several
   * seasons in one run is read against the seasons that list it too.
   */
  otherSeasons?: { season: number; parts: ReplayPart[] }[]
  /**
   * Episodes the Sonarr season has under the series' episode order. Defaults to the parts' AniList counts,
   * which is what a series whose episode order agrees with AniList has.
   */
  seasonEpisodes?: number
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
}

/**
 * Runs SeaDex catalog entries, as its API returns them (`items` with `expand.trs`), through the scan's catalog
 * reading and season assessment, for a one-title Sonarr library whose season holds every episode.
 * Returns the season's result as saved results serve it, and the listing rules it breaks.
 */
export async function replayCatalog(
  items: JsonObject[],
  options: ReplayOptions,
): Promise<{ result: ResultItem; violations: string[] }> {
  const best = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
  const anilistTotal = options.parts.reduce((sum, part) => sum + part.episodes, 0)
  const total = options.seasonEpisodes ?? anilistTotal
  const ownFiles = options.ownFiles || []
  const own = [...new Set([...(options.own || []), ...ownFiles])]
  const files: LocalFile[] = ownFiles.flatMap(group => {
    const listed = options.parts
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
  const local: LocalSeason = {
    groups: own,
    size: own.length ? 1 : 0,
    episode_count: total,
    episode_numbers: Array.from({ length: total }, (_, index) => index + 1),
    ...(files.length ? { files } : {}),
  }
  const item: LocalItem = {
    arr: 'Sonarr',
    id: 1,
    title: options.title || 'Replay',
    ...(options.episodeOrder ? { episode_order: options.episodeOrder } : {}),
    seasons: { [options.season]: local },
  }
  const [result] = normalizeResults([
    assessSeason({
      item,
      season: options.season,
      local,
      chain: [
        ...(options.otherSeasons || []).map(other => chainSeason(other.season, other.parts)),
        chainSeason(options.season, options.parts),
      ].sort((left, right) => left.season - right.season),
      best,
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      settings: { ...DEFAULT_ASSESSMENT, ...(options.trackers ? { trackers: options.trackers } : {}) },
    }),
  ])
  return { result, violations: listingViolations(result) }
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
}

/**
 * Runs one SeaDex entry through the scan's assessment as a title whose Sonarr seasons split it, and normalizes and
 * links the split seasons the way saved results are served. Returns every split season's result and the listing rules each breaks.
 */
export async function replaySplitCatalog(
  items: JsonObject[],
  options: SplitReplayOptions,
): Promise<{ results: ResultItem[]; violations: string[] }> {
  const best = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
  const own = options.own || []
  const total = options.seasons.reduce((sum, count) => sum + count, 0)
  const seasons: LocalItem['seasons'] = Object.fromEntries(
    options.seasons.map((count, index) => [
      index + 1,
      {
        groups: own,
        size: own.length ? 1 : 0,
        episode_count: count,
        episode_numbers: Array.from({ length: count }, (_, episode) => episode + 1),
      },
    ]),
  )
  const item: LocalItem = { arr: 'Sonarr', id: 1, title: options.title || 'Replay', seasons }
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
      }),
    ),
  )
  return {
    results,
    violations: results.flatMap(result =>
      listingViolations(result).map(violation => `Season ${result.season}: ${violation}`),
    ),
  }
}

/** One way to replay a fixture: a season and its parts, or the seasons TVDB splits one entry into. */
export type ReplayCase = { name: string } & (
  | ReplayOptions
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

/** Replays one case of a fixture. Returns every season's result and the listing rules they break. */
export async function replayFixtureCase(
  fixture: FixtureCases,
  replay: ReplayCase,
): Promise<{ results: ResultItem[]; violations: string[] }> {
  const items = fixtureItems(fixture)
  if ('split' in replay)
    return replaySplitCatalog(items, {
      ...replay.split,
      ...(replay.own ? { own: replay.own } : {}),
      ...(replay.trackers ? { trackers: replay.trackers } : {}),
      ...(replay.title ? { title: replay.title } : {}),
    })
  const { result, violations } = await replayCatalog(items, replay)
  return { results: [result], violations }
}

/** Replays the case `name` of the fixture `file` in `cases.json`. */
export async function replayCase(file: string, name: string): Promise<{ results: ResultItem[]; violations: string[] }> {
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
