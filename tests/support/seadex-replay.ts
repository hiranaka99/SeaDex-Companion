import { readFileSync } from 'node:fs'
import { assessTitle, assessTitleWithScopes } from '../../server/assessment.js'
import { seadexBest } from '../../server/catalog.js'
import { seriesEpisodes } from '../../server/library.js'
import type { PartOutcome, ResultItem, TrackerMode } from '../../shared/contracts.js'
import type {
  ChainEntry,
  JsonObject,
  LocalFile,
  LocalItem,
  LocalSeason,
  ReleaseCandidate,
  ReleasePreferences,
  SonarrEpisode,
} from '../../server/types.js'
import { VIDEO_FILE, bundledSpecialLabel, episodeRangeLabel } from '../../shared/releases.js'
import { releaseForbidden } from '../../shared/download-plan.js'
import { groupKey, seasonParts, unavailableParts } from '../../shared/season-parts.js'
import { linkSplitSeasons } from '../../shared/split-season.js'
import { DEFAULT_ASSESSMENT } from './assessment.js'
import { listingViolations } from './listing-invariants.js'

export interface ReplayPart {
  alid: number
  episodes: number | null
  year?: number
  title?: string
  titles?: string[]
}

export interface ReplaySpecial {
  episode?: number
  title?: string
  air_date?: string
}

export interface ReplaySeason {
  season: number
  episodes?: number
  specials?: ReplaySpecial[]
  parts?: ReplayPart[]
}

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
      ...(part.year ? { year: part.year } : {}),
      titles: part.titles ?? (part.title ? [part.title] : []),
    })),
  }
}

interface ReplayLibrary {
  episodes: SonarrEpisode[]
  assumed: number[]
}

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
  return { episodes: seriesEpisodes(listed), assumed }
}

function heldSeason(
  episodes: SonarrEpisode[],
  season: number,
  own: string[],
  { files, before = 0 }: { files?: LocalFile[]; before?: number } = {},
): LocalSeason {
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
      if (!match || (before + episode >= Number(match[2]) && before + episode <= Number(match[3])))
        holding.episodes.add(episode)
    held.set(key, holding)
  }
  const groups = [...held.values()].filter(({ episodes }) => episodes.size > 0)
  return {
    groups: groups.map(({ group }) => group),
    size: groups.length ? 1 : 0,
    ...(ranged
      ? { groups_by_episode: Object.fromEntries(groups.map(({ group, episodes }) => [group, [...episodes]])) }
      : {}),
    ...(files?.length ? { files } : {}),
  }
}

export interface ReplayOptions {
  season: number
  seasons: ReplaySeason[]
  sonarrEpisodes?: JsonObject[]
  episodeOrder?: string
  own?: string[]
  ownFiles?: string[]
  trackers?: TrackerMode
  title?: string
}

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
    const local = heldSeason(episodes, options.season, own, { files })
    const item: LocalItem = {
      arr: 'Sonarr',
      id: 1,
      title: options.title || 'Replay',
      ...(options.episodeOrder ? { episode_order: options.episodeOrder } : {}),
      episodes,
      seasons: { [options.season]: local },
    }
    const [result] = linkSplitSeasons(
      assessTitle({
        item,
        chain,
        catalog: best,
        libraryKey: 'Sonarr:item1',
        arrUrl: null,
        settings: { ...DEFAULT_ASSESSMENT, ...(options.trackers ? { trackers: options.trackers } : {}) },
        groupId: chain[0].id,
      }),
    )
    return { result, item }
  }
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
  chain: ReplayPart[][]
  sonarrEpisodes: JsonObject[]
  shown?: number[]
  now?: string
  episodeOrder?: string
  own?: string[]
  trackers?: TrackerMode
  title?: string
}

export async function replayTitle(
  items: JsonObject[],
  options: TitleReplayOptions,
): Promise<ReturnType<typeof replayCatalogTitle>> {
  const best = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
  return replayCatalogTitle(best, options)
}

export function replayCatalogTitle(best: Awaited<ReturnType<typeof seadexBest>>, options: TitleReplayOptions) {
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
  const assessed = assessTitleWithScopes({
    item,
    chain,
    catalog: best,
    libraryKey: 'Sonarr:item1',
    arrUrl: null,
    settings: { ...DEFAULT_ASSESSMENT, ...(options.trackers ? { trackers: options.trackers } : {}) },
    groupId: chain[0].id,
  })
  const results = linkSplitSeasons(assessed.results)
  return {
    seasons: assessed.seasons,
    scopes: assessed.scopes,
    results,
    violations: results.flatMap(result =>
      listingViolations(result).map(violation => `Season ${result.season}: ${violation}`),
    ),
    item,
    chain,
  }
}

export interface SplitReplayOptions {
  alid: number
  seasons: number[]
  own?: string[]
  trackers?: TrackerMode
  title?: string
  preferences?: Partial<ReleasePreferences>
}

export async function replaySplitCatalog(
  items: JsonObject[],
  options: SplitReplayOptions,
): Promise<{ results: ResultItem[]; violations: string[]; item: LocalItem }> {
  const best = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
  const own = options.own || []
  const total = options.seasons.reduce((sum, count) => sum + count, 0)
  const { episodes } = replayEpisodes(options.seasons.map((count, index) => ({ season: index + 1, episodes: count })))
  const seasons: LocalItem['seasons'] = Object.fromEntries(
    options.seasons.map((_, index) => {
      const before = options.seasons.slice(0, index).reduce((sum, count) => sum + count, 0)
      return [index + 1, heldSeason(episodes, index + 1, own, { before })]
    }),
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
  const results = linkSplitSeasons(
    assessTitle({
      item,
      chain,
      catalog: best,
      libraryKey: 'Sonarr:item1',
      arrUrl: null,
      groupId: options.alid,
      settings: {
        ...DEFAULT_ASSESSMENT,
        ...(options.trackers ? { trackers: options.trackers } : {}),
        preferences: { ...DEFAULT_ASSESSMENT.preferences, ...options.preferences },
      },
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

export interface MovieReplayOptions {
  movie: { alid: number; titles?: string[] }
  ownFile?: string
  trackers?: TrackerMode
}

function heldMovie(releases: ReleaseCandidate[], ownFile: string | undefined): LocalSeason {
  if (!ownFile) return { groups: [], size: 0 }
  for (const { releaseGroup, source_files: files = [] } of releases) {
    const size = files.find(file => file.name === ownFile)?.length
    if (size) return { groups: [releaseGroup], size, files: [{ size, episodes: [], group: releaseGroup }] }
  }
  throw new Error(`No release of the movie lists the file "${ownFile}"`)
}

export async function replayMovie(
  items: JsonObject[],
  options: MovieReplayOptions,
): Promise<{ result: ResultItem; violations: string[]; item: LocalItem }> {
  const best = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
  const { result, violations, item } = replayCatalogMovie(best, options)
  return { result, violations, item }
}

export function replayCatalogMovie(
  best: Awaited<ReturnType<typeof seadexBest>>,
  { movie: { alid, titles = [] }, ownFile, trackers }: MovieReplayOptions,
) {
  const item: LocalItem = {
    arr: 'Radarr',
    id: 1,
    title: titles[0] || 'Replay',
    seasons: { 0: heldMovie(best.get(alid)?.releases || [], ownFile) },
  }
  const assessed = assessTitleWithScopes({
    item,
    chain: [chainSeason(1, [{ alid, episodes: 1, title: titles[0], titles }])],
    catalog: best,
    libraryKey: 'Radarr:item1',
    arrUrl: null,
    settings: { ...DEFAULT_ASSESSMENT, ...(trackers ? { trackers } : {}) },
    groupId: alid,
  })
  const [result] = linkSplitSeasons(assessed.results)
  const [[candidates]] = assessed.scopes.values()
  return { result, violations: listingViolations(result), item, candidates }
}

export type ReplayCase = { name: string } & (
  | (Omit<ReplayOptions, 'sonarrEpisodes'> & { sonarrEpisodes?: string })
  | MovieReplayOptions
  | ({ split: Pick<SplitReplayOptions, 'alid' | 'seasons'> } & Omit<SplitReplayOptions, 'alid' | 'seasons'>)
  | (Omit<TitleReplayOptions, 'sonarrEpisodes'> & { sonarrEpisodes: string })
)

export interface FixtureCases {
  fixture: string
  fetched: string
  about: string
  copies?: { alid: number; from: number }[]
  cases: ReplayCase[]
}

export const SEADEX_FIXTURES = new URL('../../../tests/fixtures/seadex/', import.meta.url)
export const SONARR_FIXTURES = new URL('../../../tests/fixtures/sonarr/', import.meta.url)

export function seadexCases(): FixtureCases[] {
  return JSON.parse(readFileSync(new URL('cases.json', SEADEX_FIXTURES), 'utf8')) as FixtureCases[]
}

export function fixtureItems(fixture: FixtureCases): JsonObject[] {
  const items = JSON.parse(readFileSync(new URL(fixture.fixture, SEADEX_FIXTURES), 'utf8')).items as JsonObject[]
  const copies = (fixture.copies || []).map(copy => ({
    ...items.find(item => Number(item.alID) === copy.from),
    alID: copy.alid,
  }))
  return [...items, ...copies]
}

export function sonarrEpisodeList(file: string): JsonObject[] {
  const saved: unknown = JSON.parse(readFileSync(new URL(file, SONARR_FIXTURES), 'utf8'))
  if (!Array.isArray(saved)) throw new Error(`${file} holds no list of Sonarr episodes`)
  return saved as JsonObject[]
}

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
      ...(replay.preferences ? { preferences: replay.preferences } : {}),
    })
    return { results, violations, assumed: [] }
  }
  if ('movie' in replay) {
    const { result, violations } = await replayMovie(items, replay)
    return { results: [result], violations, assumed: [] }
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

export async function replayCase(
  file: string,
  name: string,
): Promise<{ results: ResultItem[]; violations: string[]; assumed: number[] }> {
  const fixture = seadexCases().find(candidate => candidate.fixture === file)
  const replay = fixture?.cases.find(candidate => candidate.name === name)
  if (!fixture || !replay) throw new Error(`cases.json has no case "${name}" of ${file}`)
  return replayFixtureCase(fixture, replay)
}

export const unnamedPart = (result: ResultItem) => (result.arr === 'Radarr' ? 'Movie' : 'Season')

export const resultHeading = (result: ResultItem) => (result.arr === 'Radarr' ? 'Movie' : `Season ${result.season}`)

export const quotedNames = (names: readonly string[]) => names.map(name => `"${name}"`).join(' + ')

const OUTCOME_REASONS: Record<Exclude<PartOutcome, 'listed'>, string> = {
  not_listed: 'Not listed on SeaDex',
  no_releases: 'No releases available on SeaDex',
  none_in_scope: 'No release candidates available',
  private_only: 'No release on a public tracker',
  outside_preferences: 'No listed release fits your release preferences',
}

export function partListing(result: ResultItem): string[] {
  const reason = (outcome: Exclude<PartOutcome, 'listed'>) =>
    OUTCOME_REASONS[outcome === 'none_in_scope' && result.split_seasons?.length ? 'no_releases' : outcome]
  return [
    ...unavailableParts(result).map(part => `  ${part.name}: ${reason(part.outcome)}`),
    ...seasonParts(result)
      .filter(part => part.settled)
      .map(part => `  ${part.key || unnamedPart(result)}: settled`),
  ]
}

export function listingText(results: ResultItem[]): string {
  const lines: string[] = []
  for (const result of results) {
    lines.push(
      `${resultHeading(result)}: ${result.status} · best ${result.best_group ?? 'none'} · ${result.best_size} bytes`,
    )
    lines.push(...partListing(result))
    for (const release of result.releases) {
      const selected = release.selected_files || []
      const files = releaseForbidden(release)
        ? 'never downloaded'
        : result.arr === 'Radarr' && selected.length
          ? quotedNames(selected)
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
        `  ${release.part || unnamedPart(result)} · ${release.kind} ${release.releaseGroup} (${release.tracker}) · ${files} · ${release.size} bytes · ${torrents}`,
        ...flags.map(flag => `      ${flag}`),
      )
    }
  }
  return lines.join('\n')
}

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
