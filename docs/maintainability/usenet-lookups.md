# Usenet lookups and the hash indexers

## Where lookups start

Usenet lookups for listed releases start in three places: the release details of an open season (the card's release actions in `frontend/src/release-actions.ts`), which posts to `/api/usenet/availability`, answered by `usenetAvailability` (`server/usenet-copies.ts`); the background sweep over the saved results (`prefetchPlan` in `server/usenet-prefetch.ts`); and bulk review.

Which releases Usenet may be asked about is decided by the send-routes module (`shared/send-routes.ts`, described in [Send routes](downloads.md#send-routes)), in pieces each place takes as it needs. The gate is `usenetReady`: a mode that sends to SABnzbd, with SABnzbd set up. `lookupBlocked` says whether each way of asking may be used: by hash only with an enabled hash indexer, and by file list only with Prowlarr allowed to search private trackers, unless Prowlarr's indexers are known to have no Usenet indexer. `usenetLookupBlocked` combines them for one release: never a release excluded for its episode numbering (`releaseForbidden`), then the gate, then `lookupBlocked` for its sources (by hash for a public hash, by file list for a private-tracker source).

Bulk review searches only the releases `usenetLookupBlocked` allows (`BrowserSendRoutes.usenetSearchable` in `frontend/src/send-routes.ts`). The server uses the pieces, not `usenetLookupBlocked`: the sweep's hash stage runs past the gate where `lookupBlocked.hash` allows it (`usenetPrefetchEligible`); its search stage runs past the gate with Prowlarr set up (`usenetSearchSweepEligible`, see [Background search sweep](usenet-finder.md#background-search-sweep)); and the Usenet copy resolver offers a private-tracker release's sources for a file-list search only where `lookupBlocked.file_list` allows it (`privateUsenetSources` in `server/usenet-copies.ts`), without the gate.

What the settings allow a source lookup is read once per resolver call, and once per sweep stage, into `SourceLookups` (`sourceLookups`), never for each release or hash. The server passes no coverage, so there `lookupBlocked.file_list` never reads a missing Usenet indexer; where the intent may read Prowlarr's indexer list and that list has no Usenet indexer, the resolver reports the source not configured. `prefetchPlan` leaves out releases excluded for their numbering.

Release details asks whenever the mode allows Usenet (`usenetAllowed`), so availability shows before SABnzbd is set up; neither it nor `usenetAvailability` asks about a release excluded for its numbering.

## What the hash indexers can answer

A hash match says which torrent an NZB was made from. It does not verify the bytes that arrive.

- **Order.** AnimeTosho is asked first, then AmeNZB. A release of several torrents is available only when each of them has an NZB. Its size and file count in release details are the totals over all of them, and a total is left out while one of them is unknown (`usenetTotals` in `frontend/src/usenet-review.ts`).
- **Absence.** A failed lookup is never reported as "no NZB".
- **AnimeTosho** needs no key. Its NZB can appear before the entry's own status is complete, so an entry with an NZB counts as available whatever its status.
- **AmeNZB** needs an account key, which it can tie to one IP address. Its hash search is documented but missing from its capabilities, so capabilities alone cannot test a key. Lookups leave out `healthy=1`, which would hide entries whose health is unknown.

Sources: [AnimeTosho's API](https://animetosho.net/about), [what AnimeTosho skips](https://animetosho.net/about/skip), [AmeNZB's API](https://amenzb.moe/wiki/amenzb/search-api) and the [NZB format](https://sabnzbd.org/wiki/extra/nzb-spec).

## The Usenet runtime

`server/usenet-runtime.ts` owns all Usenet state. A runtime builds the parts the Usenet modules run on and holds them: `HashLookupParts` (`usenet.ts`: the hash-indexer scheduler, the cache, and the lookups and refreshes under way), `SearchParts` (`usenet-search.ts`: the finder's scheduler, the search store, the searches and checks under way, failure and indexer state, and the file lists seen), `ProwlarrIndexerList` (`prowlarr.ts`: the indexer lists read recently per connection and the read under way for each, read through `read` and, without waiting, `known`), `PrivateTorrentCache` (`private-sources.ts`: found torrents, each forgotten once its answer has expired, by a timer set for the next expiry so that the last lookups' .torrent files do not stay in memory, lookups under way and their concurrency limit) and `SweepParts` (`usenet-prefetch.ts`: whether sweeps run, the sweep under way and its progress).

No Usenet module keeps mutable state of its own: each reads the parts of the runtime in use through `usenetParts()`, and only the runtime calls their lifecycle methods (`invalidate`, `retain`, `flush`, `discard`, the sweep's `start` and `stop`).

Every request to a hash indexer or to Prowlarr, connection tests included, goes through the runtime's `fetch` (`usenetParts().fetch`); the AnimeTosho, AmeNZB, Prowlarr and Newznab client functions take `fetch` as a required argument, so a call that leaves it out fails typecheck instead of reaching the network.

The runtime reacts to four events only: `createUsenetRuntime` (a fresh runtime with its own clock, fetch, data paths and pacing, put in use in place of the previous one, whose work is cancelled and whose stores write nothing they had pending, as a process that exits would), `configChanged(previous, config)` (no `previous` at startup), `resultsChanged(config, results, ledger, reason)`, and the server shutting down.

The runtime holds the settings keys that trigger each invalidation and their order (hash-indexer settings invalidate the lookups and reset the channel of an indexer whose connection changed or that is off; Prowlarr's URL, key or enablement invalidate the private torrent cache, then the search, then the indexer list; those or a changed Usenet eligibility setting sweep the saved results again), and the retention rule of both stores. Saving settings invalidates stored download plans after the runtime's invalidation.

Saving settings, startup, a finished scan, clearing scanned data (new results that are empty) and graceful shutdown talk only to the runtime; the real server creates one with sweeps switched on. The sweep after a finished scan and the one 30 seconds after startup (`sweepCommittedResults`) read the settings and the committed results when they start, never those the scan or the process started with, so settings saved in between hold for them. Graceful shutdown calls `shutdown()` before the server starts closing, which stops the sweep and keeps any other from starting, so no sweep starts lookups while requests under way finish; `flush()` writes both stores once the server closed.

Tests build a fresh runtime per test with `testUsenetRuntime` (`tests/support/usenet-runtime.ts`), which gives it its own data paths and unpaced schedulers, injects the fake hash indexers and Prowlarr as its `fetch`, and simulates a restart by replacing it on the same paths.

## Schedulers and running lookups

Usenet indexers are described once in `server/usenet-providers.ts` (label, settings keys, lookup, NZB fetch, connection test, entry-ID shape); the resolver, cache validation, settings invalidation, and connection tests read that registry. Request pacing, priorities, and channel pauses belong to `LookupScheduler` (`server/usenet-scheduler.ts`). Callers hand it a job through `schedule` and never hold a slot themselves: the scheduler takes the slot, runs the request under its wall-clock guard and cancellation, records the outcome for the channel, and frees the slot whether the request answered, failed, timed out, or was cancelled. A queued background job is promoted through the handle `schedule` returns.

Pacing is fixed when a scheduler is created. Each Usenet runtime has two instances that share nothing: the hash-indexer scheduler (`HashLookupParts` in `usenet.ts`) serves the hash indexers, one channel per provider ID, and the finder's scheduler (`SearchParts` in `usenet-search.ts`) serves Prowlarr's Usenet indexers, one channel `prowlarr:<indexer id>` per indexer, created on first use. A slow indexer search therefore never takes a slot from a hash lookup.

The hash lookups and the finder keep their running lookups in a `FlightTable` (`server/lookup-flights.ts`): a lookup already running for the same key is joined, a caller that is not background promotes it and every request it waits on, and a `LookupEpoch` that the owner invalidates when the connection changes cancels every lookup of the tables sharing it and marks what they learn afterwards as discarded. The same module holds the wall-clock guard the scheduler races against cancellation (`guarded`, `LookupGuardTimeout`) and the `WarningThrottle` that writes a repeated failure warning once a minute per subject. The Prowlarr file-list search is described in [the Usenet finder](usenet-finder.md).

## Pacing and pauses

Each scheduler instance assigns capacity only when a channel's pacing permits a request to start. Foreground requests precede queued background work, and background work never holds the reserved slots: the hash scheduler (`HASH_LOOKUP_PACING` in `usenet.ts`) has four slots with one reserved for foreground work, and the Prowlarr scheduler (`SEARCH_PACING` in `usenet-search.ts`) six with two reserved, so a multi-indexer setup is searched in one wave.

Each scheduler has two minimum intervals, measured from the last request that started on the channel. A foreground request, one someone waits on (Release details, Check or Refresh Usenet, Find on Usenet, a review's Usenet checks), starts 250 ms after it on a hash indexer and 200 ms after it on a Prowlarr indexer; a background sweep request starts no sooner than 2 seconds after it. The short foreground interval holds only while a channel is healthy.

Spacing adapts per channel: a `rate_limited` outcome multiplies the current background interval by 1.5, up to 15 seconds (concurrent failures widen it once), and while a channel is widened foreground and background requests alike wait the widened interval; every 20 consecutive answers take 10% off, and a channel narrowed to its background minimum goes back to the two minimums. Any failure restarts the count of answers. The adaptive interval lives in memory only, so a restart starts every channel at its minimums.

Rate limiting, or three consecutive transient failures, pauses that channel for all requests (30 seconds doubling to 10 minutes, or longer when `Retry-After` asks). Queued foreground lookups fail fast with the pause reason while other channels keep answering. Background lookups wait out the pause and retry. A Prowlarr indexer whose `status.disabledTill` lies in the future pauses its channel until then; the pause ends early once Prowlarr stops reporting it, unless failures of Companion's own requests extended it.

When the system clock is set back, spacing and pauses keep the time they had left when the scheduler last read the clock (`followClock`), so a lookup never waits for the clock to catch up. A pause until `disabledTill` keeps its end, which is Prowlarr's.

A hash indexer's pause belongs to its connection: when its address or key changes, or it is switched off, its channel alone goes back to its first state (`HashLookupParts.invalidate`), which ends the pause and drops the failure count and the widened interval, so the next lookup asks at once. Other settings and the other indexer's leave it alone. `usenetProviderPauses()` reports the pauses of both instances with each channel's label, which the sidebar and operation center show.

Only changes to provider URLs, keys, or enablement invalidate in-flight work, and results are discarded only for that invalidation epoch. A general configuration generation bump does not cancel lookups.

## The background sweep

Each prefetch sweep owns an epoch; superseded work cannot overwrite current progress. Sweeps order results by likely download (missing and partial, then upgrades, then owned best releases; each result's priority is read once before sorting), check best releases before alternatives, and skip excluded seasons and parts.

A sweep is pipelined (`SWEEP_CONCURRENCY`): its hash stage looks up four entries at a time and its search stage searches three sources at a time, each started in plan order, so work on independent indexers overlaps while every request still goes through its channel at background priority, with the 2-second background spacing, the adaptive widening and the pauses above. A superseded sweep starts nothing more, and what its entries and sources still running answer is not counted; the progress and the summary count each finished entry or source, so they come out as a sweep of one after the other would give them.

## Requests to an indexer

Availability requests validate canonical release identities before querying providers. Internal resolvers retain complete validated manifests for scope decisions. The public availability projection bounds filename lists and clears their completeness flag when names are omitted. NZB validation reads the standard nested segment structure and accepts the standard public declaration without resolving external entities.

`server/usenet-provider-types.ts` holds the two steps every Usenet indexer request goes through, and their types; both steps answer with what they read or a `NewznabFailure`, so each client keeps only how it builds its request URLs, reads its items and turns such a failure into its own error. Every Newznab search, an AmeNZB hash search or a search of one of Prowlarr's indexers, goes through `searchNewznab`: one GET on the configured origin without redirects, its status, a capped read, the XML, an error document (never an empty answer, whatever status it arrives with) and the feed items. It returns the items or a `NewznabFailure`: a failure code, safe text, `Retry-After` when given, and a scope (`indexer` or `prowlarr`, see [Failures](usenet-finder.md#failures)). Newznab error codes are read in one place, for searches, NZB fetches and Prowlarr downloads alike; `errorDocumentFailure` reads one sent in place of any file, such as a private tracker's .torrent.

The steps are built from bounded HTTP to a configured origin (`server/indexer-http.ts`: `originRequest`, the one transport classifier `transportFailure`, and `statusFailure`, which maps an unsuccessful status the same way for every client, 401 and 403 to `unauthorized`, 429 to `rate_limited`, 5xx to `server` and anything else to `invalid_response`) and Newznab and NZB XML reading (`server/newznab-xml.ts`), which AnimeTosho's JSON lookup and Prowlarr's own API also use.

The AmeNZB reader takes the entry ID from the GUID attribute or, failing that, from the link or enclosure. It reads the ID from the `.nzb` filename in a `getnzb` path or the single `id` parameter of a `t=get` request. The last path segment can hold the API key. The reader rejects any ID containing that key before the match reaches live availability, since the cache only sanitizes the copy it saves to disk. Retrieval builds a new request to the configured provider using the validated ID.

## Reading an NZB

Every NZB fetch, from AnimeTosho, AmeNZB or a Prowlarr grab, goes through one step, `readNzb`: it applies the 16 MiB cap to the body as sent and once decompressed, inflates a file-compressed NZB once, and reads the result once with `readNzbDocument` (`server/newznab-xml.ts`).

The single pass of `readNzbDocument` decodes the UTF-8 once, accepts only the standard NZB DOCTYPE and rejects entity declarations, validates and parses the XML once, reads a Newznab error document only when the root element is not `<nzb>` (and only where the error check always looked: a body of at most 512 KiB that starts with `<` and declares nothing), and validates every file and segment while it reads each file's name, stated size and summed segment bytes.

The name and stated size come from the file's subject, `"name" yEnc (1/3) size` or `[1/3] - name yEnc (1/3) size`, read in one pass over it (`subjectFile`), after the numeric character references the XML parser leaves alone are decoded, so that quotation marks written as `&#34;` or `&#x22;` delimit a name as `&quot;` does. Only subjects are decoded, once the document has been validated: a segment's byte count or number written as a reference is still refused. The subject is never read by one expression, which would backtrack quadratically over a long run of whitespace in a subject of any length.

`readNzb` returns the NZB bytes with that file list, or a `NewznabFailure` of the indexer; the finder grades a grabbed NZB from the file list without parsing the bytes again, and only NZBs read back from the store are parsed anew (`nzbFiles`).

After XML validation, plain NZB segment lists with decimal byte counts, positive segment numbers and nonempty message IDs can be reduced to their byte totals before parsing the file metadata. Lists with any other syntax go through the full parser. The lists are found by index (`compactSegments`) and the text before a standard DOCTYPE is checked token by token (`isProlog`), never by one expression over the document: an NZB can be written so that such an expression reads the same text again from every `<segments>` or tries every way of joining its comments.

## Freshness

Freshness intervals are 7 days for a usable source and 10 minutes for processing. For no match or deletion they grow with consecutive absences: 1 hour, 6 hours, 1 day, then 7 days. A match resets that count. Lookup failures retry after one minute, or after the provider pause if that is longer; a failure dated later than now, from before the system clock was set back, may be retried at once. The finder's stored retry times are not corrected that way, because some are Prowlarr's `disabledTill`.

An AnimeTosho entry without an NZB counts as processing only while its status is `processing` or it is under 48 hours old (or has no timestamp). Older entries are reported as no match, because AnimeTosho marks never-mirrored releases with status `unknown` indefinitely. AnimeTosho lookups use a 16 MiB response cap, because their per-file hashes and media info reach about 45 KB per file. AmeNZB lookups and capability probes keep the 512 KiB cap.

Public availability returns cached or unchecked snapshots immediately and coalesces missing or stale checks in the background. Requests that refresh the same hash at the same time, such as rows of one review or a review and an availability refresh beside it, share one walk of the hash indexers (`sharedRefresh` in `usenet.ts`); a refresh asked for after it has finished asks again. A refresh does not wait for a plain lookup already under way, which may be stuck: it replaces it, and whoever waited for the replaced lookup gets the refreshed answer. Only changed settings end a lookup without an answer, and a cancelled lookup is never stored.

Failed refreshes retain prior observations with retry state and an error. Observation timestamps reflect provider work, not cache access. Open reviews observe only their refreshing rows and retain cached data and choices until updated results arrive.

## The cache of provider answers

`server/usenet-cache.ts` owns `DATA_DIR/usenet_cache.json`, a versioned cache of provider observations. Records are scoped by provider, source hash, and a SHA-256 fingerprint of the provider URL and credentials. That fingerprint and the Prowlarr fingerprint that scopes the search store (`prowlarrFingerprint`) are computed once per address and key and kept for the 16 connections asked for last (`connectionSha256` in `server/fingerprint-memo.ts`), so a status read or an availability check over many sources hashes each connection once; the values are the same as before they were kept, so stored records still match. The file stores neither those credentials nor credential-bearing URLs or NZB payloads.

Cache reads do not rewrite the file, and incompatible provider configuration removes only the affected records. Each sweep, including one that does not run because the configuration is ineligible, prunes records for source hashes that the current results no longer reference. The 20,000-record safety limit evicts by oldest attempt, breaking ties in insertion order. At capacity the cache remembers the next 512 candidates, skips refreshed entries and discards the queue on pruning or an attempt that could change that order. Age alone never deletes an observation.

Successful provider observations are appended to `DATA_DIR/usenet_cache.journal.jsonl` before exposure, including on platforms that can terminate a process without shutdown hooks. The snapshot is rewritten atomically at most every 30 seconds by `compact`, which writes it off the event loop (`replaceFileOffLoop`; the snapshot is still serialized in one synchronous `JSON.stringify`), and synchronously by `flush` on graceful shutdown.

A rewrite first sets the journal aside as `usenet_cache.journal.absorbed.jsonl` (appending it to one an earlier failed or interrupted rewrite left), so observations made while the snapshot is written go to a fresh journal, and removes the set-aside journal once the snapshot holding it is on disk. A compaction that a shutdown flush overtook discards its own snapshot instead of replacing the newer one. On load, the set-aside journal and then the journal replay over the snapshot unless the snapshot record is newer, and a line torn by a killed process is skipped; each append begins with a newline, so a torn line never swallows the observation after it. If the append fails, the snapshot is written immediately instead. Failure metadata and pruning use the same batched snapshot writes.

Authoritative resolver and preflight calls await fresh-on-stale data rather than treating retained stale observations as a new successful check. For AnimeTosho and AmeNZB, the actual provider NZB is fetched and validated before SABnzbd submission. An NZB found through Prowlarr is sent from the NZB store instead, as it was checked (see [Stored NZBs](usenet-finder.md#stored-nzbs)).
