# Download clients

## The adapter

Everything specific to one download client sits behind `DownloadClientAdapter` (`server/download-client-types.ts`), implemented by `qbittorrent-adapter.ts` and `sabnzbd-adapter.ts` and handed out per protocol by `downloadClients(config)`. Request handlers (`download-routes.ts`) and the scheduler (`scheduler.ts`) hand those clients into review (`download-preflight.ts`), submission (`download-submit.ts`), progress and control (`download-progress.ts`), and free-space checks (`download-space.ts`), which walk the adapters and do not branch on protocol.

Review and free-space checks ask every adapter at once, one stage at a time (unit planning, presence, unknown categories, building units, disk checks), and keep the answers in adapter order, torrents first. Units and disk checks then list the same whichever client answers first, blocked rows are listed in the order they were selected, and a failure in both clients surfaces the torrent client's.

Each adapter plans its own download units from the rows review hands it (`torrent-units.ts`, `usenet-units.ts`): a unit's client-only fields sit under `send`, typed per protocol, and only that adapter reads them. Review keeps row validation, blocks, contested sources and disk checks. A new client means a new adapter.

A single Pause, Resume or Remove (`controlRecord`, `POST /api/download_control`) answers with the download as it is afterwards, or `null` once it is no longer followed. Pause and resume read only a client's working queue where its adapter can (`readActive`; SABnzbd reads its queue and not its active and archived history), and a job missing from that read is never taken as gone. Both adapters confirm a pause or resume by reading the job back and answer with that job; one that answers nothing is read again.

## qBittorrent

qBittorrent sessions and caches belong to each connection, and so does whether the server answers stop and start at the v4 endpoints (`/pause`, `/resume`) rather than the v5 ones (`/stop`, `/start`): once a v4 server has answered, later controls and scoped adds go straight to the v4 endpoints, and a 404 from one of them (the server was upgraded) sends that call to the v5 endpoint and forgets the choice. Mutation locks belong to torrent hashes; taking them in sorted order prevents multi-hash deadlocks. Metadata loading therefore does not block independent status reads or controls.

qBittorrent accepts a stop or start at once but reports the new state only at its next refresh, 1.5 seconds apart by default. A pause or resume (`qbControlUntil`) therefore reads the torrent every 250 ms until it no longer offers the control just sent, and holds the torrent's lock meanwhile, so a following control waits for it. It gives up after about 5 seconds (`QB_CONTROL_WAIT_MS`), however slowly qBittorrent answers: only a read already under way is still waited for. The old state would otherwise be saved as the download's phase, and progress reads stop for a download saved as paused.

A connection also keeps its storage readings (`qbGetDownloadStorage`), one per set of categories asked for: a complete reading answers again for 10 seconds (`QB_STORAGE_TTL_MS`), long enough for a review and its confirmation to read qBittorrent's paths and free space once, and requests for the same categories while it is being read share it. A reading with a failed request is not kept, so the next review asks again. Whether the client lacks per-path free space (`getFreeSpaceAtPath` answered 404 or 405, as on older qBittorrent) is remembered too (`pathApiUnsupported`): later readings skip the probe and take the default save path's free space from the state dump. Saving settings (`invalidateQbSnapshots`) drops every connection's readings and forgets that the client lacked the API, so an upgraded client is probed again.

A category's folders are worked out as qBittorrent does (`downloadFolders`). Its own incomplete folder (`download_path`) replaces the usual one, `false` means it has none, and an empty value means the usual one even when that is switched off in general. A subcategory takes what it does not set from its parents, except where qBittorrent reports that subcategories are off: 5.2 and later always use them and no longer report the setting, and versions before 4.6 never reported it. A relative path is not resolved; the review then says it cannot check that category.

qBittorrent does not say which disk a folder is on. Folders that report nearly the same free space are therefore taken to share one: when each has room for its own downloads but not for those of all of them, the review asks for confirmation (`withSharedDisks`). Two disks that happen to have the same space free only cost that question.

Progress reads of up to 100 torrents ask qBittorrent for those hashes only.

`fileSelection` reads which files of a torrent are switched on (a priority above 0) with one request. It never starts the torrent to obtain its metadata, and answers `null` when the list is empty or the request fails. Only the qBittorrent adapter has it, for [untracked torrents](downloads.md#untracked-torrents).

## SABnzbd

SABnzbd does all the article fetching, repair and unpacking. The app sends it NZBs and reads their progress, and never speaks NNTP or changes SABnzbd's own settings.

- **Sending.** The app fetches and checks the NZB itself and uploads the bytes (`mode=addfile`). SABnzbd therefore never stores an address with an indexer key, and need not reach an indexer that ties a key to one IP address.
- **Redirects.** No request follows one: a redirected upload arrives as a `GET` without its NZB, and the API key in the address would go to wherever the redirect points. A redirected send was never accepted, so it fails plainly rather than as unknown acceptance.
- **Job names.** The job is named after the indexer's title, with every slash sent as a hyphen (`sabSubmissionName`): SABnzbd reads `name / password` in a job name and would cut the title at its first slash. Its other password forms, `{{password}}` and `password=`, are sent as they are, because no title uses them for anything else.
- **Refusals.** SABnzbd answers a wrong key, or a host name outside its whitelist, with HTTP 403 and plain text, and with an empty body when its API warnings are off. An empty 403 is taken for a wrong key only when the version, which needs no key, could be read. An HTML page is a proxy's answer and says nothing about the key. A 4xx answer to a send, such as a proxy's 413 for a large NZB, and a connection that never opened are certain refusals, so they fail plainly and leave no record.
- **Unknown acceptance.** A send that times out, loses its connection, gets a 408 or a 5xx answer that is not SABnzbd's JSON, or comes back without usable job IDs may still have been accepted. It is recorded as `acceptance_unknown` and is never sent again by the app, to either client. Later progress reads take on a SABnzbd job only when exactly one job that no other record owns has the submitted name and category (`adoptUnconfirmed`), looking at most once a minute, counted with `performance.now()`, which a change of the system clock does not move. SABnzbd replaces characters such as `:` and `"` in the names it lists, so the search uses the longest stretch without them, and the names are compared character by character, allowing only what a SABnzbd version puts in their place. Otherwise the person decides.
- **Phases.** A job that leaves the queue is not finished: it goes on in the history through verifying, repairing, unpacking and moving. Only the history status `Completed` reads as complete. That means complete in SABnzbd, not imported by Sonarr or Radarr.
- **Speed.** SABnzbd reports one speed, for its whole queue, and calls every job that is not paused `Downloading`, also those still waiting. A job therefore carries no speed (0), and the browser shows none and no time left for it. Showing it while a single job downloads was rejected (#416): the app reads only its own jobs, so that one can be waiting behind a job added outside the app.
- **Controls.** Each control names one job the app owns. The app never uses SABnzbd's `all`, category-wide or global pause and delete commands. SABnzbd answers `status: true` to many controls that did nothing, so each is confirmed by reading the job back, and a read that fails confirms nothing.
- **What a phase allows.** SABnzbd can pause and resume only a job in its queue. It deletes files from the history only for failed jobs, so file removal is offered only there and in the queue.
- **Key.** The app needs the full API key. The connection test reads the queue because an add-only NZB key fails that read.
- **Free space.** The size of a release is the least a Usenet download needs: PAR2 files, archives and unpacking take more, by an amount that varies. The space check says what it does not know instead of estimating it.

[SABnzbd's API documentation](https://sabnzbd.org/wiki/configuration/5.1/api) describes the queue, history and control calls.

## Client addresses

A record is bound to the address of the client it was sent to (`server/client-identity.ts`), without credentials. A changed key keeps its downloads, and a changed address never sends an old download's controls to another client. Such a download can only be forgotten (`stop_tracking`), since the old address may be gone for good. That is an action of its own and not a kind of removal: a page that is out of date could otherwise delete a download whose address was set again, and the server refuses it there.

## Reading progress

A progress read asks every download client at once and reports them in client order, torrents first; SABnzbd's queue chunks, and its active and archived history chunks, are asked at once too, and active history is merged before the archive so a live entry keeps precedence whichever answer arrives first. A job can leave SABnzbd's queue for its history between the two answers and appear in neither, so before a job counts as gone the history is read once more for it. A job last seen complete is left out, because it was already in the history.

`GET /api/downloads` answers from `progressSnapshot`: a request that arrives while a read runs shares it, and a read that finished less than 1.25 seconds ago answers without asking the clients again, so several open tabs cost one read. Controls, cancellations and each submitted unit drop the snapshot (`invalidateProgressSnapshot`), a read dropped while it ran is never kept, and controls, cancellation and the cancel list read the clients afresh.

## Cancelling and removing

A bulk cancellation asks every client at once, and each removes its downloads together through the adapter's `removeMany`: qBittorrent deletes all its torrents in one request per file-deletion flag, and SABnzbd deletes each job by its ID, four at a time, then confirms them all with one read of the queue and one of history. `POST /api/downloads/cancel` must name its downloads in `record_ids`, and answers 400 without them.

A job can leave SABnzbd's queue for its history while it is being deleted, and SABnzbd then goes on verifying and unpacking it, whether it refused the queue delete or accepted it. `sabDeleteJobs` therefore reads the history for every queue job it deleted, after the queue, and deletes one found there from the history with the same choice about its files. One that is complete by then is left alone, because Sonarr or Radarr may be importing it, and SABnzbd ignores a delete of a job it is verifying or unpacking; both are reported as not removed.

A removal its client did not confirm is reported as a failure and its record stays tracked; a download the client no longer holds only leaves the ledger, and its files are untouched. A single Remove goes the same way (`removeDownloads` in `server/download-progress.ts`) with its one download, and a failed ledger write rejects it with the same message.
