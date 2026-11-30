#!/usr/bin/env node
// PROTOTYPE, not production code. See README.md in this folder.
//
// Runs the real library through today's season assessment and through the prototype's Sonarr mapping, and writes
// report.html with both side by side. Run `npm run build:server` first; it reads the compiled app from dist/.
//   node prototypes/sonarr-episode-map/build.mjs [data dir]
import { readFileSync, writeFileSync } from 'node:fs'
import { episodeIndex, episodeTag, mapRelease } from './episode-map.js'

const here = new URL('./', import.meta.url)
const dist = new URL('../../dist/', import.meta.url)
const dataDir = process.argv[2] ? new URL(`file:///${process.argv[2].replace(/\\/g, '/')}/`) : new URL('data/', here)
const read = name => JSON.parse(readFileSync(new URL(name, dataDir), 'utf8'))

const { seadexBest } = await import(new URL('server/catalog.js', dist))
const { assessSeason, resolveSeasonChainEntry, DEFAULT_ASSESSMENT } = await import(
  new URL('server/assessment.js', dist)
)
const { normalizeResults } = await import(new URL('server/result-model.js', dist))
const { entryParts, effectiveSeasonParts, seadexSlot } = await import(new URL('server/matching.js', dist))
const { episodesNumberedAhead } = await import(new URL('server/season-scope.js', dist))
const { episodeFromFilename, episodeRangeLabel, VIDEO_FILE } = await import(new URL('shared/releases.js', dist))
const { normalizeTorrentPath, releaseForbidden, torrentHashes } = await import(new URL('shared/download-plan.js', dist))

const series = read('sonarr-series.json')
const allEpisodes = read('sonarr-episodes.json')
const cache = read('app-anilist_cache.json')
const rules = read('app-user_rules.json')
const catalog = read('catalog.json').items
const idList = (() => {
  try {
    return read('anime-list-full.json')
  } catch {
    return []
  }
})()

const best = await seadexBest({ loadPage: async () => ({ items: catalog, totalPages: 1 }) })
const now = Date.now()
const episodesBySeries = new Map()
for (const episode of allEpisodes)
  episodesBySeries.set(episode.seriesId, [...(episodesBySeries.get(episode.seriesId) || []), episode])

/** The library item as the app's scan builds it, holding no files: only the episodes matter here. */
function libraryItem(show) {
  const episodes = episodesBySeries.get(show.id) || []
  const seasons = {}
  for (const season of show.seasons || []) {
    const number = season.seasonNumber || 0
    const own = episodes.filter(episode => episode.season === number && episode.episode > 0)
    const shown = own.some(episode => episode.hasFile || Date.parse(String(episode.airDate || '')) <= now)
    if (number === 0 || !shown) continue
    const numbers = [...new Set(own.map(episode => episode.episode))].sort((left, right) => left - right)
    seasons[number] = { groups: [], size: 0, episode_numbers: numbers, episode_count: numbers.length }
  }
  const alternate = (show.alternateTitles || []).flatMap(entry => {
    const raw = entry.sceneSeasonNumber ?? entry.seasonNumber
    return entry.title ? [{ title: entry.title, season: typeof raw === 'number' && raw >= 0 ? raw : null }] : []
  })
  return {
    arr: 'Sonarr',
    id: show.id,
    title: show.title,
    ...(alternate.length ? { alternate_titles: alternate } : {}),
    ...(show.seasonType ? { episode_order: show.seasonType } : {}),
    seasons,
  }
}

const sourcesOf = release => [...torrentHashes(release), ...(release.private_sources || []).map(source => source.id)]
const filesOf = release => {
  const listed = [
    ...(release.torrent_files || []).flatMap(torrent => torrent.files),
    ...(release.private_sources || []).flatMap(source => source.files),
  ]
  const files = listed.length ? listed : release.source_files || []
  return [...new Map(files.map(file => [normalizeTorrentPath(file.name), file])).values()]
}
const range = names => episodeRangeLabel(names) || `${names.length} files`

const rows = []
const anchors = []
const titles = []
for (const show of series) {
  const item = libraryItem(show)
  const libraryKey = `Sonarr:item${show.id}`
  const lookup = cache[`lookup:v3:${show.title}`]
  const chain = (lookup && cache[`chain:v8:${lookup.id}`]?.chain) || []
  const index = episodeIndex(episodesBySeries.get(show.id) || [])
  titles.push({
    id: show.id,
    title: show.title,
    tvdb: show.tvdbId,
    order: show.seasonType || '',
    episodes: (episodesBySeries.get(show.id) || []).map(episode => [episode.season, episode.episode, episode.absolute]),
  })
  for (const [seasonText, local] of Object.entries(item.seasons)) {
    const season = Number(seasonText)
    const mapped = rules.season_mappings?.[`${libraryKey}:${season}`]
    const overrideEntry = mapped ? cache[`season:v1:${mapped.join(',')}`]?.entry : undefined
    const override = mapped ? { entry: overrideEntry || null, groupId: lookup?.id ?? null, ids: mapped } : undefined
    const [result] = normalizeResults([
      assessSeason({
        item,
        season,
        local,
        chain,
        best,
        libraryKey,
        arrUrl: null,
        override,
        settings: DEFAULT_ASSESSMENT,
      }),
    ])
    const resolved = override
      ? { entry: override.entry, seasonEpisodeOffset: 0, multiSeasonSplit: false }
      : resolveSeasonChainEntry(item, season, chain)
    // What the ID list says this season is, beside what the app's AniList chain says.
    const listed = idList
      .filter(entry => entry.tvdb_id === show.tvdbId && entry.anilist_id && entry.season?.tvdb === season)
      .sort((left, right) => (left.episode_offset?.tvdb || 0) - (right.episode_offset?.tvdb || 0))
    anchors.push({
      title: show.title,
      season,
      app: resolved.entry ? entryParts(resolved.entry).map(part => part.id) : [],
      list: listed.map(entry => entry.anilist_id),
      offsets: listed.map(entry => entry.episode_offset?.tvdb || 0),
      split: Boolean(resolved.multiSeasonSplit),
    })
    if (!resolved.entry) continue
    const anilistParts = entryParts(resolved.entry)
    const partTitles = part => [
      ...(part.title ? [part.title] : []),
      ...(item.alternate_titles || [])
        .filter(alternate => alternate.season === season)
        .map(alternate => alternate.title),
    ]
    const firstSlot = best.get(anilistParts[0].id) && seadexSlot(best.get(anilistParts[0].id), season)
    const ahead = Math.max(
      0,
      ...(firstSlot?.candidates || []).map(candidate =>
        episodesNumberedAhead(candidate, season, partTitles(anilistParts[0])),
      ),
    )
    const parts = effectiveSeasonParts(local, anilistParts, ahead)
    for (const [partIndex, part] of parts.entries()) {
      const label = parts.length > 1 ? `Cour ${partIndex + 1}` : ''
      const entry = best.get(part.id)
      const slot = entry && seadexSlot(entry, season)
      const episodes = part.episodeNumbers || []
      if (!slot || !episodes.length) continue
      const seasonStart = index.position.get(`${season}:1`)
      const anchor = {
        season,
        episodes,
        ...(resolved.multiSeasonSplit && seasonStart !== undefined
          ? { entryStart: seasonStart - resolved.seasonEpisodeOffset }
          : {}),
      }
      for (const candidate of slot.candidates) {
        const files = filesOf(candidate)
        const mapping = mapRelease(files, index, anchor, episodeFromFilename)
        const sources = new Set(sourcesOf(candidate))
        const current = result.releases.find(
          release => (release.part || '') === label && sourcesOf(release).some(source => sources.has(source)),
        )
        const videos = files.filter(file => VIDEO_FILE.test(file.name)).map(file => file.name)
        const today = !current
          ? null
          : releaseForbidden(current)
            ? []
            : current.selected_files?.length
              ? current.selected_files
              : videos
        const whole = Boolean(current && !releaseForbidden(current) && !current.selected_files?.length)
        const norm = names => new Set(names.map(normalizeTorrentPath))
        const mine = norm(mapping.whole ? videos : mapping.selected)
        const theirs = norm(today || [])
        const onlyToday = [...theirs].filter(name => !mine.has(name))
        const onlyMapped = [...mine].filter(name => !theirs.has(name))
        const verdict = !current
          ? 'unlisted'
          : releaseForbidden(current)
            ? 'excluded'
            : !onlyToday.length && !onlyMapped.length
              ? 'same'
              : !mine.size
                ? 'unmapped'
                : whole && !onlyMapped.length
                  ? 'narrower'
                  : // The same episodes, with every file that claims one of them: the title filter the app has today.
                    !whole && !onlyToday.length && mapping.collisions.length
                    ? 'collision'
                    : 'different'
        rows.push({
          series: show.id,
          title: show.title,
          season,
          part: label,
          group: candidate.releaseGroup,
          tracker: candidate.tracker,
          target: Boolean(current?.target),
          verdict,
          today: !current
            ? 'not listed (a copy of another listing)'
            : releaseForbidden(current)
              ? 'never downloaded (episode order)'
              : whole
                ? `whole torrent, ${videos.length} videos`
                : `${range(today)} · ${today.length} files`,
          mapped: mapping.whole
            ? `whole torrent, ${videos.length} videos (names unread)`
            : mapping.selected.length
              ? `${range(mapping.selected)} · ${mapping.selected.length} files`
              : 'no file lands on these episodes',
          scheme: mapping.scheme,
          ambiguous: mapping.ambiguous,
          covered: mapping.covered,
          wanted: mapping.target,
          collisions: mapping.collisions.length,
          beyond: mapping.beyond,
          inexact: mapping.files.filter(file => file.taken && file.exact === false).length,
          files: mapping.files.map(file => [
            file.name,
            file.kind,
            file.read,
            file.to ? episodeTag(file.to) : '',
            file.taken ? 1 : 0,
            theirs.has(normalizeTorrentPath(file.name)) ? 1 : 0,
            file.exact === false ? 1 : 0,
          ]),
        })
      }
    }
  }
}

const count = (list, pick) => {
  const totals = {}
  for (const entry of list) totals[pick(entry)] = (totals[pick(entry)] || 0) + 1
  return totals
}
const listedRows = rows.filter(row => row.verdict !== 'unlisted')
const anchorVerdict = anchor =>
  !anchor.app.length && !anchor.list.length
    ? 'neither'
    : !anchor.list.length
      ? 'chain only'
      : !anchor.app.length
        ? 'list only'
        : anchor.split
          ? anchor.list.includes(anchor.app[0])
            ? 'same'
            : 'different'
          : anchor.app.join(',') === anchor.list.join(',')
            ? 'same'
            : 'different'
for (const anchor of anchors) anchor.verdict = anchorVerdict(anchor)
const summary = {
  series: series.length,
  seasons: anchors.length,
  releases: listedRows.length,
  verdicts: count(listedRows, row => row.verdict),
  schemes: count(listedRows, row => row.scheme),
  ambiguous: listedRows.filter(row => row.ambiguous).length,
  collisions: listedRows.filter(row => row.collisions).length,
  inexact: listedRows.filter(row => row.inexact).length,
  beyond: listedRows.filter(row => row.beyond).length,
  anchors: count(anchors, anchor => anchor.verdict),
  lackingAbsolute: titles.filter(title => title.episodes.some(([season, , absolute]) => season > 0 && !absolute))
    .length,
}
console.log(JSON.stringify(summary, null, 2))
for (const row of listedRows.filter(row => ['different', 'unmapped'].includes(row.verdict)))
  console.log(
    `${row.verdict.padEnd(9)} ${row.title} S${row.season} ${row.part} [${row.group}] ${row.tracker}${row.target ? ' TARGET' : ''}: today ${row.today} | mapped ${row.mapped} (${row.scheme}${row.ambiguous ? ', ambiguous' : ''})`,
  )

// One self-contained page: the data, the mapping module and the app's file-name reader, inlined.
const inline = source => source.replace(/^export /gm, '').replace(/^import .*$/gm, '')
const reader = inline(readFileSync(new URL('shared/releases.js', dist), 'utf8')).replace(
  /^\/\/# sourceMappingURL.*$/gm,
  '',
)
const page = readFileSync(new URL('page.html', here), 'utf8')
  .replace(
    '/*__DATA__*/',
    () => `const DATA = ${JSON.stringify({ summary, rows, anchors, titles }).replace(/</g, '\\u003c')}`,
  )
  .replace('/*__READER__*/', () => `const INFO_HASH_PATTERN = /^[0-9a-f]{40}$/\n${reader}`)
  .replace('/*__MODULE__*/', () => inline(readFileSync(new URL('episode-map.js', here), 'utf8')))
writeFileSync(new URL('report.html', here), page)
writeFileSync(new URL('report.json', dataDir), JSON.stringify({ summary, rows, anchors }))
console.log(`\nwrote ${new URL('report.html', here).pathname}`)
