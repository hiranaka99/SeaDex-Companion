#!/usr/bin/env node
// Replays every SeaDex entry a TVDB series holds through the scan's title assessment, against the series' real Sonarr
// seasons, then every entry of a Radarr movie, and reports what reads wrong. It runs the compiled code in dist/, so
// start it with `npm run audit:catalog -- …`, which builds first. See docs/development.md ("Auditing the whole catalog").
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const usage = `Usage: npm run audit:catalog -- [--refresh] [--tvdb <id,id…>] [--show <finding>] [--all]

  --refresh  Download the SeaDex catalog, AniList's metadata, Fribb's list and every TVDB series and Radarr movie
             again (default: reuse the copies in .cache/catalog-audit/, downloading only what is missing)
  --tvdb     Audit only these TVDB series, and no movies
  --show     Print every finding of one kind: violations, unmatched, mismatched, missing, misfit, unlisted, whole; of
             movies, movie-violations, movie-mismatched, movie-inexact, movie-whole, movie-other, movie-small,
             movie-shared, movie-unfound
  --all      Print every listing line that moved since the last run, not only the first 40`

const { values } = parseArgs({
  options: {
    refresh: { type: 'boolean' },
    tvdb: { type: 'string' },
    show: { type: 'string' },
    all: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
})
const FINDINGS = ['violations', 'unmatched', 'mismatched', 'missing', 'misfit', 'unlisted', 'whole']
const MOVIE_FINDINGS = [
  'movie-violations',
  'movie-mismatched',
  'movie-inexact',
  'movie-whole',
  'movie-other',
  'movie-small',
  'movie-shared',
  'movie-unfound',
]
const showsMovies = values.show?.startsWith('movie-')
if (
  values.help ||
  (values.show && !showsMovies && !FINDINGS.includes(values.show)) ||
  (showsMovies && (values.tvdb || !MOVIE_FINDINGS.includes(values.show)))
) {
  console.log(usage)
  process.exit(values.help ? 0 : 2)
}
const only = new Set((values.tvdb || '').split(',').filter(Boolean).map(Number))

const CACHE = new URL('../.cache/catalog-audit/', import.meta.url)
mkdirSync(new URL('tvdb/', CACHE), { recursive: true })
// The app's modules keep their data in DATA_DIR; the audit keeps any of it away from live data.
process.env.DATA_DIR = fileURLToPath(new URL('data/', CACHE))
mkdirSync(process.env.DATA_DIR, { recursive: true })

const { fetchAniList, fetchCatalog, fetchFribb, fetchRadarrMovies, fetchTvdbSeries, searchRadarrMovie } =
  await import('./lib/catalog-sources.mjs')
const { auditMovies, sourceLabel } = await import('./lib/movie-audit.mjs')
const { replayCatalogTitle } = await import('../dist/tests/support/seadex-replay.js')
const { isUnmatched, seasonAnilistIds } = await import('../dist/shared/season-parts.js')
const { seadexBest } = await import('../dist/server/catalog.js')
const { createAniList, firstSeasonMedia, pickAniListSearchResult } = await import('../dist/server/anilist.js')
const { firstSeasonIds } = await import('../dist/server/anime-ids.js')
const { firstSeasonYear, seriesEpisodes } = await import('../dist/server/library.js')
const { numberedEpisodes } = await import('../dist/server/episode-map.js')
const { episodeRangeLabel, CREDITLESS, VIDEO_FILE } = await import('../dist/shared/releases.js')

const progress = message => process.stderr.write(`\r${message.padEnd(60)}`)
const cached = name => new URL(name, CACHE)
const readCached = name => JSON.parse(readFileSync(cached(name), 'utf8'))
const writeCached = (name, value) => writeFileSync(cached(name), JSON.stringify(value))

const fresh = name => !values.refresh && existsSync(cached(name))
async function loadCached(name, download) {
  if (fresh(name)) return readCached(name)
  const value = await download()
  writeCached(name, value)
  return value
}
const items = await loadCached('catalog.json', () => fetchCatalog(progress))
const fribb = await loadCached('fribb.json', fetchFribb)
const media = fresh('anilist.json') ? readCached('anilist.json') : {}
const absent = new Set(fresh('anilist-absent.json') ? readCached('anilist-absent.json') : [])
const knownMedia = Object.keys(media).length
const knownAbsent = absent.size
await fetchAniList(
  items.map(item => Number(item.alID)),
  media,
  absent,
  progress,
)
if (!fresh('anilist.json') || Object.keys(media).length !== knownMedia) writeCached('anilist.json', media)
if (!fresh('anilist-absent.json') || absent.size !== knownAbsent) writeCached('anilist-absent.json', [...absent])

const SEASONAL = new Set(['TV', 'TV_SHORT', 'ONA'])
const listedIds = new Set(items.map(item => Number(item.alID)))
const byTvdb = new Map()
for (const entry of fribb)
  if (entry.anilist_id && entry.tvdb_id && media[entry.anilist_id])
    byTvdb.set(entry.tvdb_id, [...(byTvdb.get(entry.tvdb_id) || []), entry])
const series = [...byTvdb]
  .filter(([id, entries]) => (!only.size || only.has(id)) && entries.some(entry => isListedSeason(entry.anilist_id)))
  .map(([id]) => id)
function isListedSeason(id) {
  return listedIds.has(id) && SEASONAL.has(media[id]?.format)
}

async function fetchEach(wanted, label, download) {
  let fetched = 0
  const waiting = [...wanted]
  await Promise.all(
    [0, 1, 2].map(async () => {
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
        await download(next)
        progress(`${label} ${++fetched}`)
        await new Promise(resolve => setTimeout(resolve, 250))
      }
    }),
  )
}
await fetchEach(
  series.filter(id => values.refresh || !existsSync(cached(`tvdb/${id}.json`))),
  'TVDB series',
  async id => writeCached(`tvdb/${id}.json`, await fetchTvdbSeries(id)),
)
const radarr = only.size ? {} : await loadRadarrMovies()

/** The Radarr movies of each entry SeaDex lists: those of its TMDB IDs in Fribb's list, else the one of its title. */
async function loadRadarrMovies() {
  const held = fresh('radarr.json') ? readCached('radarr.json') : {}
  const tmdbIds = new Map(fribb.map(entry => [entry.anilist_id, entry.themoviedb_id?.movie || []]))
  const missing = [...listedIds].filter(id => media[id] && !held[id])
  const listed = [...new Set(missing.flatMap(id => tmdbIds.get(id) || []))]
  const batches = Array.from({ length: Math.ceil(listed.length / 50) }, (_, at) => listed.slice(at * 50, at * 50 + 50))
  const byId = new Map()
  await fetchEach(batches, 'Radarr movies, batch', async ids => {
    for (const movie of await fetchRadarrMovies(ids)) byId.set(movie.tmdbId, movie)
  })
  for (const id of missing) held[id] = (tmdbIds.get(id) || []).flatMap(tmdbId => byId.get(tmdbId) || [])
  const mayBeMovie = ({ format, episodes }) =>
    format === 'MOVIE' || (episodes === 1 && ['OVA', 'ONA', 'SPECIAL'].includes(format))
  await fetchEach(
    missing.filter(id => !held[id].length && mayBeMovie(media[id])),
    'Radarr movies, title',
    async id => {
      held[id] = await searchRadarrMovie(media[id])
    },
  )
  if (missing.length) writeCached('radarr.json', held)
  return held
}

process.stderr.write(`\r${' '.repeat(60)}\r`)

const catalog = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
const now = Date.now()
const anilistOffline = createAniList({ offlineMedia: media, now: () => now })
const titleOf = id => media[id]?.title?.romaji || media[id]?.title?.english || `#${id}`
const listedFiles = release =>
  release.source_files?.length ? release.source_files : release.torrent_files?.flatMap(torrent => torrent.files) || []
const EXTRAS_FOLDER = /^(?:extras?|specials?|bonus(?:es)?|nc(?:op|ed)?s?|menus?)$/i
const regularVideos = release =>
  listedFiles(release).filter(
    file =>
      VIDEO_FILE.test(file.name) &&
      !CREDITLESS.test(file.name) &&
      !file.name
        .split(/[\\/]/)
        .slice(0, -1)
        .some(folder => EXTRAS_FOLDER.test(folder.trim())),
  )

const seriesIds = firstSeasonIds(fribb)
const findings = Object.fromEntries(FINDINGS.map(kind => [kind, []]))
const counts = { series: 0, seasons: 0, checkedSeasons: 0, agreeing: 0, listed: 0, complete: 0 }
const listing = []
for (const tvdbId of series) {
  const show = readCached(`tvdb/${tvdbId}.json`)
  if (!show) continue
  const mapped = byTvdb.get(tvdbId)
  const seasonal = mapped.filter(entry => SEASONAL.has(media[entry.anilist_id].format))
  const firstYear = firstSeasonYear(seriesEpisodes(show.episodes))
  const byId = firstSeasonMedia(seriesIds.get(tvdbId) ?? [undefined], id => media[id], firstYear)
  const base = SEASONAL.has(byId?.format)
    ? byId
    : pickAniListSearchResult(
        mapped.map(entry => media[entry.anilist_id]),
        show.title,
      )
  if (!base) continue
  const shown = [...new Set(show.episodes.map(episode => episode.seasonNumber))].filter(
    season =>
      season > 0 &&
      show.episodes.some(episode => episode.seasonNumber === season && Date.parse(episode.airDate || '') <= now),
  )
  if (!shown.length) continue
  counts.series++
  const anilist = await anilistOffline.resolveChain(show.title, { overrideId: base.id, requiredSeasons: shown })
  const chain = anilist.map(entry =>
    entry.parts.map(part => ({
      alid: part.id,
      episodes: part.episodeCount,
      year: part.year,
      title: part.title,
      titles: part.titles,
    })),
  )
  const {
    results,
    violations,
    item,
    chain: replayed,
    seasons,
    scopes: titleScope,
  } = replayCatalogTitle(catalog, {
    chain,
    sonarrEpisodes: show.episodes,
    shown,
    trackers: 'private',
    title: show.title,
  })
  const at = `${show.title} (TVDB ${tvdbId})`
  for (const violation of violations) findings.violations.push(`${at} ${violation}`)

  for (const result of results) {
    counts.seasons++
    const got = isUnmatched(result) ? [] : seasonAnilistIds(result)
    listing.push(`${tvdbId} S${result.season} · ${got.length ? `AniList ${got.join(', ')}` : 'no AniList entry'}`)
    const expected = seasonal
      .filter(entry => entry.season?.tvdb === result.season)
      .sort((left, right) => (left.episode_offset?.tvdb || 0) - (right.episode_offset?.tvdb || 0))
      .map(entry => entry.anilist_id)
    const spanning = seasonal.filter(entry => entry.season?.tvdb === undefined).map(entry => entry.anilist_id)
    if (!expected.length || ![...got, ...expected].some(id => listedIds.has(id))) continue
    counts.checkedSeasons++
    if (got.length && (got.join(',') === expected.join(',') || got.every(id => spanning.includes(id)))) {
      counts.agreeing++
      continue
    }
    const describe = list =>
      list.map(
        id => `${id} "${titleOf(id)}" ${media[id]?.episodes ?? '?'}ep${listedIds.has(id) ? '' : ' (not on SeaDex)'}`,
      )
    const sonarr = item.episodes.filter(episode => episode.season === result.season).length
    const context = `${at} season ${result.season} (${sonarr} episodes) · chain ${replayed.map(entry => `${entry.ids.join('+')}=${entry.episodeCount ?? '?'}`).join(' | ')}\n    expected ${describe(expected).join('; ')}`
    if (!got.length) findings.unmatched.push(context)
    else findings.mismatched.push(`${context}\n    got      ${describe(got).join('; ')}`)
  }

  const listedFor = new Map()
  for (const laid of seasons) {
    if (!laid.entry) continue
    const scopes = titleScope.get(laid)
    laid.parts.forEach((part, index) =>
      (catalog.get(part.id)?.releases || []).forEach((candidate, position) => {
        const scope = scopes[index][position]
        const place = `S${laid.season}${part.label ? ` ${part.label}` : ''}`
        const seen = listedFor.get(candidate) || { listed: false, places: [], id: part.id }
        listedFor.set(candidate, { ...seen, listed: seen.listed || Boolean(scope), places: [...seen.places, place] })
        if (!scope) return
        counts.listed++
        const key = `${tvdbId} ${place} ${part.id} ${candidate.releaseGroup} (${candidate.tracker}) ${sourceLabel(candidate)}`
        const release = (videos = regularVideos(candidate)) =>
          `${at} ${place} · AniList ${part.id} "${titleOf(part.id)}" · ${candidate.releaseGroup} (${candidate.tracker}) · ${videos.length} videos, ${episodeRangeLabel(videos.map(file => file.name)) || 'unread episodes'} · ${videos[0]?.name ?? ''}`
        const misfit = scope.release.episode_misfit
        if (misfit) {
          listing.push(`${key} · does not fit: ${JSON.stringify(misfit)}`)
          findings.misfit.push(`${release()}\n    ${JSON.stringify(misfit)}`)
          return
        }
        const taken = scope.scope
        if (!taken.missing_episodes) {
          listing.push(`${key} · taken whole, ${taken.file_count} videos`)
          const readable = numberedEpisodes(listedFiles(candidate)).some(({ episode }) => episode.season !== 0)
          const videos = regularVideos(candidate)
          if (readable || videos.length !== part.anchor.episodes.length) findings.whole.push(release(videos))
          return
        }
        const names = taken.selected_files || listedFiles(candidate).map(file => file.name)
        const missing = taken.missing_episodes
        listing.push(
          `${key} · ${taken.file_count}/${part.anchor.episodes.length} episodes · ${taken.selected_files ? `${names.length} files` : 'every file'} · ${episodeRangeLabel(names) || 'unread episodes'}${missing.length ? ` · missing ${missing.join(',')}` : ''}${(taken.bundled_specials || []).map(bundled => ` · S00E${bundled.special.episode}`).join('')}`,
        )
        if (missing.length)
          findings.missing.push(
            `${release()}\n    missing episodes ${missing.join(', ')} of ${part.anchor.episodes.length}`,
          )
        else counts.complete++
      }),
    )
  }
  for (const [candidate, { listed, places, id }] of listedFor)
    if (!listed && regularVideos(candidate).length)
      findings.unlisted.push(
        `${at} AniList ${id} "${titleOf(id)}" · ${candidate.releaseGroup} (${candidate.tracker}), on ${places.join(', ')} · ${episodeRangeLabel(regularVideos(candidate).map(file => file.name)) || 'unread episodes'}`,
      )
}

if (values.show && !showsMovies) {
  for (const finding of findings[values.show]) console.log(finding)
  console.log()
}
const total = kind => `${findings[kind].length}`.padStart(5)
console.log(`${counts.series} TVDB series, ${counts.seasons} seasons shown, ${counts.listed} releases listed`)
console.log(
  `Season matches agreeing with Fribb's list: ${counts.agreeing} of ${counts.checkedSeasons} (the list is community-kept: read a disagreement as a lead)`,
)
console.log(`${total('violations')} listing rules broken`)
console.log(`${total('unmatched')} seasons Fribb's list matches that the scan leaves unmatched`)
console.log(`${total('mismatched')} seasons matched to other AniList entries than Fribb's list`)
console.log(`${total('missing')} listed releases missing episodes of their part (${counts.complete} hold every one)`)
console.log(`${total('misfit')} listed releases that do not fit the episode order`)
console.log(`${total('unlisted')} releases with episodes that no season of their title lists`)
console.log(`${total('whole')} releases taken whole although their episodes can be read`)

reportListing('listing', listing)
if (findings.violations.length) process.exitCode = 1

if (!only.size) {
  const movies = await auditMovies({ radarr, media, catalog, anilist: anilistOffline, now, kinds: MOVIE_FINDINGS })
  console.log()
  if (showsMovies) {
    for (const finding of movies.findings[values.show]) console.log(finding)
    console.log()
  }
  for (const line of movies.summary) console.log(line)
  reportListing('movies', movies.listing)
  if (movies.findings['movie-violations'].length) process.exitCode = 1
}

function reportListing(name, lines) {
  const text = `${lines.sort().join('\n')}\n`
  const last = cached(`${name}.txt`)
  const previous = existsSync(last) ? readFileSync(last, 'utf8') : null
  if (previous !== null && !only.size) renameSync(last, cached(`${name}.previous.txt`))
  writeFileSync(only.size ? cached(`${name}.partial.txt`) : last, text)
  if (previous !== null && !only.size) {
    const current = new Set(text.split('\n'))
    const before = new Set(previous.split('\n'))
    const moved = [
      ...[...before].filter(line => line && !current.has(line)).map(line => `- ${line}`),
      ...[...current].filter(line => line && !before.has(line)).map(line => `+ ${line}`),
    ].sort((left, right) => left.slice(2).localeCompare(right.slice(2)))
    console.log(`\n${moved.length} listing lines moved since the last run (.cache/catalog-audit/${name}.previous.txt)`)
    for (const line of values.all ? moved : moved.slice(0, 40)) console.log(`  ${line}`)
    if (!values.all && moved.length > 40) console.log(`  … ${moved.length - 40} more (--all)`)
  } else console.log(`\nListing written to .cache/catalog-audit/${name}${only.size ? '.partial' : ''}.txt`)
}
