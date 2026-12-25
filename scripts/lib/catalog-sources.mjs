const HEADERS = { 'User-Agent': 'seadex-companion-audit', Accept: 'application/json' }
const SEADEX = 'https://seadex.moe/api/collections/entries/records'
const ANILIST = 'https://graphql.anilist.co'
const SKYHOOK = 'https://skyhook.sonarr.tv/v1/tvdb/shows/en'
const RADARR = 'https://api.radarr.video/v1'
const FRIBB = 'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json'

const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))

async function getJson(url, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: { ...HEADERS, ...init.headers },
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return response.json()
}

export async function fetchCatalog(progress = () => {}) {
  const items = []
  for (let page = 1; ; page++) {
    const data = await getJson(`${SEADEX}?page=${page}&perPage=500&expand=trs`)
    items.push(...data.items)
    progress(`SeaDex catalog page ${page} of ${data.totalPages}`)
    if (page >= data.totalPages) return items
  }
}

const MEDIA_FIELDS =
  'id format season seasonYear episodes title{romaji english native} relations{edges{relationType node{id type format}}}'

/** AniList allows about 30 requests a minute, so each batch of 50 waits 2.1 seconds. */
export async function fetchAniList(ids, media, absent = new Set(), progress = () => {}) {
  const query = `query($ids:[Int]){Page(page:1,perPage:50){media(id_in:$ids,type:ANIME){${MEDIA_FIELDS}}}}`
  let wanted = [...new Set(ids)].filter(id => !media[id] && !absent.has(id))
  while (wanted.length) {
    for (let at = 0; at < wanted.length; at += 50) {
      const batch = wanted.slice(at, at + 50)
      for (;;) {
        const response = await fetch(ANILIST, {
          method: 'POST',
          headers: { ...HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, variables: { ids: batch } }),
          signal: AbortSignal.timeout(60_000),
        })
        if (response.status === 429) {
          await pause((Number(response.headers.get('Retry-After') || 60) + 1) * 1000)
          continue
        }
        if (!response.ok) throw new Error(`AniList answered ${response.status}`)
        const data = await response.json()
        for (const entry of data.data.Page.media) media[entry.id] = entry
        for (const id of batch) if (!media[id]) absent.add(id)
        break
      }
      progress(`AniList ${Object.keys(media).length} entries`)
      await pause(2100)
    }
    wanted = [
      ...new Set(
        Object.values(media).flatMap(entry =>
          (entry.relations?.edges || []).flatMap(edge =>
            ['PREQUEL', 'SEQUEL'].includes(edge.relationType) && edge.node?.type === 'ANIME' ? [edge.node.id] : [],
          ),
        ),
      ),
    ].filter(id => !media[id] && !absent.has(id))
  }
  return media
}

export async function fetchTvdbSeries(tvdbId) {
  const response = await fetch(`${SKYHOOK}/${tvdbId}`, { headers: HEADERS, signal: AbortSignal.timeout(60_000) })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`Sonarr's metadata service answered ${response.status} for TVDB ${tvdbId}`)
  const show = await response.json()
  return {
    tvdbId: show.tvdbId,
    title: show.title,
    episodes: (show.episodes || []).map(episode => ({
      seasonNumber: episode.seasonNumber,
      episodeNumber: episode.episodeNumber,
      ...(episode.absoluteEpisodeNumber ? { absoluteEpisodeNumber: episode.absoluteEpisodeNumber } : {}),
      ...(episode.title ? { title: episode.title } : {}),
      ...(episode.airDate ? { airDate: episode.airDate } : {}),
      ...(episode.finaleType ? { finaleType: episode.finaleType } : {}),
    })),
  }
}

export async function fetchFribb() {
  return getJson(FRIBB)
}

const radarrMovie = movie => ({
  tmdbId: movie.TmdbId,
  title: movie.Title,
  year: movie.Year,
  otherTitles: [movie.OriginalTitle, ...(movie.AlternativeTitles || []).map(other => other.Title)].filter(Boolean),
  released: [movie.InCinema, movie.DigitalRelease, movie.PhysicalRelease].filter(Boolean),
})

const sameTitle = title =>
  title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')

/** The movies Radarr's metadata service has under these TMDB IDs. */
export async function fetchRadarrMovies(tmdbIds) {
  const found = await getJson(`${RADARR}/movie/bulk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(tmdbIds),
  })
  return found.map(radarrMovie)
}

/** The one movie that carries a title of the AniList entry within a year of it, or none where several do. */
export async function searchRadarrMovie({ title, seasonYear }) {
  const titles = [...new Set([title.english, title.romaji].filter(Boolean))]
  const wanted = new Set([...titles, title.native].filter(Boolean).map(sameTitle))
  for (const query of titles) {
    const answers = await getJson(`${RADARR}/search?${new URLSearchParams({ q: query, year: seasonYear ?? '' })}`)
    const found = answers.filter(
      movie =>
        Math.abs(movie.Year - seasonYear) <= 1 &&
        [movie.Title, movie.OriginalTitle, ...(movie.AlternativeTitles || []).map(other => other.Title)].some(
          name => name && wanted.has(sameTitle(name)),
        ),
    )
    if (found.length) return found.length === 1 ? found.map(radarrMovie) : []
    await pause(250)
  }
  return []
}
