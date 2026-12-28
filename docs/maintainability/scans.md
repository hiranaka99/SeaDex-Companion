# Scans and scan comparison

## The scan coordinator

`server/scan-coordinator.ts` is the **scan coordinator**: the one owner of which scan runs and which waits, of the scan fields in the status, and of the automatic schedule and its file. Routes, the scheduler and the status read ask it to start, queue, cancel, report or say whether it is idle, and never hold scan state of their own.

Two questions tell whether scans are in the way, and each caller asks the one it needs by name: `scanning()` (a scan holds the lock) and `idle()` (no scan runs and no scan's Sonarr and Radarr writes or notifications are in flight; the scans are **busy** whenever they are not idle). The library routes ask `scanning()`, as a match or cleared data must not change what a running scan reads; so does import follow-through, which skips its check while a scan runs, and so does the manual scan route, which refuses with 409. Removing status tags waits for `idle()`, as it must not overlap a scan's writes to Sonarr, Radarr or Discord; installing an update asks `scanning()`, to refuse at once with 409 while a scan runs, and then waits for that work (`postScanSettled`), as the restart would cut it off.

While an update installs the coordinator admits no scan (`updateInstalling()` in `server/lifecycle.ts`), and a manual one is refused with 409 and that reason. A scheduled run that comes due waits, as it does behind another scan, and so does the queue. They run on the first tick after an install that failed. The queue is in memory only: titles still queued when the server stops are read by the next full scan.

The queue's precedence lives in it and is tested through it (`tests/scan-coordinator.test.ts`): a manual scan (`startManual`) is refused while a scan runs. A full manual scan otherwise takes the queued titles and moves a scheduled run already due to its next time, as it scans what they would. A manual scan of one title (`isScopedScan`) leaves both waiting, as it scans neither.

Webhooks and import follow-through queue the titles they name (`queueWebhook`, `queueImport`) and run as one scan of those titles once the 10-second debounce elapses, and an import never postpones a scan already due; a scheduled run that comes due while a scan runs or one is queued waits, and runs once nothing runs and the debounce has elapsed, in the queue's place as one full scan.

The titles a scan takes from the queue stay the coordinator's until that scan says it read them (`titlesRead`, after its results are saved). Those it did not read go back: all of them after a failure, and those of the instances that were down after a partial scan. They are tried again after a few minutes and for as long as it takes, since nothing else brings a new title in before the next full scan, which may be a day away or switched off. Cancelling a scan of queued titles drops them, as the person stopped that very scan; cancelling a full scan that had taken them does not. A retry that fails leaves no scan history entry, as the retries of one long outage would push out the 30 scans it keeps.

The scheduler's tick asks `runDue`, which starts what the schedule has due and then what the queue has due, with the starter it is given; it reads the clock and the configuration (the `readConfig` it is given) again before the queue's step, so a webhook scan that came due during a scheduled scan starts as soon as that scan ends, with the settings as they are saved by then. While the saved credentials cannot be read ([saved-data.md](saved-data.md#settings-and-credentials)), a tick starts nothing and the queue waits, and a manual scan is refused with the reason.

The coordinator takes webhook events already classified: `server/arr-webhook-events.ts` holds the Sonarr and Radarr event names the app acts on and sorts an event into `add`, `import`, `attention` (an import waits for a person, which brings the next import check forward) or `other` (`arrWebhookEvent`), so a new event type is added there alone.

Tests start from an idle scan, an empty queue and no schedule by putting a fresh coordinator in use (`createScanCoordinator()`, which `resetRuntimeForTests` calls).

## The saved schedule

`scan_schedule_state.json` holds the automatic scan schedule's signature and next run, so a restart keeps the next run. A next run in the past is a due one: it stays there until its scan starts, so a run that waits behind another scan, or was missed while the server was off, runs once. The scan coordinator writes the file when the schedule becomes active, is edited or stops being active, and as a scheduled scan starts or a full manual scan takes the place of a due one. A scheduled scan that a restart interrupts is not repeated.

Files saved by 3.7.0 or earlier may hold `pending: true` for a run that waited, read as due now, and `queued` and `running`, which are ignored. Their signature holds the former missed-run setting. `scheduleSignature` keeps its default there, and a saved `skip` is read as that default, so the update moves no next run.

The schedule is active when automatic scans are on and the library is connected (`scheduleActive`). While the saved credentials cannot be read ([saved-data.md](saved-data.md#settings-and-credentials)), a library with a saved address counts as connected (`hasLibrary`): a restart or a settings save then keeps the next run, which starts once the credentials can be read, and still follows the schedule's settings. When `config.json` itself cannot be read at the start, the saved state is taken over as it is, and the schedule's settings apply to it once they can be read. Without a connected library the coordinator holds no next run. It saves that once if it held one, so an install with no library never creates the file.

The gate leaves the saved `scan_schedule` as it is: guided setup hides that setting and saves what was loaded, so loading it as off for an unconnected install would switch automatic scans off for good.

Connecting a library works the next run out from that moment. The signature covers the schedule's settings and not the instances, so editing or removing an instance while another stays connected moves nothing.

A write of the file that fails stops neither the scan it belongs to nor a settings save: the coordinator logs it, and the next change of the schedule writes the file again.

The next run (`nextScanTime` in `shared/scan-schedule.ts`) is looked for up to two weeks ahead, because a time the clocks skip is not run and the weekly time after it is seven days later. It is worked out when the schedule becomes active or is edited, when a scheduled scan starts or a full manual scan takes its place, and after a restart that finds none saved for an active schedule, never on every 5-second scheduler tick. An active schedule always has a next run. A tick with nothing due therefore writes nothing, so an idle server leaves the disk alone.

## The scan service

Each run asks the coordinator in use to admit it. Through the admitted scan it reports its progress and hands over its Sonarr and Radarr writes and its notifications.

A scan loads the SeaDex catalog, the library and, in reachable-tracker mode, Prowlarr's indexers at once under the scan's signal (`overlapStages`). Once the library is in, the scan reads the rules, builds the title requests and starts warming AniList, even if the catalog or indexers are still loading. Resolution waits for all three branches. The first failure stops the others and names the failed stage. A recoverable indexer error still uses the saved tracker coverage. The catalog (`seadexBest`) loads its first page, which gives the page count, then the others four at a time with `skipTotal=1`, and reads them back in page order, so it is the catalog a page-by-page load gives. Sonarr and Radarr adapters load independently.

`result-model.ts` decodes the saved results file, older shapes included, before it reaches API readers or download commands. A scan's own results are of the saved shape already and only have their split seasons linked, never decoded.

## Scans of single titles and the recent catalog

Import webhook events are accepted only for titles already present in the results or read by the scan that runs, which may have asked Sonarr before the import; add events are always accepted.

A manual scan request (`POST /api/scan`) may name a `library_key`, as a card does after its AniList match is saved or restored: `libraryKeyScope` (`server/library.ts`) turns it into the scan scope of that one item, and the request is refused, with no scan started, when the key is malformed (400) or names no instance of its kind or no title in the saved results (404).

Scans of single titles (webhooks, import follow-through, and these manual requests) reuse a catalog loaded within the last fifteen minutes and keep every other title's saved results as they were, also when the titles they name are all of an instance no longer in the settings, as a webhook queued just before the instance was removed names. Each scan service (`createScanService`) keeps its own recent catalog, timed by its `now` dependency.

## Regressions

A regression (`describeRegression`) is a season that was best, and now is upgradable or has a part that is no longer settled, while the SeaDex listing is unchanged apart from notes and the library's groups or size changed. A part can stop being settled without an upgrade in its place: public-tracker mode has no public release for it, or the preferences rule out every release but the one the library held.

A regression is recorded as its own scan-history type, as an unseen change of kind `regression`, and replaces the wording of the upgrade notification for that season. A season with nothing offered in place of the lost release has no wanted part, so notifications announce its regression when a part has nothing offered (`hasUnignoredUnavailablePart` in `shared/download-plan.ts`), unless the user ignored the season or that part.

Only the scan that finds a regression can tell that there was one. Until Discord has accepted its message, the regression therefore waits in the notified list (`unsentRegression` in `server/notified-upgrades.ts`), also when the scan was partial or its notifications failed or were cancelled. It is dropped when the season is best again, is ignored or leaves the results, and when a scan finds notifications switched off.

## What changed on SeaDex

What changed on SeaDex between two scans is answered by `listingChanges` (`server/seadex-listing.ts`), which compares the **SeaDex listing** (see `GLOSSARY.md`) of both seasons. It returns the release changes and the groups newly marked best (`newBest`).

Each part record of a scan carries its own listing (`seadex_listing`), which `seadexPartListing` takes from the part's catalog entry: every release of the entry with SeaDex's own best mark, its whole size and its public torrents, and the entry's notes. Nothing in it depends on the episodes Sonarr has, the files held, the tracker mode or the preferences. The release rows cannot serve instead: the part pick merges uploads whose files agree over Sonarr's episodes and shows a held private copy in place of a public one that does not fit the episode order, so rows appear, go or change upload with the library. A release that holds none of the season's episodes is in the listing too, so SeaDex's edits of it are reported. The browser is not sent the listing.

Copies of one release on several trackers are listed once: every video file of one is in the other, by size, and both hold the same regular episodes, so an extra such as a creditless opening or a bundled special does not make a second release. The episodes are read from the larger copy's file names alone. Without a regular episode, the specials must agree, and where no episode can be read, as in a movie, all the files must. The copy with a public torrent is the one listed, else SeaDex's first; an edit of another copy alone goes unreported. Uploads on one tracker are never merged.

What the comparison corrects:

- When either scan ran in public-tracker mode, every release without a public torrent is left out on both sides. A part left with no release then reads as private only, whether or not the library holds a private one; what SeaDex edits in its notes is still reported.
- A part outside the preferences reads as listed, since SeaDex does list releases for it.
- A best group whose releases are all on different trackers, listed apart as their episodes differ, still counts as one release when another group replaces it (`release_replacement`).
- Releases of one group on one tracker are paired by a shared torrent, then by size, then in order, as a private release has no hash.
- A best mark SeaDex gives another release of a group that had one already is reported for that release, as the comparison of best groups does not see it. Where the group has several releases on the tracker, their sizes tell them apart ("New best release: BlackRose (Nyaa) · 42.1 GB"). The group is not in `newBest`.
- A quality without a resolution (`?`) on the earlier side is not compared: 3.8.0 and earlier read none from names such as "1920x1080", and SeaDex cannot change it without a new torrent or size.

Results saved by 3.6.3 or earlier have no `seadex_listing`. When either season of a comparison lacks it, both are read from their release rows, so the first scan after an update reports nothing SeaDex did not change. That reading takes `listed_size` and `listedHashes` (`shared/download-plan.ts`) rather than `size` and `info_hashes`, which are those of the files taken; for results without `listed_size` (3.6.2 or earlier), `normalizeResults` adds up the files of the saved `torrent_files`, or else `private_sources`, then falls back on the size a narrowed selection kept and on `size`. Rows give a private-only part its notes only while the library holds it, so notes it gains or loses are then not reported. After a settings change that reading also keeps the best mark a release had, since where SeaDex marks no release the settings allow, the part pick marks the one they choose.

A new episode that gives the season other parts or another AniList entry is still reported, as the season layout decides which entries are compared. A season that gains or loses its AniList match reports nothing, as one side has no listing. Neither does a match the person changed from one anime to another (`rematchedByHand` in `server/scan-comparison.ts`, read from each season's `manual_match`): it is no regression either, and Discord does not announce the upgrade it brings, which the person has just seen.

## What changed in the library

What changed on the library's side (`libraryChanges`: files that stopped matching a listed release, or no listed release fitting the preferences any more) is described by `server/scan-comparison.ts` from the results themselves, as are statuses, groups and sizes. History records it only where no release change says more; a notification adds it after the release changes, each named after its part, up to six lines. A notification names the lead option of each wanted part, as the upgrade plan does (ADR 0002). It says "new best release" only where that option's group is in `newBest` and the library holds no other files of that group; otherwise it says which held files differ from their listed release, or "upgrade available". Neither that wording nor the alternatives it lists come from an ignored or settled part. Ignores that last until SeaDex changes compare targets, not listings (ADR 0005).

## The scan comparison

`server/scan-comparison.ts` owns the comparison of a scan's results with the previous ones. The scan calls `compareScans` once and passes the `ScanComparison` to the release-change store, scan history and notifications. None of them matches seasons or compares results itself. A first scan, or one after the assessment settings changed, is a baseline ([Settings signatures](assessment.md#settings-signatures)).

The comparison also carries, for each current season, why each ignore on it or one of its parts ended in that scan (`endedIgnores`, one line each, such as "S01 no longer ignored: its target changed"): history records the lines on the season's change, also when nothing else about it changed, for the History tab to show beside its release changes, and the notified list forgets those seasons and parts (`updateNotified`) once the last scan's notifications are done, whether or not this scan sends any.

A season is the previous season with the same `resultIdentity` (its `library_key` and season number), or else the previous season with the same source, title and season whose own item is gone: a title re-added to Sonarr or Radarr under a new item ID. Titles are compared without case, punctuation and Latin, Greek and Cyrillic accents, and one made of symbols alone exactly. Each previous season is matched once, and seasons that share an identity are matched in order. The release-change store keeps its own key, `releaseResultIdentity`, and moves a re-added title's unseen changes to its new key. With webhooks on, a scan of the new item alone comes first and keeps the old item's results, so the changes move when a full scan finds the old item gone (`replaces`), if one season alone can be the one that was added again. A failed or cancelled scan records history from the previous results compared with themselves.

The results are committed first, and everything a scan says about them is written after: the unseen release changes, the ended ignores, then history. A scan whose results cannot be saved therefore reports nothing, and the next scan finds the same differences once. A failed write of the release changes is logged and loses that scan's unseen changes, while history and notifications still name them.

A history entry holds at most 250 changes, which bounds the history file and `GET /api/history`: 30 scans are kept, and the file is rewritten whole on every scan. The changes are ordered by importance first (`SCAN_CHANGE_TYPES` in `shared/contracts.ts`: No longer best, Upgrade available, Resolved, Updated, Added, Removed), and within a type those that say why an ignore ended come first, so a scan that adds hundreds of titles leaves out bare additions and removals and not an upgrade or an ended ignore it found. `change_counts` saves how many changes of each type the scan found. The History tab reads its counts from there (`summarizeScan`), or from the listed changes for an entry saved without them, and says when changes were left out. A count in a scan's header jumps to its section only when changes of that type are listed; otherwise it is plain text.
