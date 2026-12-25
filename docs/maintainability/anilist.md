# AniList lookups and cache

## Requests and warming

AniList lookup, transport, and cache persistence live in `server/anilist.ts` (`createAniList`, `anilistRuntime`, `createAniListRuntime`). AniList metadata is persisted in `anilist_cache.json` under `media:v1:<id>` and shared by automatic chains and explicit season matches. The scan builds one `AniListTitleRequest` per library title from the user rules (its title, its kind, its manual title override, the seasons matched by hand and the seasons left to match automatically, and for a movie Radarr's year and other titles), once, and passes the same requests to `warm` and then, title by title, to `resolveTitle`. How a request is keyed (by override ID or by title, kind and a movie's year, and which seasons each chain must reach) stays inside `server/anilist.ts`, so what warming loads is what resolving looks for; no caller builds warming's keys.

A scan loads its AniList metadata upfront via `warm`. The first request can include manual season IDs, title overrides, saved title matches and the known IDs in automatic chains. For an expired chain, `cachedSequelIds` also follows the old `SEQUEL` links to collect intermediate entries such as movies that the season list leaves out. Those IDs only guide prefetching. Warming looks up unresolved titles (reported through `onLookup`) while the catalog and indexers load.

Once both are ready (`waitForSources`), it takes one freshness cutoff and batches any IDs that expired during loading, including the intermediate entries of newly expired chains. It then follows the current links one level at a time across titles to discover new entries. Each request carries that cutoff through one resolution via `warmedAt`, so a later title cannot start a series of individual refreshes as the clock advances. Cache writes keep the actual fetch times. The next scan checks expiry afresh.

The walk is `resolveChain`'s own (`sequelWalk`, at most 50 entries per chain), so title resolution finds the whole chain already cached and builds the same chain it would have fetched, and a warm cache asks nothing. A lookup made while warming is handed to that title's resolution once, so a title with no match is not searched twice.

`warm` also reads from the requests the Sonarr seasons each title or override must reach (their `requiredSeasons`): a fresh chain that reaches them is not walked and is reused, and a fresh chain that misses one has its root and known IDs refreshed with every other such chain's in the shared batches, then is walked with the rest; `resolveChain` takes those IDs as refreshed once instead of refreshing them title by title. On a scan that searches titles, `onLookup` also gives how many of the searches are done and how many there are, which the scan shows as its progress.

## Matching a series by its TVDB ID

AniList charges one quota unit per search, also when several searches share one request, so a library searched title by title takes 2.1 seconds each. A Sonarr series therefore brings its TVDB ID (`tvdb_id` on the library item, `tvdbId` on the request), and `warm` first looks the series that have no saved match up in [Fribb's anime-lists](https://github.com/Fribb/anime-lists), whose AniList IDs load 50 to a quota unit with the scan's other metadata.

`server/anime-ids.ts` owns that list. `firstSeasonIds` keeps, for each TVDB ID, the one AniList entry the list gives for the start of season 1: a `TV` entry, or an `ONA` one where there is no `TV` entry, without an episode offset. A series with several such entries is left out, as the list does not say which one the chain starts from.

The list numbers the seasons of some series differently from Sonarr: it has the 2011 web short of *Wish Upon the Pleiades* as season 1 and the 2015 series as season 2, while Sonarr files the short under specials. So behind an `ONA` entry `firstSeasonIds` also keeps the series' `TV` entries of later seasons, and `firstSeasonMedia` takes the one whose AniList year is nearest the year Sonarr's season 1 first aired (`firstSeasonYear`). The `ONA` entry keeps a tie, and an unknown year counts as one year off, so a `TV` entry replaces it only on better evidence: *Hentatsu*, whose web short is Sonarr's season 1, keeps it.

The match is saved under the title's lookup key like a search's answer, so it is made once and a title already matched moves only when AniList removes its entry (see "Removed entries"). A series is searched by title as before when the list does not hold it, when AniList has no entry under the ID or gives it a format no season has, or when two series of one title have different IDs. A movie is always searched.

`createSeriesIds` downloads the list only when a scan has a series to match, and keeps what `firstSeasonIds` made of it for seven days in `anime_ids.json`. A file from a version that kept one entry a series is read as none. A failed download uses the saved list however old it is, or else leaves the titles to the search, and never fails the scan. `npm run audit:catalog` starts each chain from the same entries, but only of those whose metadata it has, which are the entries SeaDex lists and their prequels and sequels.

## Titles without a match

A title AniList answers every search for with an empty page is remembered under `no-match:v1:<kind>:<title>` and neither searched nor looked up in the ID list again for three days, so such titles do not hold up every daily scan. A 404 is not remembered, as AniList answers a search without matches with an empty page. Clearing the scanned data forgets them.

## Removed entries

AniList sometimes removes an entry, or merges it into another. When a successful answer to `warm`'s first metadata request leaves out the entries of saved title matches, `warm` asks for those entries once more, together. It drops the matches whose entry is still missing and looks their titles up again in the same scan, by TVDB ID and then by search. The second request is there because a saved match is not reconsidered while its entry exists: a match dropped over one incomplete answer could end on another entry for good. The lookup goes by the same evidence as a first one: a movie by its year and other titles in Radarr, and a series by the year its season 1 aired. So a series that loses its `TV` entry is searched by title rather than matched to a web short of another year. A lookup without a result is remembered like any other title without a match, so it is tried again after three days. A failed request drops nothing. A match made by hand stays, also when its entry is gone.

AniList's search can name an entry that an earlier metadata answer left out, for example one that AniList has restored since. `lookupTitle` then asks for that entry again: if AniList returns it, it can be matched like any other, and if not, the search's other answers count.

## Matching a title

A title lookup has a **kind** (`TitleKind`): `movie` for a Radarr title, `series` for a Sonarr one. A movie and a series in one library can share a title, so the lookups made while warming and the cached answers are both kept per kind. A series' answer stays under `lookup:v3:<title>`, the key from before lookups had a kind, and a movie's is under `movie-lookup:v2:<year>:<title>`. Its year is Radarr's, so two films of one title are looked up apart, and a movie matched under an earlier key, which knew no year, is looked up again.

`pickAniListSearchResult` ranks AniList's answers for the kind: the best title first, where a trailing "(TV)" in an AniList title is ignored, and for a movie a trailing "(Movie)" or "Movie" too, as AniList names the 2010 film "Fate/stay night: Unlimited Blade Works (Movie)". Among equally good titles a movie takes a `MOVIE` entry, then another entry of one episode. What is still level, and every series, goes by the year (a movie's in Radarr, else the one in the title), then a season format (`TV`, `TV_SHORT`, `ONA`), then the earliest entry.

Radarr's metadata tells films of nearly the same title apart (`MovieIdentity`). Of the entries with a title of the movie's, those within a year of Radarr's year, or without a year, come first; the year of slack is there because Radarr can date a film by a later release. The movie's title with its symbols then beats Radarr's original and alternative titles, and those beat the title without its symbols: "The Quintessential Quintuplets∽" is the 2023 special, whose native title Radarr gives, and not the 2022 film. Neither puts an entry in a season format of several episodes first, as those titles often include the series'. Where no entry fits the year, the title decides alone.

A movie AniList answers only a series for is matched to that series, until it is matched by hand. `titleFit` says whether one of an entry's titles is the title searched for, and `npm run audit:catalog` tells by it which movies a scan matches by title.

## Transport and quota

The transport groups up to ten `Page.media(id_in: ...)` fields per GraphQL request, each with at most 50 IDs. Each page costs one quota unit. The paced lane serializes scan lookups and metadata requests and reserves 2.1 seconds per unit from the start of the request. When a group would cut into the interactive reserve (or exceed 30 units in the last minute without quota headers), it sends the pages separately. A failed group, including an unreadable error response or a missing page, also falls back to individual requests. Cancellation stops retries. The cache receives the group only after every page succeeds. When pages arrive separately, each keeps its own response time for the 24-hour lifetime, including IDs omitted from that page.

Interactive searches from the manual-match dialog take a priority lane. The transport reads `X-RateLimit-Remaining` and `X-RateLimit-Reset` from responses. Within a quota window it keeps the lower of the local balance and the reported count, so a late search response cannot restore units spent by a newer request. Without a reset header the window ends one minute after the first count. While more than 10 quota units remain (counting the pages requested since the last answer) a search starts at once, without waiting for the queue or the pacing. With the quota unknown, low or rate-limited, a search waits its turn in the paced queue like a batch, and a search that started at once and must retry without that room left (after a 429, say) rejoins the queue for its retry, so it never starts beside the queue's head.

A 429 holds back both lanes for its `Retry-After`, until the reported reset time, or for an exponential delay, in that order of preference. Exhausted quota holds both lanes until the window ends. A 429 with a `Retry-After` ends the window no later than that, because the reset time is on AniList's clock: on a machine whose clock is behind, it would hold requests for as long as the clocks differ. Waiting requests check both deadlines again when they wake. Batch errors propagate to the caller. Only a successful response can mark an omitted ID as missing.

Pacing, backoff and the quota window are measured on a clock that stands still when the system clock is set back (`neverBack`), so none of them grows by the change. The dates of cache entries keep the system clock.

## The metadata cache

Cache writes mark `anilist_cache.json` dirty in memory instead of writing synchronously on every title and batch (the file is several megabytes). After the cache loads lazily into memory once per store, callers such as `/api/search-titles` (`cachedTitles`) see fresh in-memory updates immediately before disk flush. `save()` writes `anilist_cache.json` atomically off the event loop at most every 30 seconds on debounce and at scan end (`finally`), with the entries as they stand when its write's turn comes; a failed save keeps them dirty. `flush()` writes it synchronously on graceful shutdown. Metadata that a killed process had not flushed yet is requested again by the next scan. `clear()` discards unsaved writes and resets `anilist_cache.json` to `{}`.

Raw metadata and derived season/chain caches expire after 24 hours. Derived caches inherit the oldest raw metadata timestamp used, preventing reuse from extending stale metadata indefinitely. A newly required Sonarr season forces one relation refresh even for fresh raw data. Fully manual items skip automatic title matching and traversal, and use manual metadata for continuous episode offsets only when inferred matches agree with every explicit selection (`matchedChain` in the season layout).

## Searches from the manual-match dialog

The manual-match dialog's searches (`search`) are kept apart from that cache, in a short-lived in-memory search cache of the runtime: the 100 most recently used searches, keyed by the trimmed query, each answered from memory for 5 minutes without an AniList request. The least recently used search is forgotten first, a failed search is not kept, and a restart or a new runtime starts empty.

The dialog aborts its search in flight (`searchAniList` takes an `AbortSignal`) when a newer search starts, when the query is edited and when the dialog closes; an abandoned search shows no error and its answer never replaces a newer one. The server still finishes an abandoned AniList request, so the search cache answers it at once should the user come back to it.
