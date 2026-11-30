#!/usr/bin/env node
// Replays every SeaDex entry a TVDB series holds through the scan's title assessment, against the series' real Sonarr
// seasons, and reports what reads wrong. It runs the compiled code in dist/, so start it with
// `npm run audit:catalog -- …`, which builds first. See docs/development.md ("Auditing the whole catalog").
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const usage = `Usage: npm run audit:catalog -- [--refresh] [--tvdb <id,id…>] [--show <finding>] [--all]

  --refresh  Download the SeaDex catalog, AniList's metadata, Fribb's list and every TVDB series again (default: reuse
             the copies in .cache/catalog-audit/, downloading only what is missing)
  --tvdb     Audit only these TVDB series
  --show     Print every finding of one kind: violations, unmatched, mismatched, missing, misfit, unlisted, whole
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
if (values.help || (values.show && !FINDINGS.includes(values.show))) {
  console.log(usage)
  process.exit(values.help ? 0 : 2)
}
const only = new Set((values.tvdb || '').split(',').filter(Boolean).map(Number))

const CACHE = new URL('../.cache/catalog-audit/', import.meta.url)
mkdirSync(new URL('tvdb/', CACHE), { recursive: true })
// The app's modules keep their data in DATA_DIR; the audit keeps any of it away from live data.
process.env.DATA_DIR = fileURLToPath(new URL('data/', CACHE))
mkdirSync(process.env.DATA_DIR, { recursive: true })

const { fetchAniList, fetchCatalog, fetchFribb, fetchTvdbSeries } = await import('./lib/catalog-sources.mjs')
const { replayTitle } = await import('../dist/tests/support/seadex-replay.js')
const { seadexBest } = await import('../dist/server/catalog.js')
const { anilistChain, pickAniListSearchResult } = await import('../dist/server/anilist.js')
const { layoutSeasons } = await import('../dist/server/season-layout.js')
const { mappedSeasonScopes, sameSource } = await import('../dist/server/season-scope.js')
const { numberedEpisodes } = await import('../dist/server/episode-map.js')
const { episodeRangeLabel, CREDITLESS, VIDEO_FILE } = await import('../dist/shared/releases.js')

const progress = message => process.stderr.write(`\r${message.padEnd(60)}`)
const cached = name => new URL(name, CACHE)
const readCached = name => JSON.parse(readFileSync(cached(name), 'utf8'))
const writeCached = (name, value) => writeFileSync(cached(name), JSON.stringify(value))

// The sources, downloaded once and kept until --refresh.
const fresh = name => !values.refresh && existsSync(cached(name))
const items = fresh('catalog.json') ? readCached('catalog.json') : await fetchCatalog(progress)
writeCached('catalog.json', items)
const fribb = fresh('fribb.json') ? readCached('fribb.json') : await fetchFribb()
writeCached('fribb.json', fribb)
const media = fresh('anilist.json') ? readCached('anilist.json') : {}
const absent = new Set(fresh('anilist-absent.json') ? readCached('anilist-absent.json') : [])
await fetchAniList(
  items.map(item => Number(item.alID)),
  media,
  absent,
  progress,
)
writeCached('anilist.json', media)
writeCached('anilist-absent.json', [...absent])

const SEASONAL = new Set(['TV', 'TV_SHORT', 'ONA'])
const listedIds = new Set(items.map(item => Number(item.alID)))
const byTvdb = new Map()
for (const entry of fribb)
  if (entry.anilist_id && entry.tvdb_id && media[entry.anilist_id])
    byTvdb.set(entry.tvdb_id, [...(byTvdb.get(entry.tvdb_id) || []), entry])
// The series with a seasonal entry SeaDex lists.
const series = [...byTvdb]
  .filter(([id, entries]) => (!only.size || only.has(id)) && entries.some(entry => isListedSeason(entry.anilist_id)))
  .map(([id]) => id)
function isListedSeason(id) {
  return listedIds.has(id) && SEASONAL.has(media[id]?.format)
}
const missingSeries = series.filter(id => values.refresh || !existsSync(cached(`tvdb/${id}.json`)))
let fetched = 0
await Promise.all(
  [0, 1, 2].map(async () => {
    for (let id = missingSeries.shift(); id !== undefined; id = missingSeries.shift()) {
      writeCached(`tvdb/${id}.json`, await fetchTvdbSeries(id))
      progress(`TVDB series ${++fetched}`)
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }),
)
process.stderr.write(`\r${' '.repeat(60)}\r`)

const catalog = await seadexBest({ loadPage: async () => ({ items, totalPages: 1 }) })
const now = Date.now()
const cache = Object.fromEntries(
  Object.entries(media).map(([id, entry]) => [`media:v1:${id}`, { media: entry, fetched_at: now }]),
)
const offline = {
  batch: async (_query, { ids }) => ids.flatMap(id => (media[id] ? [media[id]] : [])),
  persist: () => {},
  now: () => now,
}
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

const findings = Object.fromEntries(FINDINGS.map(kind => [kind, []]))
const counts = { series: 0, seasons: 0, checkedSeasons: 0, agreeing: 0, listed: 0, complete: 0 }
const listing = []
for (const tvdbId of series) {
  const show = readCached(`tvdb/${tvdbId}.json`)
  if (!show) continue
  const mapped = byTvdb.get(tvdbId)
  const seasonal = mapped.filter(entry => SEASONAL.has(media[entry.anilist_id].format))
  // The entry a title look-up finds, as the scan picks it.
  const base = pickAniListSearchResult(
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
  const anilist = await anilistChain(show.title, cache, offline, base.id, { requiredSeasons: shown })
  const chain = anilist.map(entry =>
    entry.parts.map(part => ({ alid: part.id, episodes: part.episodeCount, title: part.title, titles: part.titles })),
  )
  const ids = new Set(anilist.flatMap(entry => entry.ids))
  const {
    results,
    violations,
    item,
    chain: replayed,
  } = await replayTitle(
    items.filter(entry => ids.has(Number(entry.alID))),
    { chain, sonarrEpisodes: show.episodes, shown, trackers: 'private', title: show.title },
  )
  const at = `${show.title} (TVDB ${tvdbId})`
  for (const violation of violations) findings.violations.push(`${at} ${violation}`)

  // Each season's AniList entries, against Fribb's list where it says which entries a season holds.
  for (const result of results) {
    counts.seasons++
    const got = result.match_status === 'unmatched' ? [] : result.anilist_ids || []
    listing.push(`${tvdbId} S${result.season} · ${got.length ? `AniList ${got.join(', ')}` : 'no AniList entry'}`)
    const expected = seasonal
      .filter(entry => entry.season?.tvdb === result.season)
      .sort((left, right) => (left.episode_offset?.tvdb || 0) - (right.episode_offset?.tvdb || 0))
      .map(entry => entry.anilist_id)
    // An entry Fribb gives no TVDB season spans the series, as a split season's does.
    const spanning = seasonal.filter(entry => entry.season?.tvdb === undefined).map(entry => entry.anilist_id)
    if (!expected.length || ![...got, ...expected].some(id => listedIds.has(id))) continue
    counts.checkedSeasons++
    const describe = list =>
      list.map(
        id => `${id} "${titleOf(id)}" ${media[id]?.episodes ?? '?'}ep${listedIds.has(id) ? '' : ' (not on SeaDex)'}`,
      )
    const sonarr = item.episodes.filter(episode => episode.season === result.season).length
    const context = `${at} season ${result.season} (${sonarr} episodes) · chain ${replayed.map(entry => `${entry.ids.join('+')}=${entry.episodeCount ?? '?'}`).join(' | ')}\n    expected ${describe(expected).join('; ')}`
    if (!got.length) findings.unmatched.push(context)
    else if (got.join(',') !== expected.join(',') && !got.every(id => spanning.includes(id)))
      findings.mismatched.push(`${context}\n    got      ${describe(got).join('; ')}`)
    else counts.agreeing++
  }

  // What each part takes of each release its entry lists, read as the assessment reads it.
  const layout = layoutSeasons({ item, chain: replayed })
  const listedFor = new Map()
  for (const laid of layout.seasons) {
    if (!laid.entry) continue
    const split = (laid.split?.seasons || []).filter(other => other !== laid.season)
    const parts = laid.parts.map(part => ({
      anchor: part.anchor,
      titles: part.titles,
      anilistEpisodes: part.anilistEpisodes,
      candidates: catalog.get(part.id)?.releases || [],
    }))
    const scopes = mappedSeasonScopes({
      episodes: layout.episodes,
      parts,
      alsoListedFor: release => [
        ...split,
        ...laid.otherSeasons.flatMap(other =>
          other.ids.some(id => (catalog.get(id)?.releases || []).some(found => sameSource(found, release)))
            ? [other.season]
            : [],
        ),
      ],
    })
    laid.parts.forEach((part, index) =>
      parts[index].candidates.forEach((candidate, position) => {
        const scope = scopes[index][position]
        const place = `S${laid.season}${part.label ? ` ${part.label}` : ''}`
        const seen = listedFor.get(candidate) || { listed: false, places: [], id: part.id }
        listedFor.set(candidate, { ...seen, listed: seen.listed || Boolean(scope), places: [...seen.places, place] })
        if (!scope) return
        counts.listed++
        // A torrent by its info hash, a private-tracker copy by its file list.
        const hash = candidate.info_hashes.find(found => /^[0-9a-f]{40}$/i.test(found))
        const source = hash?.slice(0, 8) || candidate.private_sources?.[0]?.id.slice(6, 14) || ''
        const key = `${tvdbId} ${place} ${part.id} ${candidate.releaseGroup} (${candidate.tracker}) ${source}`
        const videos = regularVideos(candidate)
        const release = `${at} ${place} · AniList ${part.id} "${titleOf(part.id)}" · ${candidate.releaseGroup} (${candidate.tracker}) · ${videos.length} videos, ${episodeRangeLabel(videos.map(file => file.name)) || 'unread episodes'} · ${videos[0]?.name ?? ''}`
        if (scope.episode_misfit) {
          listing.push(`${key} · does not fit: ${JSON.stringify(scope.episode_misfit)}`)
          findings.misfit.push(`${release}\n    ${JSON.stringify(scope.episode_misfit)}`)
          return
        }
        const taken = scope.season_scope
        if (!taken.missing_episodes) {
          listing.push(`${key} · taken whole, ${taken.file_count} videos`)
          const readable = numberedEpisodes(listedFiles(candidate)).some(({ episode }) => episode.season !== 0)
          if (readable || videos.length !== part.anchor.episodes.length) findings.whole.push(release)
          return
        }
        const names = taken.selected_files || listedFiles(candidate).map(file => file.name)
        const missing = taken.missing_episodes
        listing.push(
          `${key} · ${taken.file_count}/${part.anchor.episodes.length} episodes · ${taken.selected_files ? `${names.length} files` : 'every file'} · ${episodeRangeLabel(names) || 'unread episodes'}${missing.length ? ` · missing ${missing.join(',')}` : ''}${(taken.bundled_specials || []).map(bundled => ` · S00E${bundled.special.episode}`).join('')}`,
        )
        if (missing.length)
          findings.missing.push(
            `${release}\n    missing episodes ${missing.join(', ')} of ${part.anchor.episodes.length}`,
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

if (values.show) {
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

// The listing, and what moved since the last run.
const text = `${listing.sort().join('\n')}\n`
const last = cached('listing.txt')
const previous = existsSync(last) ? readFileSync(last, 'utf8') : null
if (previous !== null && !only.size) renameSync(last, cached('listing.previous.txt'))
writeFileSync(only.size ? cached('listing.partial.txt') : last, text)
if (previous !== null && !only.size) {
  const lines = new Set(text.split('\n'))
  const before = new Set(previous.split('\n'))
  const moved = [
    ...[...before].filter(line => line && !lines.has(line)).map(line => `- ${line}`),
    ...[...lines].filter(line => line && !before.has(line)).map(line => `+ ${line}`),
  ].sort((left, right) => left.slice(2).localeCompare(right.slice(2)))
  console.log(`\n${moved.length} listing lines moved since the last run (.cache/catalog-audit/listing.previous.txt)`)
  for (const line of values.all ? moved : moved.slice(0, 40)) console.log(`  ${line}`)
  if (!values.all && moved.length > 40) console.log(`  … ${moved.length - 40} more (--all)`)
} else console.log(`\nListing written to .cache/catalog-audit/${only.size ? 'listing.partial.txt' : 'listing.txt'}`)
if (findings.violations.length) process.exitCode = 1
