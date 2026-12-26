# Release details and Upgrade plan

## The card's release actions

Each card owns one release-actions store (`createReleaseActions` in `frontend/src/release-actions.ts`), bound to React by `useReleaseActions`, following the same split as `bulk-operation.ts` and `useBulkOperation`. The card feeds it its seasons, configuration and whether release details are visible. Browse opens the store in the same update that opens the dialog (`open` from `useReleaseActions`). Compare keeps it open while the Library tab is active. A closed card reads only its downloads, their pause, resume and remove controls, its season summaries and its title summary.

Send routes, protocol picks, single sends and Usenet observation start when Details open: the store observes the selected season in Compare or the expanded seasons in Browse, and observes them again when the configuration, the availability revision or the releases change. Closing Details stops every observation and drops the card's unanswered prompt; the details fade out as last shown, with only the prompt taken out, and are not built again; a send still running settles and reports a failure as a notification.

The card holds at most one prompt at a time (re-download, whole release, unproven NZB, or low free space), and opening one or starting a send replaces the last; a prompt whose question no longer applies goes away by itself. A low free space prompt keeps the plan its single review returned, so **Send anyway** submits that plan without reviewing again; only when the server answers that the plan expired or was already used does the store review the release afresh, with the acknowledgements reset, so short space asks again. Download progress is read again after a send only once a plan was submitted, whether it then succeeded or failed: a send blocked, held for a prompt or cancelled before submission leaves it alone.

Whether a row can send a torrent, and whether it is a manual download, is read from the whole release's send route where the row offers one, and from its own files' otherwise. A public release whose episodes cannot be separated therefore keeps both methods for its whole release, and only a private-tracker release is marked as a manual download, on its row and in the note of its season or part.

A failed download does not stop its row from sending the release again (`heldDownloads` in `frontend/src/download-entry.ts`), except a failed torrent while the row has no Usenet copy to send, since the server refuses the same torrent. The row and the card list the failed download until it is removed. Once another download of the same source runs beside it, the row reads that one's status and leaves the failed one out of its totals.

A row whose release has more than one upload without a proven copy lists the results per upload (`uploadCandidates` in `frontend/src/usenet-review.ts`). The store keeps the NZB picked for each, moves an NZB picked again to the later upload, and offers the send only once every upload has its own (`uploadChoice`). With one such upload, its result is sent directly.

A failed send keeps what it sent (the season's files, the whole release, or the chosen NZBs), so Try again repeats exactly that, and only while it can still be sent.

## Season and title summaries

Each season's summary (`seasonSummary` in `frontend/src/season-summary.ts`) is what the library says of the season: its chip (one reading per part SeaDex lists releases for), its precise reading and each named part's, the parts and their releases, the Not on SeaDex wording of a season or part, which parts are **ignored**, whether each ignore rule is on and why it cannot be changed, the groups whose files differ, the match review or correction and the SeaDex and AniList links. The store builds it once per season result, since a result is never changed in place, for a closed card too (the snapshot's `seasons`, which the season badges read), and the season's view in Details carries the same object; the season badge and the season details derive none of it.

The title's summary (`titleSummary` in `frontend/src/title-summary.ts`) is what the library says of the title as a whole: the release overview's reading and headline, the facts line under it (the size change if upgraded, the episodes missing and what the headline does not say), the missing-episode total, the size change, how many seasons have an upgrade available, the seasons the summary's button walks through (matches needing review first, then upgrades, then the seasons Partially on SeaDex or with episodes missing; on a title of one season only an upgrade, landing on the release to send) and the seasons that open with Details (those waiting on a decision, and a title's only season). The store builds it once for each set of the card's seasons, for a closed card too (the snapshot's `title`); the card and the title's Release details lay it out and derive none of it. The library's filter for titles with episodes missing (`libraryTitles` in `frontend/src/library-view.ts`) counts them with the same `missingEpisodeCount`.

## Rendering only what changed

A card tells its readers only when one of its own progress rows changed: another card's download, or a change only to which download clients are unavailable, leaves it as it was.

Within Details, each season's view is built again only when something it is built from changed: its result, its own progress rows, the send routes, its Usenet answers, a protocol pick or failed send of one of its rows, or a send or download control starting or ending anywhere on the card. A Torrent/Usenet pick, a season's Usenet answer or a download's progress therefore leaves every other season the very view it was, and the season details and release rows, memoized with callbacks that stay the same, skip their render. The card's one prompt goes on a copy of its season's view, never on the view kept for the next snapshot.

What the rows read from one release alone (its identity, its file scope and its whole release's, and the episodes those cover) is worked out once per release object and kept with it, since a result's releases are never changed in place. The episodes read as a range of numbers (`episodeRangeLabel`), or as how many there are when the file names label several seasons, whose numbers can repeat.

The season details mount only what is open. A season, a part and a release's file list are each a `LazyDetails` (`frontend/src/components/LazyDetails.tsx`): a native `<details>` whose contents mount the first time it opens, from the click on its summary before the browser paints it, and then stay mounted while it is collapsed, so what they hold keeps its state. With every season collapsed, Details hold the season summaries alone. A season that starts open, the only season of a title, one that needs a decision or the one a season badge opened Details on, mounts open on the first frame. Download activity opens its season and the part holding its release through `reveal`, which mounts them the same way and, unlike `open`, never collapses them when the activity ends.

## Following a submitted download

One observer, the bulk-job store (`frontend/src/bulk-job-store.ts`), follows a download job from its submission and after a reload, whichever tab or browser started it. It follows its topic as the other stores do (see [Following a topic](browser-polling.md#following-a-topic)), and reads the latest job as its first reader starts watching.

A followed job can be overtaken: it ends while the tab is hidden and another send begins, so the observer follows that one, and the operation banner with it. `followDownloadJob` then reads its own job until it has finished. The server keeps the last 20 jobs; a followed job it no longer keeps ends as a failure, so bulk downloads never stay locked.

While the stream is down, polling stops once the followed job has finished. It resumes when a status names another running job (`active_download_job_id`), unless the observer already saw that job finish.

`frontend/src/bulk-operation.ts` turns that observer's job into the operation banner, one projection for live batches and reloads. It owns dismissal, the review of the batch started in the session, and the cancellation outcome, and is read app-wide.

`sendDownload` in `frontend/src/api.ts` reports a single-release send as a `SendOutcome`, so callers never read the receipt or the error body themselves. Display helpers for owned downloads that hooks need live in `download-entry.ts`, not in a component module.

## The bulk session

A download from **Upgrade plan** is one session, from opening the plan to the batch finishing (`createBulkSession` in `frontend/src/bulk-session.ts`, bound to React by `useBulkSession`, one per library page). It owns which review is open (the upgrade plan or the cancel dialog), what the review covers (the library page's latest results, which it passes on through `refresh`, and the scope; neither changes once a batch is started), starting and cancelling one at a time, the job a started batch follows, and the messages each outcome gives: a batch's counts the job's units sent, already queued and failed apart, as the operation banner does, and names each that isn't zero.

A cancellation that left downloads behind keeps its review open: the cancel dialog reads its list again, keeps only the rows it already listed that are left, with their checks (`remainingCancelList` in `frontend/src/bulk-cancel-list.ts`), and closes when none is left. Nothing can be chosen or removed until the list has been read, so when that read fails the rows stay locked and **Reload list** beside the error reads it again.

A running scan or the session's `locked` flag prevents starting a scan, a batch or a cancellation. The plan can still be opened and edited during a scan; only **Download selected** waits. The Library captures the scope and results for the Upgrade plan page.

## The bulk review

The plan's review is one store too (`createBulkReview` in `frontend/src/bulk-review.ts`), bound to React by `useBulkReview`, which the page feeds the session's results, along with the send routes and whether release preferences name a target, both read from the configuration. The store reads the batch the session started (its job, and whether it is being started) itself, through its `submission` port, rather than being told it. The page renders the store's snapshot and sends it commands, and never derives a row, a send or a gate itself.

The store sorts the wanted parts into eligible and unavailable rows, counts as unavailable the rows it lists as such (those it rules out itself and those the server's review blocks, a row ruled out by both once), shows each row with a default release (a lone release, or the preferred target where preferences name one) and reads which rows are in the batch, with their release and protocol, from the saved picks.

An unavailable row's label names what rules its releases out, read from the reason codes of their send routes (`blockedLabel`): private, torrent only, no Usenet copy, Usenet not checked or Usenet unavailable, and plain unavailable when its releases differ.

No row is in the batch until the person adds it, so opening a plan starts no preflight and spends no Usenet check. New results and scopes read the picks again; picks changed by another tab update the rows without resetting the open tab or expanded choices. Protocol picks exist only in the mode that lets the person choose: a reload into another mode drops them, so a Usenet choice cannot block a torrent-only batch.

Adding or removing all sends the IDs of the rows the page shows, so a search in the plan limits both. That search only filters what the page renders; the selection and its totals stay whole. Reopening the review of a running batch keeps the picks it was started with, and nothing can change while the batch runs.

The store observes the Usenet availability of the rows a Usenet lookup may send, and observes it again when the rows or the availability revision change. It asks the server to check each row chosen for Usenet that still needs a search or a check once per review (`verify` rows), cancels a requested check for a row switched away from Usenet (`cancel_verify`), and names every check that may still be queued when the review closes.

The server's review of the selection (the bulk preflight) runs shortly after the selection settles, waits while checks run, and starts over, with its acknowledgements cleared, whenever the selection changes; once the batch has run it is not asked again, and its totals stay.

The server keeps a reviewed plan for 15 minutes. When it refuses one as expired, the session asks the review to `renew` it: the same selection is checked again and sent at once if it would download the same and needs no new acknowledgement (a disk now too small needs its own, whatever was confirmed while the free space or the size was unknown), and otherwise the batch does not start and the summary is refreshed. A Usenet choice whose source went away stays chosen and blocks the batch until the person picks Torrent or leaves the row out. Refresh review bypasses cached provider answers in both the observation and the preflight, and lets rows be checked once more.

## Upgrade plan

**Upgrade plan** is the third Library view. The poster and the count beside the title send the IDs of the title's visible rows together so the review updates the selection and preflight once. An open plan stays open when another page is visited, and `seadex-upgrade-plan-open` in browser storage reopens it after a reload once the results are loaded. Choosing Browse or Compare closes it; opening it again on the same results keeps its scope. **Review batch** reopens it the same way: on the submitted batch if one started, otherwise on the library as it is now, which the session keeps up to date while the plan is closed. Leaving stops provider checks, and returning starts a fresh preflight. During submission the view reopens the locked batch even when the library filters change.

The session reads the signed-in user’s plan from browser storage on mount. Every edit is a set of changed rows (`PlanChanges`), which the session applies to what storage holds at that moment, and the browser's `storage` event brings another tab's edits in; two open tabs therefore never overwrite each other's picks. If storage cannot be written, the tab keeps its own picks. Browse and Compare use the same session for direct release picks, and a Browse card only marks how many of its title's upgrades are planned (`plannedUpgrades` in `frontend/src/upgrade-plan.ts`). The plan stores no preflight, confirmation or job state.

A pick is keyed by season and upgrade target (`planRowId`, on the result key's `lastingKey`, without the best group a scan can change), and identifies the release by its stable identity. Plans saved under the whole result key are converted as they are read.

The upgrade target in that key gains the wanted episodes once a listed release of the part lacks some of them, and loses them again when no release does, so a scan can rename the row of a release that did not change. A part's label belongs to both the key and the release identity, so the row of a season's only part is renamed too when AniList announces another part and it becomes "Cour 1". `currentPicks` moves a pick with a release to the row of the same season that offers that release with the same files, comparing the label with `lastingPart`, and a pick without one to the row of the same part that wants some of the same episodes and still has releases to choose from; it rebuilds the identity and label of a renamed pick. A row whose part no longer offers the planned files keeps its pick under **Needs attention**. The session applies it whenever the library page passes on new results and before every edit. It writes the moved rows only with the next edit: two tabs on different scans would otherwise keep renaming each other's rows. A batch that was accepted removes its rows by the names they have in the results it covers.

**My picks** lists the saved picks and keeps a row that was just unchecked until the scope changes or the plan is opened again. The review matches them against the current wanted options before provider checks and preflight, so a reordered list cannot substitute another release.

Picks that no longer match an upgrade anywhere in the library (`outdatedPicks`) are listed under **Needs attention** in every scope, can be removed one by one, and are left out of the tab's count. An empty library, as when results failed to load, marks none of them outdated. An edit leaves other scopes’ picks intact, and a null release identity records an unresolved choice. Accepting a batch removes the submitted rows from storage. A submitted plan keeps its snapshot for the job review.

The library change estimate uses selected release sizes and the corresponding local part or episode sizes, excluding blocked rows. The download and free-space totals use the server preflight.
