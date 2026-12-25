import { listedFiles } from '../../dist/server/episode-map.js'
import { pickAniListSearchResult, titleFit } from '../../dist/server/anilist.js'
import { VIDEO_FILE } from '../../dist/shared/releases.js'
import { replayCatalogMovie } from '../../dist/tests/support/seadex-replay.js'

const sourcesOf = release => [...release.info_hashes, ...(release.private_sources || []).map(source => source.id)]
export const sourceLabel = release => {
  const hash = release.info_hashes.find(found => /^[0-9a-f]{40}$/i.test(found))
  return hash?.slice(0, 8) || release.private_sources?.[0]?.id.slice(6, 14) || ''
}
const gigabytes = file => `${(file.length / 1024 ** 3).toFixed(2)} GB`

/**
 * `radarr` holds the Radarr movies of each AniList entry SeaDex lists. A movie's files are told by its AniList entry
 * alone, so each entry is replayed once, whatever a scan would match its movie to.
 */
export async function auditMovies({ radarr, media, catalog, anilist, now, kinds }) {
  const findings = Object.fromEntries(kinds.map(kind => [kind, []]))
  const listing = []
  const known = Object.values(media)
  const describe = id => {
    const { title, format, seasonYear } = media[id]
    return `AniList ${id} "${title.english || title.romaji}" (${format}, ${seasonYear ?? 'no year'})${catalog.has(id) ? '' : ' (not on SeaDex)'}`
  }

  const movies = new Map()
  for (const [id, found] of Object.entries(radarr))
    for (const movie of found)
      if (movie.released.some(date => Date.parse(date) <= now))
        movies.set(movie.tmdbId, { ...movie, entries: [...(movies.get(movie.tmdbId)?.entries || []), Number(id)] })
  for (const { tmdbId, title, year, otherTitles, entries } of movies.values()) {
    const at = `${title} (${year}, TMDB ${tmdbId})`
    const expected = `expected ${entries.map(describe).join('; ')}`
    const named = known.filter(entry => titleFit(entry, title, 'movie', otherTitles) > 0)
    const matched = pickAniListSearchResult(named, title, 'movie', { year, otherTitles })?.id
    listing.push(`TMDB ${tmdbId} · ${matched ? `AniList ${matched}` : 'no AniList entry of its title'}`)
    if (!matched) findings['movie-inexact'].push(`${at} · ${expected}`)
    else if (!entries.includes(matched))
      findings['movie-mismatched'].push(`${at}\n    ${expected}\n    got      ${describe(matched)}`)
  }

  const counts = { entries: 0, releases: 0, single: 0, picked: 0, wholeThoughAlone: 0 }
  const takenBy = new Map()
  for (const id of Object.keys(radarr).map(Number)) {
    if (!radarr[id].length) {
      if (media[id].format !== 'MOVIE') continue
      findings['movie-unfound'].push(describe(id))
    }
    counts.entries++
    const [{ parts }] = await anilist.resolveChain('', { overrideId: id, kind: 'movie' })
    const { candidates, violations } = replayCatalogMovie(catalog, {
      movie: { alid: id, titles: parts[0].titles },
      trackers: 'private',
    })
    for (const violation of violations) findings['movie-violations'].push(`${describe(id)} ${violation}`)
    const videosOf = release => listedFiles(release).filter(file => VIDEO_FILE.test(file.name))
    const listedAlone = new Set(
      candidates
        .map(({ release }) => videosOf(release))
        .filter(videos => videos.length === 1)
        .map(([video]) => video.length),
    )
    for (const { release, scope } of candidates) {
      counts.releases++
      const videos = videosOf(release)
      const picked = scope?.movie_file
      const taken = picked || (videos.length === 1 ? videos[0] : undefined)
      const at = `${describe(id)} · ${release.releaseGroup} (${release.tracker}) · ${videos.length} videos`
      listing.push(
        `AniList ${id} ${release.releaseGroup} (${release.tracker}) ${sourceLabel(release)} · ${picked ? `takes "${picked.name}"` : `taken whole, ${videos.length} videos`}`,
      )
      if (taken)
        for (const source of sourcesOf(release)) {
          const key = `${source}\0${taken.name}`
          const other = takenBy.get(key)
          if (other === undefined) takenBy.set(key, id)
          else if (other !== id)
            findings['movie-shared'].push(`${at}\n    "${taken.name}" is also taken for ${describe(other)}`)
        }
      if (videos.length < 2) {
        counts.single++
        continue
      }
      const alone = videos.filter(video => listedAlone.has(video.length))
      const largest = videos.reduce((most, video) => (video.length > most.length ? video : most))
      if (!picked) {
        if (media[id].episodes > 1) continue
        if (alone.length === 1) counts.wholeThoughAlone++
        findings['movie-whole'].push(
          alone.length === 1
            ? `${at}\n    another release of the entry holds only "${alone[0].name}"`
            : `${at}\n    largest "${largest.name}"`,
        )
        continue
      }
      counts.picked++
      if (alone.length === 1 && alone[0] !== picked)
        findings['movie-other'].push(
          `${at}\n    takes "${picked.name}"\n    another release of the entry holds only "${alone[0].name}"`,
        )
      if (picked.length < largest.length / 2)
        findings['movie-small'].push(
          `${at}\n    takes "${picked.name}" (${gigabytes(picked)})\n    largest "${largest.name}" (${gigabytes(largest)})`,
        )
    }
  }

  const total = kind => `${findings[kind].length}`.padStart(5)
  const byTitle = movies.size - findings['movie-inexact'].length
  const summary = [
    `${movies.size} Radarr movies, ${counts.entries} AniList entries, ${counts.releases} releases listed (${counts.single} of one video, ${counts.picked} giving one of several)`,
    `Movies matched by title to the expected entry: ${byTitle - findings['movie-mismatched'].length} of ${byTitle}`,
    `${total('movie-violations')} listing rules broken`,
    `${total('movie-mismatched')} movies whose Radarr titles lead to another AniList entry than the expected one`,
    `${total('movie-inexact')} movies none of whose Radarr titles is an AniList title (AniList's search decides their match)`,
    `${total('movie-whole')} releases of several videos taken whole for an entry of one episode (${counts.wholeThoughAlone} hold a file another release holds alone)`,
    `${total('movie-other')} releases giving another file than the one a second release of the entry holds alone`,
    `${total('movie-small')} releases giving a file under half the size of their largest video`,
    `${total('movie-shared')} files taken for two AniList entries`,
    `${total('movie-unfound')} AniList movies for which no Radarr movie was found, replayed all the same`,
  ]
  return { findings, listing, summary }
}
