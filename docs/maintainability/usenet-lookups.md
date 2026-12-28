# Usenet lookups and the hash indexers

## Where lookups start

Usenet lookups for listed releases start in three places: the release details of an open season (the card's release actions in `frontend/src/release-actions.ts`), which posts to `/api/usenet/availability`, answered by `usenetAvailability` (`server/usenet-copies.ts`); the background sweep over the saved results (`prefetchPlan` in `server/usenet-prefetch.ts`); and bulk review.

Which releases Usenet may be asked about is decided by [Send routes](downloads.md#send-routes), in pieces each place takes as it needs. None of them asks about a release excluded for its episode numbering.

- **Bulk review** searches only the releases `usenetLookupBlocked` allows, which combines every check.
- **The sweep** runs only with a download mode that uses Usenet and SABnzbd set up (`usenetReady`). Its hash stage also needs `lookupBlocked.hash` to allow it, and its search stage needs Prowlarr (see [Background search sweep](usenet-finder.md#background-search-sweep)).
- **The Usenet copy resolver** (`server/usenet-copies.ts`) offers a private-tracker release's sources for a file-list search only where `lookupBlocked.file_list` allows it. It does not ask whether SABnzbd is set up.
- **Release details** asks whenever the mode allows Usenet (`usenetAllowed`), so availability shows before SABnzbd is set up.

The server does not tell these checks which indexers Prowlarr has. When Prowlarr's indexer list may be read and holds no Usenet indexer, the resolver reports the source as not configured.

## What the hash indexers can answer

A hash match says which torrent an NZB was made from. It does not verify the bytes that arrive.

- **Order.** AnimeTosho is asked first, then AmeNZB. A release of several torrents is available only when each of them has an NZB. Its size and file count in release details are the totals over all of them, and a total is left out while one of them is unknown (`usenetTotals` in `frontend/src/usenet-review.ts`).
- **Absence.** A failed lookup is never reported as "no NZB".
- **AnimeTosho** needs no key. Its NZB can appear before the entry's own status is complete, so an entry with an NZB counts as available whatever its status.
- **AmeNZB** needs an account key, which it can tie to one IP address. Its hash search is documented but missing from its capabilities, so capabilities alone cannot test a key. Lookups leave out `healthy=1`, which would hide entries whose health is unknown.

Sources: [AnimeTosho's API](https://animetosho.net/about), [what AnimeTosho skips](https://animetosho.net/about/skip), [AmeNZB's API](https://amenzb.moe/wiki/amenzb/search-api) and the [NZB format](https://sabnzbd.org/wiki/extra/nzb-spec).

## The Usenet runtime

`server/usenet-runtime.ts` owns all Usenet state, and each part of it is named in `UsenetParts`. No Usenet module keeps mutable state of its own: each reads the parts in use through `usenetParts()`, and only the runtime calls their lifecycle methods.

Every request to a hash indexer or to Prowlarr, connection tests included, goes through the runtime's `fetch`. The client functions take `fetch` as a required argument, so a call that leaves it out fails typecheck instead of reaching the network.

The runtime alone decides which settings invalidate what, in which order, and which sources the stores keep. Saving settings, startup, a finished scan, clearing scanned data and shutdown talk only to the runtime. A new runtime replaces the previous one, whose work is cancelled and whose stores write nothing they had pending, as a process that exits would.

The sweep after a finished scan and the one after startup (`sweepCommittedResults`) read the settings and the committed results when they start, never those the scan or the process started with, so settings saved in between hold for them.

A graceful shutdown calls `shutdown()` before the server starts closing, so no sweep starts lookups while requests under way finish. `flush()` writes both stores once the server has closed.

## Schedulers and running lookups

What differs between the hash indexers is described once, in `server/usenet-providers.ts`. Pacing, priorities and pauses belong to `LookupScheduler` (`server/usenet-scheduler.ts`). Callers hand it a job through `schedule` and never hold a slot themselves, so a slot is freed whether the request answered, failed, timed out or was cancelled.

The runtime has two schedulers that share nothing: one for the hash indexers, with a channel per provider, and one for the finder, with a channel per Prowlarr indexer. A slow indexer search therefore never takes a slot from a hash lookup.

The hash lookups and the finder keep their running lookups in a `FlightTable` (`server/lookup-flights.ts`). A lookup already running for the same key is joined, and a caller that is not background promotes it with every request it waits on. When a connection changes, its owner invalidates the `LookupEpoch`, which cancels the lookups under way and discards what they learn afterwards.

## Pacing and pauses

Foreground requests, those someone waits on, go before queued background work. Background work never holds the slots reserved for them, so a running sweep cannot make a person wait for a free slot. The hash indexers' limits are `DEFAULT_PACING` in `usenet-scheduler.ts`. The finder's are `SEARCH_PACING` in `usenet-search.ts`, with more slots, so that a setup with several indexers is searched in one wave.

A foreground request may start soon after the last request on its channel, a background one only after a longer interval. The short foreground interval holds only while the channel is healthy: a rate limit widens the interval for both, and answers in a row narrow it again. The widened interval lives in memory only, so a restart starts every channel at its minimums.

Rate limiting, or several transient failures in a row, pauses the channel for all requests, for longer when `Retry-After` asks. During a pause, foreground lookups fail fast with the reason while other channels keep answering, and background lookups wait and retry. A background search through Prowlarr waits only when it has no other indexer to ask (see [Background search sweep](usenet-finder.md#background-search-sweep)).

Fetching an NZB from AnimeTosho or AmeNZB for a send is a foreground request on the same channel. An indexer that limits downloads is therefore paused, and a send during any pause is refused before anything is asked, with the time to try again.

A Prowlarr indexer whose `status.disabledTill` lies in the future pauses its channel until then. The pause ends early once Prowlarr stops reporting it, and moves with the time Prowlarr reports, unless failures of Companion's own requests extended it.

When the system clock is set back, spacing and pauses keep the time they had left when the scheduler last read the clock (`followClock`), so a lookup never waits for the clock to catch up. A pause until `disabledTill` keeps its end, which is Prowlarr's.

A hash indexer's pause belongs to its connection. When its address or key changes, or it is switched off, its channel alone goes back to its first state, so the next lookup asks at once, also for a release whose lookup failed before. Other settings, and those of the other indexer, leave it alone.

## The background sweep

Each prefetch sweep owns an epoch; superseded work cannot overwrite current progress. Sweeps order results by likely download (missing and partial, then upgrades, then owned best releases; each result's priority is read once before sorting), check best releases before alternatives, and skip excluded seasons and parts.

A sweep works on several entries at a time (`SWEEP_CONCURRENCY`), so work on independent indexers overlaps while every request still goes through its channel at background priority. A superseded sweep starts nothing more, and what its entries and sources still running answer is not counted.

## Requests to an indexer

Availability requests check release identities before asking an indexer. The public answer limits its lists of file names and clears their completeness flag when names are left out; code inside the server gets the complete list.

Every Newznab search goes through `searchNewznab` and every NZB fetch through `readNzb` (`server/usenet-provider-types.ts`). Both answer with what they read or with a `NewznabFailure`, whose scope says whether the indexer or Prowlarr failed (see [Failures](usenet-finder.md#failures)). A Newznab error document is never taken for an empty answer, whatever status it arrives with.

Requests go only to the configured origin and follow no redirects (`server/indexer-http.ts`).

The path of an AmeNZB link can hold the API key. The reader takes the entry ID from the GUID attribute, or else from the link's `.nzb` file name or `id` parameter, and rejects any ID containing the key before the match reaches live availability, since the cache only sanitizes the copy it saves to disk. A fetch builds a new request to the configured provider from that ID.

## Reading an NZB

An NZB may hold at most 16 MiB, both as sent and once decompressed. Only the standard NZB DOCTYPE is accepted, and entity declarations are rejected.

A file's name and stated size come from its subject, `"name" yEnc (1/3) size` or `[1/3] - name yEnc (1/3) size`. Some subjects write their quotation marks as numeric character references (`&#34;`, `&#x22;`), which the XML parser leaves alone, so `readNzbDocument` decodes them. Only subjects are decoded: a segment's byte count or number written as a reference is refused.

Neither a subject nor the segment lists of a document are read by one regular expression. A long run of whitespace in a subject, or a document written for it, would make such an expression read the same text again and again (`subjectFile`, `compactSegments` in `server/newznab-xml.ts`).

## Freshness

Freshness intervals are 7 days for a usable source and 10 minutes for processing. For no match, which an entry the indexer deleted counts as, they grow with consecutive absences: 1 hour, 6 hours, 1 day, then 7 days. A match resets that count, and a refresh a person asks for (**Re-check**, **Refresh review**) starts the current interval again without lengthening it. Lookup failures retry after one minute, or after the provider pause if that is longer; a failure dated later than now, from before the system clock was set back, may be retried at once. The finder's stored failures follow the same rule ([usenet-finder.md](usenet-finder.md#freshness)).

When a send finds that the indexer no longer has the NZB (HTTP 404 or 410, Newznab code 300), its match becomes an absence. The indexer may go on listing the entry, so that entry counts as absent for a day, also in a refresh, and the next indexer is asked instead. This is kept in memory only.

An AnimeTosho entry without an NZB counts as processing only while its status is `processing` or it is under 48 hours old (or has no timestamp). Older entries are reported as no match, because AnimeTosho marks never-mirrored releases with status `unknown` indefinitely. AnimeTosho lookups use a 16 MiB response cap, because their per-file hashes and media info reach about 45 KB per file. AmeNZB lookups and capability probes keep the 512 KiB cap.

Public availability returns cached or unchecked snapshots immediately and coalesces missing or stale checks in the background. Requests that refresh the same hash at the same time, such as rows of one review or a review and an availability refresh beside it, share one walk of the hash indexers (`sharedRefresh` in `usenet.ts`); a refresh asked for after it has finished asks again. A refresh does not wait for a plain lookup already under way, which may be stuck: it replaces it, and whoever waited for the replaced lookup gets the refreshed answer. Only changed settings end a lookup without an answer, and a cancelled lookup is never stored.

Failed refreshes retain prior observations with retry state and an error. Observation timestamps reflect provider work, not cache access. Open reviews observe only their refreshing rows and retain cached data and choices until updated results arrive.

## The cache of provider answers

`server/usenet-cache.ts` owns `DATA_DIR/usenet_cache.json`, a versioned cache of provider observations. Records are scoped by provider, source hash, and a SHA-256 fingerprint of the provider URL and credentials (`providerFingerprint`). That value must not change, because stored records are matched by it. The file stores neither those credentials nor credential-bearing URLs or NZB payloads.

Cache reads do not rewrite the file, and a changed provider connection removes only the affected records. Each sweep, including one that does not run because the configuration is ineligible, prunes records for source hashes that the current results no longer reference. Empty results prune nothing. Above the 20,000-record safety limit the cache drops the records with the oldest attempts, 512 more than it has to so that it does not sort them again for every new one. Age alone never deletes an observation.

The file is a `DelayedFile` (`server/persistence.ts`), like the finder's store: it is rewritten off the event loop at most every 30 seconds, and synchronously by `flush` on graceful shutdown. Only the snapshot's one `JSON.stringify` runs on the event loop. A background write that a `flush` overtook never lands over the newer file, and a failed write is tried again after a minute. A crash loses the answers since the last rewrite, and the next sweep asks for them again.

Failed lookups are kept in memory only: a record is saved with its last answer, or not at all when it has none. The journals that 3.7.0 and earlier kept beside the file are removed on load without being read, and their `deleted` answers are read as no match.

Authoritative resolver and preflight calls await fresh-on-stale data rather than treating retained stale observations as a new successful check. For AnimeTosho and AmeNZB, the actual provider NZB is fetched and validated before SABnzbd submission. An NZB found through Prowlarr is sent from the NZB store instead, as it was checked (see [Stored NZBs](usenet-finder.md#stored-nzbs)).
