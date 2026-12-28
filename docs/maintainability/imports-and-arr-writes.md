# Import follow-through and Sonarr and Radarr writes

## Following a download into the library

Records in `owned_downloads.json` created with known library seasons carry `library` targets and an `import` state. The ledger's phase write (`setPhase`) moves `waiting` to `pending` on the first sight of a finished download, whoever read the client. It moves `pending`, `blocked` or `not_imported` back to `waiting` when the download is queued, downloading or paused again, and drops the completion time, the rescans, the message and the notification mark, so the import clock and its rescans start afresh when it finishes.

The move back to `waiting` matters after files are added to a finished torrent: qBittorrent refreshes a torrent's state about every 1.5 seconds and not when file priorities change, so the first read after a send can still say finished. An `imported` or `mismatch` state is final until files are added, and a torrent being checked (`verifying`, which includes the `checkingResumeData` of a qBittorrent restart) changes nothing, as a finished torrent passes through it with nothing left to download.

Two instances that watch the same category both import a download. Each has its own import state: `import` is that of the instance the download was sent for, and `other_imports` holds the others by instance ID. `importTracks` pairs each state with the library targets of its instance, and everything below decides per pair. Library targets of an instance without an entry of its own, as in a record of an earlier version, belong to `import`. A download shows the state that most needs attention, naming its instance, and is settled once every instance has imported it.

A `waiting` download is followed for 30 days, counted from the start of its import state (`since`) and not from the record's date, so a torrent widened long after it was first sent is followed from the widening.

A download can finish, be imported and leave its client between two reads, or while the app is off. A complete read that no longer finds an unfinished download records the phase `missing`, and `settleImports` confirms such a `waiting` download when the library holds the release and its files changed since the send, so a download the user removed is not confirmed by files that were there before. Once the download has been missing for two minutes the follower asks for a rescan of its title. It is never called a failed import, because the user may have removed it.

The scheduler runs `followImports` once a minute while any record needs it, timed by the import follow-through timer (`importFollowTimer()` in `server/scheduler.ts`): it holds when the next check runs and whether one is running, a webhook's `attention` event brings the next check forward (`request`), and `createImportFollowTimer()` puts a fresh one in use, which `resetRuntimeForTests` does. It counts the minute with `performance.now()`, which a change of the system clock does not move. Each check reads the download clients, then reads each involved instance's whole queue, all instances at the same time, and matches entries by download ID, ignoring case, through an index of the queue. `readArrQueue` asks for 1,000 rows, which is every row of most queues, and for one page large enough for all of them when there are more: Sonarr lists a row per episode, and a download missed between two pages would read as gone. A queue returned incomplete counts as unreadable. An instance whose queue cannot be read decides nothing that pass; the others are handled as usual, in instance order.

A finished download is judged by its age: the time since it finished, or since the last other download of its release stopped holding it back, whichever is shorter (`releaseAges`). Each torrent or NZB of a release made of several has its own record. A scan lists the episodes each of them holds (`episodes` on the release's `torrent_files` and `private_sources`, only where there are several), and a send stores those on the library target, so each record is judged by the episodes it brings. Where a whole release has a torrent per season, a record gets no target for a season its torrent holds nothing of. A record sent from results without these episodes, as in 3.6.3, waits for every episode the release was sent for. Records belong together when they share a library target with an episode in common, and one that names no episodes shares them all. Another download of the release stops holding this one back:

- when it has finished, at its own finish;
- while it is still downloading, once 30 days have passed, once its record is removed, or once a pass reads it as failed, gone from its client or saved under another client address (`stoppedSince`, in memory, so a restart counts that anew);
- while its import is blocked, a day after its finish, because that is the problem reported until then. Two blocked ones do not hold each other back.

Being gone ends the hold because the ledger cannot tell a release's own torrents from an earlier attempt at the same release, which stays `waiting` after it was deleted in the client. The twenty minutes that follow outlast a job missing from a single read. A client that does not answer changes nothing: its downloads keep the phase the ledger last saved, so one last read as unfinished keeps holding the others, and one read as failed or gone stays stopped. Only a download never read before counts as stopped then, as it has no known phase.

One age decides every wait below, for the follower, the settlement by a scan and the progress read alike:

| Age | What happens to a `pending` download |
| --- | --- |
| Two minutes after its own finish, however long it is held back | If it is not in the queue, the first rescan of its title, so the card shows what is imported so far |
| Twenty minutes | If it is not in the queue, one more rescan, and then `not_imported` |
| A day | One last rescan unless there was one since that day passed, and then `not_imported`, whatever the queue says. This is what a download left over from before the app was off for days gets |
| 14 days | No longer followed or settled; it leaves the card, and the ledger too when it has left its client |

A download whose instance was removed is not followed. A card shows an import problem for 14 days from when it was reported.

A queue entry with a problem becomes `blocked` with the app's messages, or with the title of a message that has no details, and stays watched until its age is a day. A download the client finished whose entry still says `downloading` with a warning counts too, as Sonarr and Radarr leave one there whose folder they cannot reach. Its title is rescanned (trigger `import`) once each time it becomes blocked and once each time the messages change while it is, because Sonarr also blocks a season pack that it imported except for episodes nobody requested, and may do so to a pack that was blocked for another reason before. The problem is reported only once a scan has answered the last rescan and none is running, at least five minutes after it was seen and three after that rescan. It does not wait for the other downloads of the release, because the app itself gave the reason. `rescan_at` without `rescans` marks that rescan, so a download that then leaves the queue is checked afresh.

A rescan can fail, as when SeaDex is down, or finish without the instance of the title. So `not_imported` and the report of a blocked import both wait for a scan that started after the rescan was asked for and read the title (`read_at`). Until then the rescan is asked for again, for all such downloads together. The wait before the next time starts at five minutes and doubles up to an hour, because each failed scan takes one of the 30 places in the scan history. It starts afresh once no rescan is unanswered.

The pass writes what it learned to the ledger once, and asks for the rescans it decided on only after that write, so a pass whose write fails asks for none and the next pass decides again. Each change is dropped when the import has moved on since it was decided, as when a scan confirms it while the queues are read.

An import problem is reported within a day of being seen, while its notification is on. After a message Discord did not take, the next try is five minutes later. One it did take is remembered in memory until the ledger holds that, so a full disk does not repeat it every minute.

Only `settleImports` confirms an import. Each call indexes the new scan results by library title and season. SeaDex can list two releases of one group for a season, so the listing that carries the download's own source (`source_hash` or `source_alias`) decides. Only when no listing does, as after a v2 replaced it, do the group's other listings and files decide, and then only if the library's files changed since the send. For an episode selection, the ledger stores the requested Sonarr numbers on the library target and merges them when widening a torrent. `requestedEpisodesOwned` checks every requested episode, including after a restart: of those listings, one that covers it decides, since it knows the listed sizes, and otherwise the episodes the library holds from the group (`held_episodes`, by Sonarr's number) do, as when SeaDex has replaced the group since the send. A result saved by 3.6.3 or earlier has no `held_episodes`, so an episode no listed release covers waits for the next scan. Older records and whole-part choices retain the `releaseOwned` check. A target names its part as it was at the send: `savedPart` finds it under a label it got or lost since, and a target without a label is checked against every part the season has now, as it was sent for the whole season. A download of one torrent or upload of a release merged from several asks only for the episodes of its own, so they do not hold each other back. It also settles an unproven Prowlarr NZB whose files arrived with other sizes as `mismatch` (see [Outcome feedback](usenet-finder.md#outcome-feedback)); the follower reports it once like `not_imported`.

The follower never writes to Sonarr, Radarr, or a download client. Queue read failures back off for five minutes per instance. That wait and the one after a failed Discord message end at the next check when the system clock has since been set back so far that more than five minutes would be left.

## The Sonarr and Radarr writes step

Only the post-scan **Sonarr and Radarr writes** step and the route that removes status tags write to Sonarr or Radarr, all through `server/arr-writes.ts`. The instances are written at the same time, each with the titles this scan loaded from it. An instance with a source error is skipped, and one that fails gets a single WARNING and does not stop the others. A cancellation is passed on once every instance has settled.

The editors change nothing and answer HTTP 500 when any title of the batch no longer exists. On that answer `editTitles` reads the instance's titles once and sends the batch again without the ones that are gone; with none gone, or when that read fails, the rejection stands. Each writer counts and logs only the titles written.

The step runs its writers one after the other in a fixed order, never at the same time, because a writer may send back a whole title as it just read it, tags included, and must not overlap another's write. The order is status tags (`syncArrTags`), then monitoring changes (`unmonitorBestOwned`); a new writer goes into the list `server/scan.ts` hands the step (an `ArrWriter`: a name for its log lines and a `write` that does nothing while its setting is off), as a scan dependency so tests can replace it.

A writer's failure is logged as a warning naming the writer, and the next one still runs; once the scan is cancelled, the writer cut off and every one not started yet are logged as cancelled and write nothing. The step never fails the scan.

The step starts together with the upgrade notifications once the scan commits, and both go on after the scan unlocks. The next scan waits for them under its own cancellation: it reads the library only after the last scan's Sonarr and Radarr writes and sends its notifications only after the last ones, so neither overlaps (the admitted scan's `previousPostScan`: `arrWrites` and `notifications`). Removing status tags and installing an update wait for them too (the coordinator's `idle` and `postScanSettled`), and cancelling the scan after it unlocks cancels them. Discord messages are 500 ms apart, with no pause after the last.

## Status tags

`server/arr-tags.ts` writes the status tags, only when `arr_tags_enabled` is set. After a scan it derives one state per title, compares it with the instance's tag IDs, read at that moment, and adds or removes only the configured tags. A title the scan leaves out, by the library scope or because nothing of it has been released and it has no file, is in no status, so every configured tag it carries is removed. Tag definitions are created on first use.

## Unmonitoring

`server/arr-monitoring.ts` unmonitors Best owned Sonarr seasons and Radarr movies, only when `arr_unmonitor_best_owned` is set (see [ADR 0004](../adr/0004-unmonitoring-reapplied-every-scan.md)). The rule for a season is `seasonToUnmonitor`. Season 0 never qualifies, and beyond Best owned, three things hold a season back:

- **An ignored part.** Sonarr would unmonitor its episodes with the rest, and the precise reading it starts from leaves ignore rules out.
- **A later part AniList announces** that Sonarr lists no episodes for yet (`later_part_announced`).
- **An episode without a file**, unaired episodes included. The library load reads this from the season's statistics (`episodeFileCount` against `totalEpisodeCount`), and a season without statistics counts as incomplete.

Only titles the scan loaded are considered, so a rescan of one title never touches another. For each series with a qualifying season the step reads the series fresh and writes it back whole (`PUT /series/{id}`) with only those seasons' `monitored` switched off. Sonarr's series update unmonitors their episodes too, which the season-pass endpoint without monitoring options would not.

A season the fresh read shows unmonitored already is not changed or logged. A series whose read or write fails does not stop the others; a cancellation is passed on at once. Each change gets an INFO line naming title, season and instance; an instance whose writes fail gets one WARNING, with the first failure.

A Radarr movie qualifies by the same reading, without the season number and file checks. Qualifying movies are unmonitored through the movie editor, which writes nothing else about them. Nothing is saved: each scan picks the seasons and movies again, and nothing is ever monitored.
