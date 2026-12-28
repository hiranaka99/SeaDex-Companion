# AniList lookups and cache

## Requests and warming

`server/anilist.ts` owns AniList lookups, their transport and the metadata cache. The scan builds one `AniListTitleRequest` per library title from the user rules, once, and passes the same requests to `warm` and then, title by title, to `resolveTitle`. How a request is keyed stays inside `server/anilist.ts`, and both walk a chain the same way (`sequelWalk`), so what warming loads is what resolving looks for. No caller builds warming's keys.

`warm` loads the scan's metadata upfront in shared batches, and starts while the catalog and indexers still load. For an expired chain, `cachedSequelIds` also follows the old `SEQUEL` links to collect intermediate entries such as movies that the season list leaves out. Those IDs only guide prefetching.

The whole scan has one freshness cutoff, taken once its sources are ready. Every title is resolved against it (`warmedAt`), so a later title cannot start a series of individual refreshes as the clock advances. Cache writes keep the actual fetch times, and the next scan checks expiry afresh.

A chain's entries come in the order the walk finds them. Two neighbours change places when AniList names the second as the first's prequel and dates it earlier: *.hack//SIGN* (2002) has *Roots* (2006) as a direct sequel and reaches *Legend of the Twilight* (2003), the prequel of *Roots*, only through an OVA. AniList's links or years alone do not decide it. It names the 2017 web series of *Gundam Build Fighters* as the prequel of the 2014 season, and ordering whole chains by year renumbers *Monogatari*, whose seasons are matched by those numbers when the library does not show Season 1.

A fresh chain that misses a Sonarr season its title must reach is refreshed once, together with every other such chain and not title by title.

## Matching a series by its TVDB ID

AniList charges one quota unit per search, also when several searches share one request, so a library searched title by title takes 2.1 seconds each. A Sonarr series therefore brings its TVDB ID (`tvdb_id` on the library item, `tvdbId` on the request), and `warm` first looks the series that have no saved match up in [Fribb's anime-lists](https://github.com/Fribb/anime-lists), whose AniList IDs load 50 to a quota unit with the scan's other metadata.

`server/anime-ids.ts` owns that list. `firstSeasonIds` keeps, for each TVDB ID, the one AniList entry the list gives for the start of season 1: a `TV` entry, or an `ONA` one where there is no `TV` entry, without an episode offset. A series with several such entries is left out, as the list does not say which one the chain starts from.

The list numbers the seasons of some series differently from Sonarr: it has the 2011 web short of *Wish Upon the Pleiades* as season 1 and the 2015 series as season 2, while Sonarr files the short under specials. So behind an `ONA` entry `firstSeasonIds` also keeps the series' `TV` entries of later seasons, and `firstSeasonMedia` takes the one whose AniList year is nearest the year Sonarr's season 1 first aired (`firstSeasonYear`). The `ONA` entry keeps a tie, and an unknown year counts as one year off, so a `TV` entry replaces it only on better evidence: *Hentatsu*, whose web short is Sonarr's season 1, keeps it.

The match is saved under the title's lookup key like a search's answer, so it is made once and a title already matched moves only when AniList removes its entry (see "Removed entries"). A series is searched by title as before when the list does not hold it, when AniList has no entry under the ID or gives it a format no season has, or when two series of one title have different IDs. A movie is always searched.

`createSeriesIds` downloads the list only when a scan has a series to match, and keeps what `firstSeasonIds` made of it for seven days in `anime_ids.json`. A failed download uses the saved list however old it is, or else leaves the titles to the search, and never fails the scan. `npm run audit:catalog` starts each chain from the same entries, but only of those whose metadata it has, which are the entries SeaDex lists and their prequels and sequels.

## Titles without a match

A title AniList answers every search for with an empty page is remembered under `no-match:v1:<kind>:<title>` and neither searched nor looked up in the ID list again for three days, so such titles do not hold up every daily scan. Clearing the scanned data forgets them.

## Removed entries

AniList sometimes removes an entry, or merges it into another. When a successful answer to `warm`'s first metadata request leaves out the entries of saved title matches, `warm` asks for those entries once more, together. It drops the matches whose entry is still missing and looks their titles up again in the same scan, by TVDB ID and then by search. The second request is there because a saved match is not reconsidered while its entry exists: a match dropped over one incomplete answer could end on another entry for good. The lookup goes by the same evidence as a first one: a movie by its year and other titles in Radarr, and a series by the year its season 1 aired. So a series that loses its `TV` entry is searched by title rather than matched to a web short of another year. A lookup without a result is remembered like any other title without a match, so it is tried again after three days. A failed request drops nothing. A match made by hand stays, also when its entry is gone.

AniList's search can name an entry that an earlier metadata answer left out, for example one that AniList has restored since. `lookupTitle` then asks for that entry again: if AniList returns it, it can be matched like any other, and if not, the search's other answers count.

## Matching a title

A title lookup has a **kind** (`TitleKind`): `movie` for a Radarr title, `series` for a Sonarr one. A movie and a series in one library can share a title, so the lookups made while warming and the cached answers are both kept per kind. A series' answer stays under `lookup:v3:<title>`, the key from before lookups had a kind, and a movie's is under `movie-lookup:v2:<year>:<title>`. Its year is Radarr's, so two films of one title are looked up apart, and a movie matched under an earlier key, which knew no year, is looked up again.

`pickAniListSearchResult` ranks AniList's answers for the kind: the best title first, where a trailing "(TV)" in an AniList title is ignored, and for a movie a trailing "(Movie)" or "Movie" too, as AniList names the 2010 film "Fate/stay night: Unlimited Blade Works (Movie)". Among equally good titles a movie takes a `MOVIE` entry, then another entry of one episode. What is still level, and every series, goes by the year (a movie's in Radarr, else the one in the title), then a season format (`TV`, `TV_SHORT`, `ONA`), then the earliest entry.

Radarr's metadata tells films of nearly the same title apart (`MovieIdentity`). Of the entries with a title of the movie's, those within a year of Radarr's year, or without a year, come first; the year of slack is there because Radarr can date a film by a later release. The movie's title with its symbols then beats Radarr's original and alternative titles, and those beat the title without its symbols: "The Quintessential Quintuplets∽" is the 2023 special, whose native title Radarr gives, and not the 2022 film. Neither puts an entry in a season format of several episodes first, as those titles often include the series'. Where no entry fits the year, the title decides alone.

A movie AniList answers only a series for is matched to that series, until it is matched by hand. `titleFit` says whether one of an entry's titles is the title searched for, and `npm run audit:catalog` tells by it which movies a scan matches by title.

## Transport and quota

AniList charges one quota unit per `Page`, not per request, so a request groups several pages of IDs and is paced by how many it holds. A failed or incomplete group falls back to single pages, and the cache takes a group only when every page succeeds. Only a successful response can mark an omitted ID as missing.

Searches from the manual-match dialog take a priority lane: while enough quota remains, one starts at once, beside the paced queue that holds the scan's requests. A search that must retry without that room left (after a 429, say) rejoins the queue, so it never starts beside the queue's head.

Within a quota window the transport keeps the lower of the local balance and the count AniList reports, so a late search response cannot restore units spent by a newer request.

A 429 holds back both lanes. One with a `Retry-After` ends the quota window no later than that, because the reported reset time is on AniList's clock: on a machine whose clock is behind, it would hold requests for as long as the clocks differ.

Pacing, backoff and the quota window are measured on a clock that stands still when the system clock is set back (`neverBack`), so none of them grows by the change. The dates of cache entries keep the system clock, and what warming loaded up to the scan's cutoff counts as fresh for that scan also when the clock is set back before every title is resolved.

## The metadata cache

`anilist_cache.json` is several megabytes, so a cache write only changes the entries in memory, where every reader sees it at once. `save()` writes the file off the event loop from time to time during a scan and at its end, and a graceful shutdown writes what is left. A killed process loses only the metadata it had not written yet, and the next scan requests that again.

Raw metadata and the chains derived from it expire after 24 hours. A chain inherits the oldest raw metadata timestamp used, preventing reuse from extending stale metadata indefinitely. A newly required Sonarr season forces one relation refresh even for fresh raw data. Fully manual items skip automatic title matching and traversal, and use manual metadata for continuous episode offsets only when inferred matches agree with every explicit selection (`matchedChain` in the season layout).

## Searches from the manual-match dialog

The manual-match dialog's searches (`search`) are kept apart from that cache, in a short-lived in-memory search cache. When a newer search starts or the dialog closes, the server still finishes the abandoned AniList request, so the search cache answers it at once should the user come back to it.
