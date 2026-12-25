# Scans and scan comparison

## The scan coordinator

`server/scan-coordinator.ts` is the **scan coordinator**: the one owner of which scan runs and which waits. It holds admission (one scan at a time, `admit`), the queue of scans asked for (manual, scheduled, webhook and import follow-through), cancelling a scan or the Sonarr and Radarr writes and notifications it leaves running (`cancel`), the scan fields of the status (`statusFields`: the running scan's progress, `scan_revision`, `next_check` and `webhook_scan`), the automatic schedule and its file, and whether the scans are idle. Whether a scan runs has one source: a scan the coordinator admitted. Routes, the scheduler and the status read ask it to start, queue, cancel, report or say whether it is idle, and never hold scan state of their own.

Two questions tell whether scans are in the way, and each caller asks the one it needs by name: `scanning()` (a scan holds the lock) and `idle()` (no scan runs and no scan's Sonarr and Radarr writes or notifications are in flight; the scans are **busy** whenever they are not idle). The library routes ask `scanning()`, as a match or cleared data must not change what a running scan reads; so does import follow-through, which skips its check while a scan runs, and so does the manual scan route, which refuses with 409. Removing status tags waits for `idle()`, as it must not overlap a scan's writes to Sonarr, Radarr or Discord; installing an update first asks `scanning()`, to refuse at once with 409 while a scan runs, and then waits for `idle()`, as the restart would cut off the last scan's Sonarr and Radarr writes and notifications.

The queue's precedence lives in it and is tested through it (`tests/scan-coordinator.test.ts`): a manual scan (`startManual`) is refused while a scan runs. A full manual scan otherwise empties the queue and drops a pending scheduled run, as it scans what they would. When it drops a pending run it also saves the schedule file with `pending` cleared, so a restart does not run that scheduled scan either; a manual scan with no pending run leaves the file alone. A manual scan of one title (`isScopedScan`) leaves the queue and a pending scheduled run waiting, as it scans neither.

Webhooks and import follow-through queue the titles they name (`queueWebhook`, `queueImport`) and run as one scan of those titles once the 10-second debounce elapses, and an import never postpones a scan already due; a scheduled run that comes due while a scan runs or one is queued is held as pending, once, and runs when nothing runs or is queued, or in the queue's place as one full scan when the queue comes due first.

The scheduler's tick asks `runDue`, which starts what the schedule has due and then what the queue has due, with the starter it is given; it reads the clock and the configuration (the `readConfig` it is given) again before the queue's step, so a webhook scan that came due during a scheduled scan starts as soon as that scan ends, with the settings as they are saved by then. While the saved credentials cannot be read ([saved-data.md](saved-data.md#settings-and-credentials)), a tick starts nothing and the queue waits, and a manual scan is refused with the reason.

The coordinator takes webhook events already classified: `server/arr-webhook-events.ts` holds the Sonarr and Radarr event names the app acts on and sorts an event into `add`, `import`, `attention` (an import waits for a person, which brings the next import check forward) or `other` (`arrWebhookEvent`), so a new event type is added there alone.

Every change to what `statusFields` reports sends `liveChanged('status')`. The server uses one coordinator (`scanCoordinator()`); `createScanCoordinator()` puts a fresh one in use, as a new process has, which is how tests start from an idle scan, an empty queue and no schedule (`resetRuntimeForTests` does this with the other runtimes).

## The saved schedule

`scan_schedule_state.json` holds the automatic scan schedule's signature, next run and pending flag, so a restart keeps the next run and a missed run queued behind another scan. The scan coordinator writes it when the schedule becomes active, is edited or stops being active, when a run comes due while another scan runs or is queued, and when a scheduled scan starts and ends.

The schedule is active when automatic scans are on and the library is connected (`scheduleActive`). While the saved credentials cannot be read ([saved-data.md](saved-data.md#settings-and-credentials)), a library with a saved address counts as connected (`hasLibrary`): a restart or a settings save then keeps the next, pending and interrupted runs, which start once the credentials can be read, and still follows the schedule's settings, a skipped missed run included. Without a connected library the coordinator holds no next or pending run, and a restart drops an interrupted one. It saves that once if it held any, so an install with no library never creates the file.

The gate leaves the saved `scan_schedule` as it is: guided setup hides that setting and saves what was loaded, so loading it as off for an unconnected install would switch automatic scans off for good.

Connecting a library works the next run out from that moment. The signature covers the schedule's settings and not the instances, so editing or removing an instance while another stays connected moves nothing.

While a scheduled scan runs the file also says so (`running`), and the flag is cleared when the scan ends, fails or is cancelled. A restart that finds it set interrupted that scan and holds it as a pending run, which the schedule's missed-run setting runs once or skips like any other. The scan run for it is not marked as running, so a scan that takes the process down is repeated once and not at every start.

A write of the file that fails stops neither the scan it belongs to nor a settings save: the coordinator logs it once and writes the state again on every scheduler tick until it is saved, so a scheduled scan that came due still runs and an ended scan does not stay marked as running.

The next run (`nextScanTime` in `shared/scan-schedule.ts`) is looked for up to two weeks ahead, because a time the clocks skip is not run and the weekly time after it is seven days later. It is worked out when the schedule becomes active or is edited, when a run comes due, when a missed run is skipped, and once after a restart that finds none saved for an active schedule, never on every 5-second scheduler tick. A tick with nothing due therefore writes nothing, whether the schedule is active, is inactive, or has no next run, so an idle server leaves the disk alone.

## The scan service

The scan service resolves its dependencies once. Each run asks the coordinator in use to admit it, and reports its progress, commits, and hands its Sonarr and Radarr writes and notifications to the coordinator through the admitted scan; `assessment.ts` computes every season's recommendation of a title without I/O, in one `assessTitle` call per item.

A scan loads the SeaDex catalog, the library and, in reachable-tracker mode, Prowlarr's indexers at once under the scan's signal (`overlapStages`). Once the library is in, the scan reads the rules, builds the title requests and starts warming AniList, even if the catalog or indexers are still loading. Resolution waits for all three branches. The first failure stops the others and names the failed stage. A recoverable indexer error still uses the saved tracker coverage. The catalog (`seadexBest`) loads its first page, which gives the page count, then the others four at a time with `skipTotal=1`, and reads them back in page order, so it is the catalog a page-by-page load gives. Sonarr and Radarr adapters load independently.

Shared API contracts describe results and configuration, while `result-model.ts` decodes the saved results file, older shapes included, before it reaches API readers or download commands. A scan's results are of the saved shape already and are only finished (`finishResults`), never decoded.

## Scans of single titles and the recent catalog

Import webhook events are accepted only for titles already present in the results; add events are always accepted.

A manual scan request (`POST /api/scan`) may name a `library_key`, as a card does after its AniList match is saved or restored: `libraryKeyScope` (`server/library.ts`) turns it into the scan scope of that one item, and the request is refused, with no scan started, when the key is malformed (400) or names no instance of its kind or no title in the saved results (404).

Scans of single titles (webhooks, import follow-through, and these manual requests) reuse a catalog loaded within the last fifteen minutes and keep every other title's saved results as they were, also when the titles they name are all of an instance no longer in the settings, as a webhook queued just before the instance was removed names. Each scan service (`createScanService`) keeps its own recent catalog, timed by its `now` dependency.

A full scan within those fifteen minutes hands the held catalog to `seadexBest` (`server/catalog.ts`), which first asks SeaDex's PocketBase API, in two requests at once, for the most recently updated record and the record count of the `entries` collection and of the `torrents` collection (torrents live apart, and one can be edited, added or removed without its entry being updated). It reuses the catalog when all four equal what it recorded at the download: for the entries, the latest `updated` among the entries its pages listed and the first page's `totalItems`; for the torrents, the answer of a torrents freshness request made before the first page was read, so a torrent changed during the download is seen by the next check (counting the torrents the pages expand would not do, as a torrent no entry lists still counts in the collection). A different value, a page answer without them, or a failed check downloads the catalog as before; only the scan's cancellation stops it.

A catalog read from given pages (`loadPage`, as the catalog audit does) is checked only when a `checkFreshness` is given too. A catalog found unchanged is still held no longer than fifteen minutes after its download.

## Regressions

A regression (`describeRegression`) is a season that was best, and now is upgradable or has a part that is no longer settled, while the SeaDex listing is unchanged apart from notes and the library's groups or size changed. A part can stop being settled without an upgrade in its place: public-tracker mode has no public release for it, or the preferences rule out every release but the one the library held.

A regression is recorded as its own scan-history type, as an unseen change of kind `regression`, and replaces the wording of the upgrade notification for that season. A season with nothing offered in place of the lost release has no wanted part, so notifications announce its regression when a part has nothing offered (`hasUnignoredUnavailablePart` in `shared/download-plan.ts`), unless the user ignored the season or that part.

## What changed on SeaDex

What changed on SeaDex between two scans is answered by `listingChanges` (`server/seadex-listing.ts`), which compares the **SeaDex listing** (see `GLOSSARY.md`) of both seasons. It returns the release changes and the groups newly marked best (`newBest`).

Each part record of a scan carries its own listing (`seadex_listing`), which `seadexPartListing` takes from the part's catalog entry: every release of the entry with SeaDex's own best mark, its whole size and its public torrents, and the entry's notes. Nothing in it depends on the episodes Sonarr has, the files held, the tracker mode or the preferences. The release rows cannot serve instead: the part pick merges uploads whose files agree over Sonarr's episodes and shows a held private copy in place of a public one that does not fit the episode order, so rows appear, go or change upload with the library. A release that holds none of the season's episodes is in the listing too, so SeaDex's edits of it are reported. The browser is not sent the listing.

Copies of one release on several trackers are listed once: every video file of one is in the other, by size, and both hold the same regular episodes, so an extra such as a creditless opening or a bundled special does not make a second release. The episodes are read from the larger copy's file names alone. Without a regular episode, the specials must agree, and where no episode can be read, as in a movie, all the files must. The copy with a public torrent is the one listed, else SeaDex's first; an edit of another copy alone goes unreported. The others are saved with it (`copies`), as one of them can be the target: only the reason an ignore ended reads them (`editedReleases`, see [How a scan ends ignore rules](season-readers.md#how-a-scan-ends-ignore-rules)). Uploads on one tracker are never merged.

What the comparison corrects:

- When either scan ran in public-tracker mode, every release without a public torrent is left out on both sides. A part left with no release then reads as private only, whether or not the library holds a private one; what SeaDex edits in its notes is still reported.
- A part outside the preferences reads as listed, since SeaDex does list releases for it.
- A best group whose releases are all on different trackers, listed apart as their episodes differ, still counts as one release when another group replaces it (`release_replacement`).
- Releases of one group on one tracker are paired by a shared torrent, then by size, then in order, as a private release has no hash.

Results saved by 3.6.3 or earlier have no `seadex_listing`. When either season of a comparison lacks it, both are read from their release rows, so the first scan after an update reports nothing SeaDex did not change. That reading takes `listed_size` and `listedHashes` (`shared/download-plan.ts`) rather than `size` and `info_hashes`, which are those of the files taken; for results without `listed_size` (3.6.2 or earlier), `normalizeResults` adds up the files of the saved `torrent_files`, or else `private_sources`, then falls back on the size a narrowed selection kept and on `size`. Rows give a private-only part its notes only while the library holds it, so notes it gains or loses are then not reported. After a settings change that reading also keeps the best mark a release had, since where SeaDex marks no release the settings allow, the part pick marks the one they choose.

`tests/seadex-listing.test.ts` compares seasons assessed from one catalog under different libraries, Sonarr episodes and specials, preferences and tracker modes, and expects no change. A new episode that gives the season other parts or another AniList entry is still reported, as the season layout decides which entries are compared.

## What changed in the library

What changed on the library's side (`libraryChanges`: files that stopped matching a listed release, or no listed release fitting the preferences any more) is described by `server/scan-comparison.ts` from the results themselves, as are statuses, groups and sizes. History records it only where no release change says more; a notification adds it after the release changes, each named after its part, up to six lines. A notification names the lead option of each wanted part, as the upgrade plan does (ADR 0002). It says "new best release" only where that option's group is in `newBest` and the library holds no other files of that group; otherwise it says which held files differ from their listed release, or "upgrade available". Neither that wording nor the alternatives it lists come from an ignored or settled part. Ignores that last until SeaDex changes compare targets, not listings (ADR 0005).

## The scan comparison

`server/scan-comparison.ts` owns the comparison of a scan's results with the previous ones. The scan calls `compareScans` once, with the previous results, the new results and, for each season, whether the assessment settings changed since its instance was last judged and whether either scan ran in public-tracker mode, and passes the `ScanComparison` to the release-change store (`recordReleaseChanges`), then, with the ignores it ended added (`withEndedIgnores`), to scan history (`recordScanHistory`) and notifications (`autoNotifyNew`). None of them matches seasons or compares results itself.

A comparison says whether the scan is the first one and holds, for each current season, its previous season or none, whether the scan is a baseline for it (a first scan or changed settings), its release changes, the groups newly marked best, the library's changes and its regression (none in a baseline), and the previous seasons no current season matched, which history shows as removed.

The comparison also carries, for each current season, why each ignore on it or one of its parts ended in that scan (`endedIgnores`, one line each, such as "S01 no longer ignored: SeaDex's target changed"): history records the lines on the season's change, also when nothing else about it changed, for the History tab to show beside its release changes, and the notified list forgets those seasons (`forgetEndedIgnores`) once the last scan's notifications are done, whether or not this scan sends any.

A season is the previous season with the same `resultIdentity` (its `library_key`, or its source and AniList group, and its season number), or else the previous season with the same source, title and season whose own item is gone: a title re-added to Sonarr or Radarr under a new item ID. Titles are compared without case, punctuation and accents, in any script, and one made of symbols alone exactly. Each previous season is matched once, and seasons that share an identity are matched in order. The release-change store keeps its own key, `releaseResultIdentity`, and moves a re-added title's unseen changes to its new key. A failed or cancelled scan records history from the previous results compared with themselves. `commitResults` only writes the results.

The results are committed first, and everything a scan says about them is written after: the unseen release changes, the ended ignores, then history. A scan whose results cannot be saved therefore reports nothing, and the next scan finds the same differences once. A failed write of the release changes is logged and loses that scan's unseen changes, while history and notifications still name them.

A history entry holds at most 250 changes, which bounds the history file and `GET /api/history`: 30 scans are kept, and the file is rewritten whole on every scan. The changes are ordered by importance first (`SCAN_CHANGE_TYPES` in `shared/contracts.ts`: No longer best, Upgrade available, Resolved, Updated, Added, Removed), and within a type those that say why an ignore ended come first, so a scan that adds hundreds of titles leaves out bare additions and removals and not an upgrade or an ended ignore it found. `change_counts` saves how many changes of each type the scan found. The History tab reads its counts from there (`summarizeScan`), or from the listed changes for an entry saved without them, and says when changes were left out. A count in a scan's header jumps to its section only when changes of that type are listed; otherwise it is plain text. In the summary since the last visit, the changes left out are added to the counts by type, as no title is known for them.

`compareScans` indexes the previous results once, so comparing a whole library is one pass.
