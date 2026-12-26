# The event stream: server side

## The stream and its events

A signed-in tab follows the status over one Server-Sent Events stream, `GET /api/events` (`server/event-stream.ts`). It needs a session like every other `/api` route, answers `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive` and `X-Accel-Buffering: no` so proxies neither buffer nor transform it, and is never compressed (the route writes the response itself, never through `sendJson`).

A new stream is sent the current status at once as a `status` event, the same body `GET /api/status` answers, and then another whenever the status reads differently. The code that owns a part of the status signals a change with `liveChanged('status')` from `server/live-changes.ts`, which imports nothing so that any module can call it without an import cycle.

The event hub (`createEventHub`) reads the status again at most every 50 ms and sends it only when its JSON differs from what the streams were sent last, so a burst of changes is one event and a change that leaves the status as it was is none. That spacing, and the life of a shared progress read, are measured with `performance.now()`, which a change of the system clock does not move. The status names the last scan admitted (`scan_revision`, which the scan coordinator moves as it admits one), so a scan that ends exactly like the one before it is still sent, even when it starts and ends between two reads.

The latest download job is a `download_job` event, the same body `GET /api/download-jobs/latest` answers, sent with the status when a stream opens. It is a stepped topic (`stepped` in the hub's options), sent the moment the job store signals, so each unit settling is its own event, in order, and none is merged into the next.

While a stream is open, the hub also reads the status once a second, for changes no owner signals: rule and release-change files written, the download ledger and a provider's pause counting down. A pause counts as a change only as its wait moves a step (`statusChanges`), so a paused provider does not send the status every second.

The event names and what each carries are the stream's wire contract, in `shared/contracts.ts` (`LiveEventData`, `LiveTopic`), which the server and the browser both read. A new kind of event adds its name to `LiveTopic` and its payload to `LiveEventData`, and its reader to the hub's `snapshots` (or `ticked`, for a state read on a clock), and to `stepped` when every change must reach the browser.

## Heartbeats and limits

Every stream carries a `heartbeat` event as it opens, before anything else, and every 20 seconds after (`LIVE_HEARTBEAT_MS` in `shared/contracts.ts`); its data names the interval (`{"interval_ms":20000}`), and the opening heartbeat also names the stream (`stream`), so the browser's watchdog never drifts from the server's pace. It is an event rather than an SSE comment because `EventSource` hands comments to no one. A stream whose session has ended (signed out, or the account replaced) is ended at its next heartbeat.

The hub caps open streams at four per session (`MAX_STREAMS_PER_SESSION`, keyed by the session token, so the tabs of one browser count together) and 32 in all (`MAX_STREAMS`); a stream over either cap is answered 429 with a JSON error, which `EventSource` treats as a failure it does not retry, so that browser goes on polling and tries again after its own pause. A closed stream frees its place at once. A stream the browser opens in place of another (a swap for other opt-in events, or a reopen after a failure) names the one it replaces with `replaces` in its query, the id that stream's opening heartbeat named; the hub ends the named stream, when it is the same session's, before counting the new one, so a swap never meets the cap however late the server learns the old stream closed.

A stream holding more than 1 MiB unsent beyond its largest event (`MAX_BUFFERED_BYTES`), as one whose client stopped reading does, is ended rather than left to grow, and the browser reopens it after the last event it took. The largest event is not counted because Node sends nothing before the next tick: a `downloads` event of more than 1 MiB (some 1,200 tracked downloads) waits in full for a moment even when the client reads at once. With no stream open, the hub reads nothing and keeps no timer; `close()` ends a hub's streams and stops it hearing signals, for a hub a test made.

## Download progress

Download progress lives in the download clients, so nothing in the server learns of its changes. The hub reads it on a clock instead, as a ticked topic (`downloadProgressTopic`), and sends it as a `downloads` event, the same body `GET /api/downloads` answers, when it differs from what was last sent. It asks the clients only while a stream is open and the ledger names a download on its way, once per tick for all streams.

A new stream is sent the last answer at once, unless the ledger changed since it was read. That answer could still list a download removed since, so the stream waits for the next read.

An answer names the ledger's revision after the clients answered, so it leaves out the downloads removed while they were asked (`collectDownloadProgress`). Listed under that revision they would come back in every tab, and with nothing on its way no later read would take them off.

A progress read saves the phases it saw in the ledger, which moves the revision the status names, so the hub reads the status again after each `downloads` event: the event that carries the revision arrives first, and the browser's download store, which keeps that revision as its own read's, does not read again when the status names it. The ledger does not signal a change itself; the status's once-a-second read finds a download sent or removed.

The status reports the app's downloads as the ledger knows them, without asking the clients (`active_downloads`):

- `count`: the downloads whose last phase still moves, those sent that no read has seen yet, and those that left their client unfinished, the last two for 10 minutes each.
- `revision`: moves with every change of the ledger, such as a download sent, a phase or import change, or a removal.
- `finished`: moves only when a download first reaches complete or seeding, or is removed.

It also names the download job still running (`active_download_job_id`). Revisions that live only in memory are built by `runRevision()` in `server/run-revision.ts`: a counter with an ID drawn at startup, so a revision from before a restart never matches one after it.

## Log lines

A stream sends server log lines only when it asks for them, with `log` in its `opt_in` query parameter, so with no Log page open, logging sends nothing. Each line is a `log` event whose event id holds the log's epoch and the line's number (`parseLogLineId` in `shared/contracts.ts`). Only log events carry an event id, so the browser's last event id stays on the last line it took. The kept lines are numbered from 1 each time they are seeded from disk, under a new epoch, so an id from before a restart or a seed never names a kept line.

A stream that asks for log lines names the last one it took with the `Last-Event-ID` header, which the browser sends when it reconnects a stream by itself, or else the `last_event_id` query parameter, since a new `EventSource` cannot send headers. The header wins, since the browser reconnects to the URL it first opened.

The hub replays the kept lines logged since that id, in order. When it cannot, because the id names a line no longer kept, another epoch or nothing at all, or when too many lines would be replayed (`LOG_REPLAY_LINES`, as many as the Log page shows), it sends one `log_reset` event naming the newest line instead, and the client reads the log once. `GET /api/logs` names the newest line it returns by that same id (`last_id`), so a read and the stream continue from each other without a gap or a duplicate.

Log events are pushed to the streams that asked, not read as a snapshot, so they are not a `LiveTopic`: the hub hears of new lines only while such a stream is open.
