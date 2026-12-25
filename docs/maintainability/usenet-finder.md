# The Usenet finder: searching through Prowlarr

`server/usenet-search.ts` finds a Usenet copy of a source the hash indexers cannot provide: a private-tracker release (`files:<sha1>`), or a public info hash that every enabled hash indexer answered "no NZB" for and whose files SeaDex lists (`fileListSources` in `usenet-copies.ts`). A failed or still-processing hash lookup never qualifies.

The finder has two stages. The **search stage** (`searchSource`) sends one Newznab request per indexer and query (`searchIndexer` in `prowlarr.ts`: `GET /{id}/api?t=search&extended=1&limit=100`, key in `X-Api-Key`, 45-second timeout) and merges what it finds into the stored record; it costs no grab and may run in the background. The **verify stage** (`verifySource`) fetches candidates' NZBs through `prowlarrGrabNzb`, grades them with `gradeNzb` (`source-files.ts`), stores the bytes and writes each check at once.

`resolveSource` runs both for one caller. A search or check already running for a source is shared, and a foreground caller promotes a background search. When that search had already held an indexer back for its daily limit, the foreground caller searches once more and names that indexer (`alsoAsk`), so it is asked even when the record counts it as fresh. Search terms and ranking (`usenet-search-terms.ts`) and the state of a record (`usenet-search-state.ts`) are pure; `usenet-search-store.ts` owns persistence. `private-sources.ts` keeps only the private torrent lookup, which is unchanged.

## Private-tracker releases

SeaDex withholds the info hash of a torrent on a private tracker, but lists its files with their exact sizes. That list identifies the release (`private_sources`): its ID is `files:` and the SHA-1 of the sorted file names and sizes (`filesSourceId` in `server/source-files.ts`), without folders, so it can never be taken for an info hash. It is not part of `releaseIdentity` or of release changes.

- **Titles and sizes from a search only choose what to fetch.** The fetched file decides.
- **Torrent.** The `.torrent` must hold exactly the files SeaDex lists, no more and no fewer. qBittorrent receives that file itself, and the download is tracked under its real info hash.
- **NZB.** It is graded against the same list (see [Proof levels](#proof-levels)).
- **Tracker mode.** With only public trackers allowed, Prowlarr is never searched for a private-tracker release. A public release the hash indexers lack can still be searched by its file list.
- **Kept answers.** A found torrent is kept for 1 hour, no match for 30 minutes, a missing indexer for 5 minutes and a failure for 1 minute, in memory only.
- **Search titles** are cleaned as Sonarr cleans them for its own anime searches (`cleanSearchTitle`), since indexers are searched that way.
- **Links.** A candidate's link to its indexer page is left out when it leads to Prowlarr, to a download, or carries anything like a key (`infoUrl`). Tracker credentials stay in Prowlarr.

## Failures

Prowlarr failures carry a `scope`. `indexer` (429 with `Retry-After`, 410, 5xx, timeouts, a Newznab error document, any failure after a download redirect) affects that indexer only: it is recorded as not answered, its channel learns the outcome, and the other indexers go on. `prowlarr` (a refused Prowlarr key, an unreachable Prowlarr) fails the whole lookup, writes nothing, and is remembered in memory until its retry time; from then on a release without a record is `not_checked` again, so Upgrade plan searches it, and a stored result no longer carries the failure as its refresh error. Newznab codes 500 (request limit) and 501 (download limit reached) are read as `rate_limited`, for the hash indexers too. Error descriptions from an indexer are never copied into a message.

## Indexer list and private torrent lookup

`ProwlarrIndexerList.read` keeps one read under way per connection (`prowlarrFingerprint`): callers that ask through the runtime's fetch while the list is being read share that request and its answer, a failure included, and a failure is not kept, so the next read asks again.

The read belongs to none of them: a caller whose signal is cancelled, such as a scan, only stops waiting, and the request itself is cancelled once nobody waits for it any more, after which the next read sends its own. A read through another fetch, as a connection test may pass, sends its own request. `forget` drops the reads under way with the lists, and a read started before it caches nothing.

`resolvePrivateTorrent` (`private-sources.ts`) runs at most four lookups at once (`SEARCH_CONCURRENCY` in `PrivateTorrentCache`). An answer is kept, and a lookup under way shared, per Prowlarr connection, file list, tracker and torrent page, because two trackers can list the same files and each has to be asked.

A lookup searches at most four of the release's titles: when the SeaDex page names the tracker's torrent ID, in turn until a result links to that ID; when it names none, all at once, merged in title order with each result listed once, so the candidates are the ones the titles in turn would give. The ID pattern is compiled once per lookup.

## Search ladder

The common tokens of a source are the tokens (lower case, diacritics removed, split at every non-letter, non-digit) present in every main video file name; files in folders named like extras are left out. Every search title (`searchTitles`) is cleaned and ordered with the titles whose tokens are all common tokens first.

Each indexer gets at most four queries per source: A, the group and the first title; B, the first title alone with `minsize` and `maxsize` of 0.97 to 1.35 times the listed total; then the group with the second and the third title. A comes before B when the group's tokens are common tokens, B first otherwise. Without a group the queries are up to three sized titles; without a title, the sized group. No query names a category. A query goes to every active indexer at once, and the ladder stops after the first query that yields a strong candidate that is not already graded or rejected.

A result is plausible when its size is unknown or 0.97 to 1.35 times the listed total, and its title names the group as whole tokens (the group's tokens in a row, or the group without punctuation equal to one token or up to three adjacent tokens joined) or carries at least 60% of the common tokens. A strong candidate is plausible with a known size of 1.0 to 1.25 times the total.

Candidates rank by group match, name coverage, closeness to 1.08 times the total, then a reported file count that can hold every listed file, then a non-zero grab count; the file count never rejects. A record keeps 20 unchecked candidates at most, beside the checked and rejected ones, which it never drops. When an indexer has left Prowlarr's list, the next search drops its unchecked candidates, and with them those whose fetch failed; one whose NZB was unusable counts as checked until it may be fetched again.

## Proof levels

The NZB step's file list (`nzbFiles` for a stored NZB) gives every `<file>` of a validated NZB with the name and size its subject states (an unparsable subject gives an empty name) and the sum of its `<segment bytes>`. The ratio of a file is its segment bytes divided by its listed size. `gradeNzb` returns the first level that holds; the thresholds are named constants beside it.

| Level | Rule | Sent |
| --- | --- | --- |
| `exact` | Every listed video file appears with its base name and exact size in a subject (`nzbHasFiles`) | Automatically |
| `near_exact` | Every video file's base name appears, each ratio is within 1.005 to 1.06, and the ratios of video files of 64 MiB or more differ by at most 0.005 | Automatically, labelled near-exact |
| `probable` | At least three video files, and one ratio within 1.005 to 1.06, fixed by a partner of the largest video (at most 64 trials), gives every listed video size its own NZB file within 0.005 | Only when chosen and confirmed |
| `size_only` | All segment bytes divided by the total of all listed files is within 1.005 to 1.35 | Only when chosen and confirmed |
| `unverified` | None of these | Only when chosen and confirmed, with a warning that the sizes differ |

A subject gives a file name in Nyuu's form, `"name" yEnc (n/m) size`, bare without the quotes, or with the `yEnc` marker left out, as some indexers rebuild their NZBs (`Name.mkv (1/0)`).

Every check records the `NZB_GRADER_VERSION` that graded it (`grader`; absent means 1). Raise the version with any change that can grade a stored NZB differently: when the copy resolver or a search next handles the source, with its file list in hand, each check of an older version whose NZB is still kept is graded again from those bytes, keeping its time and spending no grab. A check whose NZB was evicted keeps its grade until a fetch replaces it.

A row names a chosen candidate by its entry ID (`nzb`), or one for each source by source ID; only a candidate that was fetched, graded and not rejected can be chosen, and only for the Usenet protocol. A release can have several sources (uploads or torrents), and the choice is for those that know the candidate and have no proven copy; a source with a proven copy keeps it, in the review and at acceptance alike. One NZB is never sent for two sources, since the other upload would then never be downloaded. The resolver reports why a choice cannot be sent (`nzbProblem`), and the row is blocked: a source does not know the candidate chosen for it (`unknown`), the same NZB would go out for two sources, counting proven copies and uploads already sent (`repeated`), or an upload is left without an NZB (`uploadWithout`). Every graded NZB is logged at INFO with its indexer, proof and lowest and highest ratio, so the ratios of exact matches can confirm the accepted range on the installation's own indexers.

## The Usenet copy resolver

`server/usenet-copies.ts` is the one place that decides where a Usenet copy of a release can come from: the hash indexers by torrent hash, the Prowlarr fallback for a hash they all lack, or Prowlarr alone for a private-tracker release. Availability (`usenetAvailability`), download review and acceptance (`planDownloads`), and the background sweep ask it through `resolveUsenetCopies`, one request per release with a named **intent**, and never combine hash lookups, fallback sources, search terms and Prowlarr results themselves.

The resolver's answer per release is the rows, their aggregate, whether Prowlarr found or may be searched for a copy, and the file-list sources a copy is checked against. `cancelCopyChecks` withdraws what `check` rows started, and `searchInBackground` is the sweep's search stage. Only the availability intents read Prowlarr's indexer list to report a private-tracker source as `not_configured`, because reading it may refresh it and a review or an acceptance never asks Prowlarr about such a release.

## What each caller may spend

A fetch counts as a grab on the indexer, so it runs only for a user action. The resolver holds this table as the budget of each intent:

| Caller (intent) | Searches | NZB fetches |
| --- | --- | --- |
| **Search Prowlarr** and **Search again** (availability `search` rows; `search`) | Always, every indexer | Up to 3, also when the source is `no_match` or `lookup_failed` |
| A single review (`buildDownloadPlan` with `kind: 'single'`; `single_review`) | Only without a fresh record | Up to 3, only while the source is `unverified` |
| **Check now** in release details and a bulk-review row (availability `verify` rows; `check`) | Only without a fresh record | 1, only while the source is `not_checked` or `unverified` |
| Any other availability row (`look`) | Never | Never |
| A bulk review, of any number of rows (`buildDownloadPlan` with `kind: 'bulk'`; `bulk_review`) | Never | Never |
| Acceptance of any plan (`acceptance`) | Never | Never |
| Background sweep (`sweep`, then `searchInBackground`) | Only when stale, counted | Never |
| Submission (not a lookup; `searchNzbBytes`) | Never | None, unless the stored bytes were evicted |

A walk stops at the first `exact` or `near_exact` candidate or at its limit. A candidate whose indexer is paused or out of fetches is skipped without an error, and the row carries the reason ("Daily NZB check limit reached for <indexer>. Next check at <time>."). An indexer-scope fetch failure marks the candidate `unavailable` until a retry time (at least a minute, `Retry-After` and the channel pause respected) and stops fetches from that indexer for the walk; the source is then `lookup_failed`, never `no_match`, unless another candidate is proven.

An `invalid_response`, whoever reported it, is the candidate's own fault: it is not fetched again for 7 days and the walk goes on. Any other Prowlarr-scope failure ends the walk. A bulk review sends its `verify` rows as `cancellable`; `cancelSourceCheck` (`cancel_verify` rows) drops a check still waiting for its slot, and a fetch already under way finishes and is stored.

## Freshness

(`searchRecordState`):

| Stored result | State | Fresh for |
| --- | --- | --- |
| A candidate proven (`exact`, `near_exact`) and not rejected | `available`, with `proof` | 30 days |
| A candidate whose fetch failed and may not be retried yet, none proven | `lookup_failed`, naming the indexer | 7 days; the candidate counts as unchecked again at its retry time |
| Candidates graded or rejected, none proven | `no_match`, with the candidates | 7 days |
| Candidates, none checked | `unverified` | 7 days |
| No candidate, an indexer did not answer | `lookup_failed`, naming the indexer | That indexer until its own retry time, at least one minute; the others as in the next row |
| No candidate, every indexer answered | `no_match` | Each indexer 1, 3, 7, then 30 days on its own consecutive absences |
| No record | `not_checked` | |

Freshness is judged per indexer. Each entry of a record's `indexers` holds the time of that indexer's last answer or failed attempt (`at`), its retry time after a failure (`retry_at`) and its run of absences (`absences`), which a failure or a skipped search leaves as it was. A record is stale once any enabled indexer is due or missing from it; the refresh asks only those (`ask`), merges their candidates and records what each answered (`recordOutcomes`), so a failing indexer never holds back the working ones.

With candidates, freshness counts from the later of `searched_at` and the latest grading. Without any, indexers whose waits are equally long are asked together, counted from the oldest of their answers, and an indexer added later takes over the run of the others, so indexers that all answer stay on one schedule. An indexer skipped for its daily limit keeps its earlier answer, marked `skipped`, and is due at once whatever the others answered. `searched_at` is the oldest answer of the record, leaving out skipped indexers; records of 3.6.3 and earlier have no mark, so in them an answer older than `searched_at` stands for one. `negative_streak` is the run of absences every enabled indexer shares, so it grows only once all of them have answered.

A failure dated later than now, of an indexer, an NZB fetch or Prowlarr itself, was dated before the system clock was set back, so it may be tried again at once (`retryDue`). This does not shorten a time Prowlarr gave: a search or check reads the indexer list first, and an indexer whose `disabledTill` is still ahead is paused and not asked, while a `Retry-After` is held by the scheduler's pause, which keeps the time it had left. An indexer list read later than now is read again for the same reason.

Records of 3.5.3 and earlier have no `absences` and no `retry_at` per indexer; they are read with the record's `negative_streak` and `retry_at`, which keeps their schedule. The record's own `retry_at` and `last_attempt_at` are still written, because earlier versions need them to read the file.

`aggregateHashStates` ranks `unverified` after `processing` and before `not_checked`. Availability (`usenetAvailability`) reads the store and never waits on Prowlarr; rows report `refreshing` while a search or check runs, and the response carries `prowlarr_usage` (fetches left and pauses per indexer).

## Usage counters and limits

The store counts searches and fetches per Prowlarr fingerprint and indexer in hourly buckets; an hour leaves the window 24 hours after it ends. Only background searches are counted, read with the slot in hand; their limit is `prowlarr_search_limit`, or half of the indexer's own query limit in Prowlarr when that is lower, and with `prowlarr_search_limit` at 0 that half alone. Every NZB fetch is counted, including a re-fetch for a submission, and the count is written before the request is sent; the limit is `prowlarr_fetch_limit`. 0 means no limit from Companion.

Prowlarr's limits are read from `baseSettings.queryLimit`, `grabLimit` and `limitsUnit` (Day = 0, Hour = 1 assumed from Prowlarr's source; an hourly figure counts 24 times). The grab limit is read but does not cap fetches; Prowlarr's own 429 pauses the channel. Changing the search limit, the background toggle or the tracker mode restarts the sweep; a changed fetch limit applies to the next fetch. Neither invalidates anything.

## Background search sweep

`usenet-prefetch.ts` runs the search stage after the hash sweep, when `prowlarr_background_search` is on, SABnzbd is configured, the download mode is not **Torrents only**, Prowlarr is enabled, and its indexer list, read once per sweep, has a Usenet indexer. It needs no hash indexer. The list it read is noted (`usenetIndexers`) before freshness is judged, so an indexer added in Prowlarr is asked by the next sweep.

The sweep walks the sources of the `prefetchPlan` order that qualify (`fileListSources`: private-tracker sources where the send routes' `lookupBlocked.file_list` allows them, and hashes the sweep found `no_match`), skips fresh or running ones, searches them at background priority, three at a time in that order, and starts no further source once every indexer has spent its searches; the sources left unstarted count as deferred. Sources searched at once never overspend an indexer, because each search is counted with the indexer's slot in hand.

The sweep never fetches. Progress is `usenet_prefetch.search` in `/api/status`. A finished stage stores and logs a summary (searched, with candidates, without, failed, deferred, queries per indexer), which `GET /api/prowlarr/search-status` returns with the expected searches for the current results; its `usenet_indexers` is null until the list has been read, because the route waits for nobody, and the page then names no number of indexers. A superseded sweep stores nothing.

## Outcome feedback

`settleImports` (`import-follow.ts`) runs with every new set of results. A ledger record with `provider: 'prowlarr'` and a `proof` other than `exact` is a mismatch when, for one of its library targets, a listed release of the target's group has the ownership `mismatched`, the library does not hold the release, and the part's library size differs from `local_size`, the size recorded when the download was sent. That size guard keeps an unrelated earlier release of the same group, or a result a scan of other titles left unchanged, from counting. Records sent before this change have no `local_size` (and no `proof`) and are never judged.

Sonarr imports a season file by file, and a scan can run in between, so the group's older files of the other episodes are no mismatch yet. A `mismatched` release therefore lists the library's bytes of the episodes that make it so (`mismatched_sizes`, known only with Sonarr's groups per episode), a send copies them onto its library target, and only a requested episode whose bytes differ from that copy counts. A release merged from several uploads lists the episodes of each (`episodes` on its `private_sources` or `torrent_files`), and a download asks only for those of its own upload, so each is confirmed or rejected by the files it brings.

A mismatch rejects the candidate (`rejectSearchCandidate`, written at once), sets the import state `mismatch` with "The downloaded files are not the release SeaDex lists; their sizes differ.", and is reported once through the import-problem notification. A mismatch is final. A rejected candidate is never ranked, checked or reported as available again; its source becomes `no_match` with its candidates, so **Search again** can try another. Detection needs file sizes, so it does nothing while **Check owned releases by file size** is off. If the rejection throws, the record is left for the next scan.

## Stored searches

`server/usenet-search-store.ts` owns `DATA_DIR/usenet_search.json` (version 1, mode `0600`, written beside its final name and renamed) and its journal `DATA_DIR/usenet_search.journal.jsonl` (mode `0600`): one search record per Prowlarr fingerprint and source, the hourly usage counters, and the latest sweep summary with the fingerprint it belongs to.

A candidate's download reference is only the `link` and `file` parameters of Prowlarr's download link; the path is rebuilt in memory with the configured key for each fetch, and a stored value that looks like it carries a key is refused. `link` is Prowlarr's encrypted form of the indexer's address and never reaches the browser or a log. The file is read on first use and validated field by field; invalid records and entries are dropped with a warning, and no parser message is logged, because it could quote part of a link.

A check, a rejection (`put` with `durable`), a counted fetch (`countFetch`, before the request is sent) and a removal of another connection's data are persisted before the call returns, so a fetch is never spent twice after a crash: each is appended to the journal as one JSON line instead of rewriting the snapshot, which runs to several megabytes. Each line carries a sequence number, and the snapshot records the last one it absorbed (`journal_seq`).

The snapshot is rewritten in the background at most every 30 seconds (a failed write retries after a minute), and synchronously by the runtime's `flush()` on graceful shutdown, together with the hash-indexer cache; a failed flush makes the process exit with code 1. The background rewrite writes and renames the file off the event loop (`replaceFileOffLoop` in `server/persistence.ts`, shared with the hash-indexer cache), but the snapshot is still turned into JSON in one synchronous `JSON.stringify` of the whole store on the timer; with a store of several megabytes that pause is the remaining event-loop cost of a rewrite. Each rewrite removes the journal it absorbed, except that a background rewrite keeps a journal appended to while it ran, for the next rewrite; a background rewrite that a synchronous flush overtook is dropped.

On load, the journal replays over the snapshot in order, skipping lines the snapshot already absorbed, so a journal left behind by an interrupted rewrite never rolls back newer state, and a line that does not parse, such as the torn last line of a killed process, is skipped. If an append fails, the snapshot is written at once instead.

Search-only updates, search counters and the sweep summary are not journaled; they reach disk with the next rewrite. Versions before the journal ignore it, so returning to one after a crash loses what was journaled since the last rewrite; a graceful shutdown leaves no journal.

`get` and `records` hand out copies for a caller that changes a record and puts it back; `peek` hands out the stored record itself, typed read-only (`PeekedRecord`), for a caller that only reads it. The search snapshot behind availability rows and the search-status route, the verify walk, the check whether a candidate may be sent, and the check whether a record holds a grade of an older grader all read through `peek`, so a status read copies no record. The store never changes a record in place: `put` and a replayed journal line each store a new one, so a record read earlier keeps what it said.

## Stored NZBs

Fetched NZBs live in `DATA_DIR/nzb_store/<sha256>.nzb.gz` (directory `0700`, files `0600`), gzipped at level 1 and named by the SHA-256 of the uncompressed bytes, written beside their final name and renamed. `storeNzb` compresses and writes off the event loop and resolves to the hash once the file is in place; it never rejects, and an NZB it could not write counts as evicted. The hash is computed once per stored NZB: a caller that already hashed the bytes passes the hash in. The same NZB stored twice at once is written once. Every graded NZB is stored, proven or not, so a candidate chosen later costs no second fetch. The store looks up file sizes on the first prune that needs them, after removing unreferenced files. Submission reads and inflates stored bytes asynchronously, then rechecks the connection and the selected proof. Regrading reads synchronously.

A read checks the hash and removes a file that fails; leftover temporary files are removed. A file no candidate names is removed after a 10-minute grace. Above the 256 MB budget, NZBs go oldest first by the latest check that names them, but one checked in the last 24 hours goes only above the 512 MB hard limit.

An evicted candidate keeps its check; submission (`searchNzbBytes`) then fetches it once more within the fetch limit and sends it only when it has the same SHA-256 or grades to the same proof against the source's file list. Otherwise the check is replaced, or dropped when nothing can be compared, and the review has to be run again.

## Invalidation and pruning

The runtime invalidates the finder (`SearchParts.invalidate`) at startup and whenever `prowlarr_enabled`, `prowlarr_url` or `prowlarr_key` changes. It cancels running searches and checks, discards their results, resets the Prowlarr channels (another Prowlarr numbers its indexers the same way), and keeps the records, counters, summary and NZBs of the configured URL and key only; everything goes when none is configured. Turning Prowlarr off alone therefore keeps its results. While the saved credentials cannot be read ([saved-data.md](saved-data.md#settings-and-credentials)), it drops nothing, as the missing key may come back; the hash lookups' cache does the same.

Each sweep start, including one that does not run, prunes records, with the NZBs only they name, whose source is neither a hash or private source of the current results nor the `source_hash` or `source_alias` of an active ledger record. A record is active until it is removed or settled: settled means imported when its import is followed, and finished in its client (`complete` or `seeding`) when it is not. When the ledger cannot be read, nothing is pruned. Earlier versions held Prowlarr results in memory only, so there is nothing to migrate.

## Where the rules come from

The finder exists because hash lookups miss many releases. In one library of 134 titles, measured on 26 November 2026, AnimeTosho and AmeNZB together had 69% of the listed torrents, and 27% of those of 64 GiB or more.

**Prowlarr's behavior** was read from its `develop` source and never checked against a running Prowlarr:

| Behavior | What follows from it |
| --- | --- |
| `/api/v1/search` returns an empty list when an indexer fails or is at its limit | Each indexer is asked on its own Newznab endpoint, so an empty answer means absence |
| `/{id}/api` accepts the key in `X-Api-Key`, and answers 429 with `Retry-After` for a disabled or limited indexer and 410 for one switched off | A failure belongs to one indexer |
| `/{id}/download` answers 410 itself for an indexer switched off, and for a torrent also when the release is gone | Only an NZB fetch reads Prowlarr's own 410 as an indexer switched off |
| A Usenet download redirects to the indexer and is counted as a grab | A failed fetch is the indexer's, and each fetch uses up its allowance |
| Results outside the requested categories are dropped | Searches name no category |
| `limitsUnit` is 0 for a day and 1 for an hour | Limits are converted to a day |

If the Newznab endpoint turns out not to work, the way out is `/api/v1/search` with one indexer per request, reading `/api/v1/indexerstatus` after an empty answer to tell a failure from absence.

**The size ratios** come from eight NZBs AnimeTosho posted. In seven of them, with 77 videos, the segment bytes were 1.030 to 1.032 times the file size and varied by at most 0.18% within a post. The eighth packed everything into one archive, where only the total can be compared. Other posters differ, so the accepted range is wider. The logged ratios of exact matches are there to check it.

**Left out on purpose:** NZBHydra2, NZBGet, checking articles or PAR2 files over NNTP, letting Sonarr or Radarr search and grab, and looking for public copies of private releases. Search by TVDB or TMDB ID is possible in Prowlarr, but scan results do not carry those IDs.
