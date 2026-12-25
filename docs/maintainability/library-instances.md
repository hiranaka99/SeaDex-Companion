# Sonarr and Radarr instances and library scope

## Instances

`shared/arr-instances.ts` presents the first Sonarr and Radarr (saved in their dedicated settings) and every additional instance (`arr_instances`) as one list, for the server and the browser alike. It is the one place either side asks which instance a result belongs to, its name and its download category per protocol (`instanceOf`, `sourceNameOf`, `downloadCategory`; `instanceFinder` reads the saved instances once where many results are asked about, as the download review does), and whether the library is connected (`libraryConnected`: any instance, primary or additional, with an address and a key). It reads the server's configuration or the browser's, whose keys are blanked: an instance is `configured` when its key is saved or reported as `*_key_configured`.

The first instance of each kind keeps the bare application name as its key prefix, so existing library keys (`Sonarr:item10`), result keys, and user rules stay valid. An additional instance prefixes them with its immutable identifier (`Sonarr@<id>:item10`, card key `<id>:<group>`), and its results carry `instance` and `instance_name`. A card key names the AniList entry, not the title, so titles of one instance, and of the first Sonarr and the first Radarr, share a card when they are matched to one entry. Scan errors are keyed by instance name, which is why names are unique and cannot be `Sonarr` or `Radarr`. A result keeps the name its instance had when it was scanned, so a scan finds the results of an instance it could not reach by identifier: renaming an instance loses none of them.

Download categories are resolved from the instance of the result, never from the application kind alone; the interface names the category the server will send, and says a release is sent without a category when that category is blank or its instance no longer exists.

API keys of additional instances live in the same encrypted payload as the other credentials, under `arr_instance_keys`. The public configuration returns each instance with an empty key and a `key_configured` flag; a blank key in an update keeps the stored one.

## Library scope

A library scope is applied while loading an instance, before any per-title request. Tag labels are resolved to IDs once per load, and only when the scope names tags; the tag request is in flight together with the series or movie read, whole list or titles by ID, and the load returns the tags each instance resolved (`LibraryLoad.tags`, by instance ID) so later work in the scan need not read them again. A scope whose tags cannot be read fails that source rather than scanning everything. Titles outside the scope are returned separately with their tags, only so stale status tags can be removed from them.

A scoped scan (a webhook, an import or a manual rescan of some titles) that names at most `DIRECT_READ_LIMIT` (10) titles of an instance reads each by its ID (`/series/:id`, `/movie/:id`) instead of the whole series or movie list, and holds it to the scope the same way; a title the instance answers with HTTP 404 is left out as the whole list would leave it out, so its results are dropped without an integration error. Only the named titles are then known to be left out, by the scope or as unreleased, so only their stale status tags are removed. A scan naming more titles reads the whole list once.

## Reading Sonarr

Each Sonarr address's API root (`/api/v3` or `/api/v5`, as its `/api` advertises) is remembered for 10 minutes in `server/arr-urls.ts`, so scans, status-tag syncs, import checks and connection tests ask for it once between them; callers that ask with the same API key while the probe runs share it. A caller with another key sends its own, so a connection test of a mistyped key never fails a scan. The shared probe runs outside any scan's request context, under the request timeout alone, and each caller stops waiting for it when its own scan is cancelled, so cancelling one scan never fails another caller's lookup. Saving the configuration forgets every root.

Sonarr reads go through `withArrApi` (`server/library.ts`), which forgets that address's root when a read fails with HTTP 404, so an upgraded Sonarr is asked again; a read of one title by its ID that finds it missing (`apiResource`, as a webhook scan for a deleted series does) answers null and keeps the root. A failed probe, such as an unsupported version, is not remembered.

Sonarr reads follow redirects within the same origin, but writes (`arrWrite`) and Radarr reads follow none. A Sonarr entered without its URL base, which redirects to it, would therefore be scanned while its status tags and monitoring changes are refused. The connection test (`testArrInstance` in `server/integration-tests.ts`) follows such a redirect for both kinds and fails with the full address to enter. The API key is never sent to another origin.

Sonarr episodes are requested for eight series at a time, each series in one request with its episode files inline (`includeEpisodeFile=true` on API v3 and `includeSubresources=episodeFile` on API v5); only a series where some episode has a file ID but no inline file also asks for its episode files (`/episodefile`), and its library item is the same either way. The library keeps Sonarr's order.
