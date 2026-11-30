// The public sources a replay or the catalog audit reads besides the app's own code: SeaDex's catalog, AniList's
// metadata, TVDB's episodes through Sonarr's metadata service, and Fribb's AniList-to-TVDB list. None takes a key.
// See docs/development.md ("Auditing the whole catalog").

const HEADERS = { 'User-Agent': 'seadex-companion-audit', Accept: 'application/json' }
const SEADEX = 'https://seadex.moe/api/collections/entries/records'
const ANILIST = 'https://graphql.anilist.co'
const SKYHOOK = 'https://skyhook.sonarr.tv/v1/tvdb/shows/en'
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

/** Every entry of SeaDex's catalog, with its torrents (`expand.trs`), as the scan reads it. */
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

/**
 * AniList's metadata for `ids`, added to `media` (by ID), and then for every anime reachable from them over prequel and
 * sequel relations, so a chain can be built offline as a scan builds it. AniList allows about 30 requests a minute,
 * so each batch of 50 waits 2.1 seconds; an ID AniList has no entry for is recorded in `absent`.
 */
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

/**
 * A TVDB series as Sonarr's own metadata service gives it: its title and every episode, specials included, in the
 * fields of Sonarr's `/episode` answer (`seasonNumber`, `episodeNumber`, `absoluteEpisodeNumber`, `title`, `airDate`),
 * so the library reader reads them as it reads Sonarr's. Null when TVDB has no such series.
 */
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
    })),
  }
}

/**
 * Fribb's anime-lists: each AniList ID with its TVDB series, and where it has them, its TVDB season and its episode
 * offset in that season. It is community-kept and incomplete, so the audit reads a disagreement as a lead, not a bug.
 */
export async function fetchFribb() {
  return getJson(FRIBB)
}
