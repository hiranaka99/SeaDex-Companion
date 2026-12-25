#!/usr/bin/env node
// Replays SeaDex catalog entries through the scan's title assessment and prints each part's listing.
// It runs the compiled code in dist/, so start it with `npm run replay:seadex -- …`, which builds first.
// See docs/development.md ("Replaying SeaDex entries").
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

const usage = `Usage: npm run replay:seadex -- --series <title> [--season <n>] [options]
       npm run replay:seadex -- --alid <id,id…> --episodes <n,n…> [options]
       npm run replay:seadex -- --alid <id> --split <n,n…> [options]
       npm run replay:seadex -- --movie <title> [--alid <id>] [options]
       npm run replay:seadex -- --case <fixture> [--files]

  --case       Replay every case of a saved fixture in tests/fixtures/seadex/ (bleach, fate-zero…) as
               tests/fixtures/seadex/cases.json describes them; takes no other option but --files
  --series     Look the title up on AniList as a scan does and replay each of its seasons with AniList's IDs,
               episode counts and titles; --season replays one of them (default: every season)
  --movie      Look the title up on AniList as a scan does for a Radarr movie and replay its entry. With --alid,
               nothing is looked up: the title is one of the movie's AniList titles, and --title gives the others.
               Takes only --own-file, --trackers, --files, --from and --save besides
  --own-file   The one listed file the library holds of a movie, by its full name
  --alid       AniList IDs of the season's SeaDex entries, one per part, in order
  --episodes   AniList episode count of each part, in the same order
  --title      AniList title of a part, once per part in the same order (repeat the option). It picks a part's
               own files from a multi-series release; without it every series' files are selected. Not used with
               --split
  --season     Sonarr season number (default 1, or every season with --series)
  --other      Another season of the title on AniList, as <season>:<id>=<episodes>[,<id>=<episodes>…], once per
               season (repeat the option). A release that numbers several seasons in one run is read against the
               seasons that list it too; --series passes them all. Not used with --split
  --sonarr     The title's Sonarr seasons: each one's episode count under the series' episode order, from season 1
               on, as TVDB has them. Episodes and absolute numbers are numbered in order. A season left out is
               assumed to have AniList's count, and the output says so. Not used with --split
  --sonarr-episodes
               A saved Sonarr episode list (the JSON answer of /api/v3/episode?seriesId=<id>) in place of --sonarr,
               with the series' specials. Not used with --split
  --tvdb       The series' TVDB ID: its episodes, specials and absolute numbers as Sonarr's metadata service gives them,
               in place of --sonarr. With --series, the replay shows every season TVDB has aired and aligns AniList's
               seasons with them as a scan does, instead of one Sonarr season per AniList season. Not used with --split
  --save-episodes
               Write the episode list --tvdb fetched to a JSON file, such as a fixture under tests/fixtures/sonarr/
  --split      Episode count of each Sonarr season one entry is split into (split seasons), from season 1 on;
               prints every split season with its whole-release scope instead of --episodes and --season
  --order      The series' episode order as Sonarr v5 names it: official, dvd… (default: none, as with Sonarr v3)
  --own        Comma-separated groups held for the whole season. Group:1-51 holds episodes 1 through 51.
               Repeat a group to combine ranges. With --split, a range counts the entry's episodes through its seasons.
  --own-files  Release groups whose listed files the library holds byte for byte, comma separated
  --trackers   public, private or reachable (default: the app's default)
  --files      Also print every file of each release: + picked, - left out
  --from       Read the SeaDex entries from a saved JSON file instead of seadex.moe
  --save       Write the fetched SeaDex entries to a JSON file, such as a test fixture`

const { values } = parseArgs({
  options: {
    case: { type: 'string' },
    series: { type: 'string' },
    movie: { type: 'string' },
    'own-file': { type: 'string' },
    alid: { type: 'string' },
    episodes: { type: 'string' },
    title: { type: 'string', multiple: true },
    split: { type: 'string' },
    other: { type: 'string', multiple: true },
    season: { type: 'string' },
    sonarr: { type: 'string' },
    'sonarr-episodes': { type: 'string' },
    tvdb: { type: 'string' },
    'save-episodes': { type: 'string' },
    order: { type: 'string' },
    own: { type: 'string' },
    'own-files': { type: 'string' },
    trackers: { type: 'string' },
    files: { type: 'boolean' },
    from: { type: 'string' },
    save: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
})
const numbers = text => (text || '').split(',').filter(Boolean).map(Number)
const alids = numbers(values.alid)
const episodes = numbers(values.episodes)
const season = values.season === undefined ? undefined : Number(values.season)
const split = numbers(values.split)
const titles = values.title || []
const sonarrCounts = numbers(values.sonarr)
const otherSeasons = (values.other || []).map(text => {
  const [number, parts = ''] = text.split(':')
  return {
    season: Number(number),
    parts: parts.split(',').map(part => {
      const [alid, count] = part.split('=')
      return { alid: Number(alid), episodes: Number(count) }
    }),
  }
})
const otherNumbers = otherSeasons.flatMap(other => [
  other.season,
  ...other.parts.flatMap(part => [part.alid, part.episodes]),
])
const TRACKER_MODES = ['public', 'private', 'reachable']
const seriesMode = values.series !== undefined
const caseMode = values.case !== undefined
const movieMode = values.movie !== undefined
const MOVIE_OPTIONS = ['movie', 'alid', 'title', 'own-file', 'trackers', 'files', 'from', 'save', 'help']
const optionsGiven = Object.keys(values).some(key => key !== 'case' && key !== 'files' && key !== 'help')
const validMovie = () =>
  Boolean(values.movie.trim()) &&
  Object.keys(values).every(key => MOVIE_OPTIONS.includes(key)) &&
  (values.alid === undefined ? !titles.length : alids.length === 1 && Number.isSafeInteger(alids[0])) &&
  (!values.trackers || TRACKER_MODES.includes(values.trackers))
const validSeasons = () =>
  (seriesMode
    ? Boolean(values.series.trim()) &&
      !alids.length &&
      !episodes.length &&
      !titles.length &&
      !split.length &&
      !otherSeasons.length
    : alids.length > 0 &&
      (split.length
        ? alids.length === 1 &&
          split.length > 1 &&
          !sonarrCounts.length &&
          !values['sonarr-episodes'] &&
          !values.order &&
          !values['own-files'] &&
          !titles.length &&
          !otherSeasons.length
        : alids.length === episodes.length && (!titles.length || titles.length === alids.length))) &&
  [...alids, ...episodes, ...split, season ?? 1].every(Number.isSafeInteger) &&
  otherNumbers.every(number => Number.isSafeInteger(number) && number > 0) &&
  sonarrCounts.every(count => Number.isSafeInteger(count) && count > 0) &&
  !(sonarrCounts.length && values['sonarr-episodes']) &&
  (values.tvdb === undefined ||
    (Number.isSafeInteger(Number(values.tvdb)) &&
      Number(values.tvdb) > 0 &&
      !sonarrCounts.length &&
      !values['sonarr-episodes'] &&
      !split.length)) &&
  (!values['save-episodes'] || values.tvdb !== undefined) &&
  (!values.trackers || TRACKER_MODES.includes(values.trackers)) &&
  values['own-file'] === undefined
const valid = caseMode ? Boolean(values.case.trim()) && !optionsGiven : movieMode ? validMovie() : validSeasons()
if (values.help || !valid) {
  console.log(usage)
  process.exit(values.help ? 0 : 2)
}

const {
  partListing,
  quotedNames,
  replayCatalog,
  replayMovie,
  replaySplitCatalog,
  replayTitle,
  resultHeading,
  unnamedPart,
} = await import('../dist/tests/support/seadex-replay.js')
const { bundledSpecialLabel, episodeNumbersLabel, episodeRangeLabel } = await import('../dist/shared/releases.js')
const { normalizeTorrentPath, releaseForbidden } = await import('../dist/shared/download-plan.js')
const { seasonStatus } = await import('../dist/shared/season-status.js')

async function anilistChain(title, kind) {
  const { createAniList } = await import('../dist/server/anilist.js')
  const chain = await createAniList().resolveChain(title, { kind })
  if (!chain.length) {
    console.error(`AniList has no match for "${title}"`)
    process.exit(2)
  }
  return chain
}

async function seasonsToReplay() {
  if (!seriesMode)
    return [
      {
        season: season ?? 1,
        parts: alids.map((alid, index) => ({
          alid,
          episodes: episodes[index],
          ...(titles[index] ? { title: titles[index] } : {}),
        })),
        otherSeasons,
      },
    ]
  const chain = await anilistChain(values.series, 'series')
  const chosen = chain.filter(entry => season === undefined || entry.season === season)
  if (!chosen.length) {
    console.error(`AniList's match for "${values.series}" has ${chain.length} seasons`)
    process.exit(2)
  }
  const partsOf = entry =>
    entry.parts.map(part => ({
      alid: part.id,
      episodes: part.episodeCount,
      ...(part.title ? { title: part.title } : {}),
    }))
  const counted = entry => entry.parts.every(part => part.episodeCount)
  return chosen.flatMap(entry => {
    const unknown = entry.parts.filter(part => !part.episodeCount)
    if (unknown.length) {
      console.log(
        `Season ${entry.season}: AniList gives no episode count for ${unknown.map(part => part.id).join(', ')}`,
      )
      return []
    }
    return [
      {
        season: entry.season,
        parts: partsOf(entry),
        otherSeasons: chain
          .filter(other => other !== entry && counted(other))
          .map(other => ({ season: other.season, parts: partsOf(other) })),
      },
    ]
  })
}

const tvdbSeries = values.tvdb ? await fetchTvdb(Number(values.tvdb)) : null
const sonarrEpisodes = tvdbSeries
  ? tvdbSeries.episodes
  : values['sonarr-episodes']
    ? JSON.parse(readFileSync(values['sonarr-episodes'], 'utf8'))
    : null
if (values['save-episodes']) writeFileSync(values['save-episodes'], `${JSON.stringify(sonarrEpisodes, null, 2)}\n`)

async function fetchTvdb(id) {
  const { fetchTvdbSeries } = await import('./lib/catalog-sources.mjs')
  const series = await fetchTvdbSeries(id)
  if (!series) {
    console.error(`TVDB has no series ${id}`)
    process.exit(2)
  }
  console.log(`TVDB ${id}: ${series.title}`)
  return series
}
if (sonarrEpisodes && !Array.isArray(sonarrEpisodes)) {
  console.error(`${values['sonarr-episodes']} holds no list of Sonarr episodes`)
  process.exit(2)
}

function sonarrSeasons(described) {
  const seasons = new Map(described.map(entry => [entry.season, { season: entry.season, parts: entry.parts }]))
  sonarrCounts.forEach((count, index) => {
    const entry = seasons.get(index + 1) || { season: index + 1 }
    seasons.set(index + 1, { ...entry, episodes: count })
  })
  return [...seasons.values()].sort((left, right) => left.season - right.season)
}

const assumedCount = (described, number) =>
  (described.find(entry => entry.season === number)?.parts || []).reduce((sum, part) => sum + part.episodes, 0)

const violations = []
if (caseMode) await replayCases(values.case)
else if (movieMode) await replayRadarrMovie()
else if (seriesMode && tvdbSeries) await replaySeries()
else await replayOptions()

async function replaySeries() {
  const chain = await anilistChain(values.series, 'series')
  const ids = chain.flatMap(entry => entry.ids)
  const items = await loadEntries(ids)
  for (const entry of chain)
    console.log(
      `AniList season ${entry.season}: ${entry.parts.map(part => `${part.id} "${part.title || '?'}" · ${part.episodeCount ?? '?'} episodes`).join(', ')}`,
    )
  const replay = await replayTitle(items, {
    chain: chain.map(entry =>
      entry.parts.map(part => ({
        alid: part.id,
        episodes: part.episodeCount,
        year: part.year,
        title: part.title,
        titles: part.titles,
      })),
    ),
    sonarrEpisodes,
    ...(values.order ? { episodeOrder: values.order } : {}),
    own: (values.own || '').split(',').filter(Boolean),
    ...(values.trackers ? { trackers: values.trackers } : {}),
    title: tvdbSeries.title,
  })
  for (const result of replay.results) {
    if (season !== undefined && result.season !== season) continue
    console.log()
    printSeason(result)
  }
  violations.push(...replay.violations)
}

async function replayRadarrMovie() {
  const movie = alids.length
    ? { alid: alids[0], titles: [values.movie, ...titles] }
    : await anilistChain(values.movie, 'movie').then(([{ parts }]) => ({ alid: parts[0].id, titles: parts[0].titles }))
  console.log(`AniList ${movie.alid}: ${movie.titles.map(title => `"${title}"`).join(', ')}`)
  const { result, violations: broken } = await replayMovie(await loadEntries([movie.alid]), {
    movie,
    ...(values['own-file'] ? { ownFile: values['own-file'] } : {}),
    ...(values.trackers ? { trackers: values.trackers } : {}),
  })
  printSeason(result)
  violations.push(...broken)
}

async function loadEntries(ids) {
  async function fetchEntries() {
    const { SEADEX, fetchWithTimeout } = await import('../dist/server/http.js')
    const filter = ids.map(id => `alID=${id}`).join('||')
    const url = `${SEADEX}/collections/entries/records?filter=(${encodeURIComponent(filter)})&perPage=500&expand=trs`
    const response = await fetchWithTimeout(url, {}, 30_000)
    if (!response.ok) throw new Error(`SeaDex answered ${response.status} for ${url}`)
    return (await response.json()).items
  }
  const saved = values.from ? JSON.parse(readFileSync(values.from, 'utf8')) : null
  const items = saved ? (Array.isArray(saved) ? saved : saved.items) : ids.length ? await fetchEntries() : []
  if (!Array.isArray(items)) {
    console.error(`${values.from || 'SeaDex'} holds no list of SeaDex entries`)
    process.exit(2)
  }
  if (values.save) writeFileSync(values.save, `${JSON.stringify({ items }, null, 2)}\n`)
  const missing = ids.filter(id => !items.some(item => Number(item.alID) === id))
  if (missing.length) console.log(`SeaDex lists no entry for AniList ${missing.join(', ')}`)
  return items
}

async function replayCases(name) {
  const { replayFixtureCase, seadexCases } = await import('../dist/tests/support/seadex-replay.js')
  const file = name.endsWith('.json') ? name : `${name}.json`
  const fixture = seadexCases().find(candidate => candidate.fixture === file)
  if (!fixture) {
    console.error(`tests/fixtures/seadex/cases.json has no fixture ${file}`)
    process.exit(2)
  }
  console.log(`${fixture.fixture}, fetched ${fixture.fetched}: ${fixture.about}`)
  for (const replay of fixture.cases) {
    console.log(`
## ${replay.name}`)
    const { results, violations: broken } = await replayFixtureCase(fixture, replay)
    for (const result of results) printSeason(result)
    violations.push(...broken.map(violation => `${replay.name}: ${violation}`))
  }
}

async function replayOptions() {
  const seasons = await seasonsToReplay()
  const ids = [
    ...new Set(
      seasons.flatMap(entry =>
        [entry, ...entry.otherSeasons].flatMap(replayed => replayed.parts.map(part => part.alid)),
      ),
    ),
  ]

  const items = await loadEntries(ids)

  const own = (values.own || '').split(',').filter(Boolean)
  const trackers = values.trackers ? { trackers: values.trackers } : {}
  if (split.length) {
    const replay = await replaySplitCatalog(items, { alid: alids[0], seasons: split, own, ...trackers })
    for (const result of replay.results) printSeason(result)
    violations.push(...replay.violations)
  } else {
    for (const { season: number, parts, otherSeasons: others } of seasons) {
      if (seriesMode)
        console.log(
          `\nSeason ${number} on AniList: ${parts.map(part => `${part.alid} "${part.title || '?'}" · ${part.episodes} episodes`).join(', ')}`,
        )
      const described = [{ season: number, parts }, ...others]
      const {
        result,
        violations: broken,
        assumed,
      } = await replayCatalog(items, {
        season: number,
        seasons: sonarrSeasons(described),
        ...(sonarrEpisodes ? { sonarrEpisodes } : {}),
        ...(values.order ? { episodeOrder: values.order } : {}),
        own,
        ownFiles: (values['own-files'] || '').split(',').filter(Boolean),
        ...trackers,
      })
      if (assumed.length) {
        const counts = assumed.map(other => `${other} of ${assumedCount(described, other)} episodes`)
        console.log(`Sonarr seasons assumed from AniList: ${counts.join(', ')} (give --sonarr or --sonarr-episodes)`)
      }
      printSeason(result)
      violations.push(...broken.map(violation => (seasons.length > 1 ? `Season ${number}: ${violation}` : violation)))
    }
  }
}
function printSeason(result) {
  const reading = seasonStatus(result)
  const unavailable = reading.unavailable ? ` (${reading.unavailable})` : ''
  const upgrade = reading.upgradeAvailable && reading.kind !== 'upgrade' ? ' · upgrade available' : ''
  const best = result.best_group ? ` · best ${result.best_group}` : ''
  console.log(`${resultHeading(result)}: ${reading.label}${unavailable}${upgrade}${best}`)
  for (const line of partListing(result)) console.log(line)
  let heading = null
  for (const release of result.releases) {
    const part = release.part || unnamedPart(result)
    if (part !== heading) console.log((heading = part))
    const selected = release.selected_files || []
    const forbidden = releaseForbidden(release)
    const scope = forbidden
      ? 'never downloaded'
      : selected.length
        ? result.arr === 'Radarr'
          ? quotedNames(selected)
          : `${episodeRangeLabel(selected) || 'unlabelled episodes'} · ${selected.length} files`
        : 'whole torrent'
    const flags = [
      release.target && 'target',
      release.episode_selection && `covers ${episodeNumbersLabel(release.episode_selection.covered) || 'unknown'}`,
      release.episode_selection?.held.length && `held ${episodeNumbersLabel(release.episode_selection.held)}`,
      release.episode_selection?.target.length && `leads ${episodeNumbersLabel(release.episode_selection.target)}`,
      release.episode_selection?.scope === 'inseparable'
        ? 'whole release only'
        : release.episode_selection?.wanted.length && `wanted ${episodeNumbersLabel(release.episode_selection.wanted)}`,
      release.ownership && `ownership: ${release.ownership}`,
      !release.torrent_available && 'private',
      release.excluded_by && `excluded (${release.excluded_kind || 'preferences'}): ${release.excluded_by}`,
    ].filter(Boolean)
    console.log(`  ${release.kind.padEnd(4)} ${release.releaseGroup} (${release.tracker}) · ${scope}`)
    if (flags.length) console.log(`       ${flags.join(' · ')}`)
    if (release.whole_release) {
      const files = (release.torrent_files || []).flatMap(torrent => torrent.files.map(file => file.name))
      const held = release.whole_release.held.length ? ` · held in ${release.whole_release.held.join(', ')}` : ''
      console.log(
        `       whole release: seasons ${release.whole_release.seasons.join(', ')} · ${episodeRangeLabel(files) || 'unlabelled episodes'} · ${files.length} files${held}`,
      )
    }
    for (const special of release.bundled_specials || [])
      console.log(`       bundled special: ${bundledSpecialLabel(special)}`)
    if (values.files) printFiles(release, forbidden ? [] : selected)
  }
}

function printFiles(release, selected) {
  const listed = [
    ...(release.torrent_files || []).flatMap(torrent => torrent.files),
    ...(release.private_sources || []).flatMap(source => source.files),
  ].map(file => file.name)
  const names = [...new Map(listed.map(name => [normalizeTorrentPath(name), name])).values()]
  const whole = !selected.length && !releaseForbidden(release)
  const picked = new Set(selected.map(normalizeTorrentPath))
  for (const name of names.sort((left, right) => left.localeCompare(right)))
    console.log(`       ${whole || picked.has(normalizeTorrentPath(name)) ? '+' : '-'} ${name}`)
}

if (violations.length) {
  console.log('\nListing rules broken:')
  for (const violation of violations) console.log(`  ${violation}`)
  process.exitCode = 1
} else console.log('\nListing rules: kept')
