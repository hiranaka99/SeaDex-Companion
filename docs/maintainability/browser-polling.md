# Following the server's state in the browser

## The event client

In the browser, `frontend/src/live-events.ts` (`createLiveEvents`, one `liveEvents` per tab) wants the stream from when the first reader subscribes to an event until the last leaves, so it lives as long as the signed-in app and ends at sign-out. Each shown tab opens a stream of its own. A hidden tab holds none, so background tabs never use up HTTP/1.1's six connections per server; a browser showing more windows at once than the server's cap of streams per session leaves the rest polling.

It asks for an opt-in event (`LIVE_OPT_IN_EVENTS`, sent by the server only on request) while it has a reader, swapping its stream for one that asks. A new event name only needs adding to `LiveEventData` (in `shared/contracts.ts`) and `LIVE_EVENT_NAMES` (and to `LIVE_OPT_IN_EVENTS` when the server sends it only on request).

A tab that is hidden or closing (`pagehide`) closes its stream. One hidden while the stream was connected goes on reporting it connected, so no loop polls while hidden. Shown again, it reports the stream down and opens it again at once with the last event id it saw.

Whenever the stream drops, every loop that follows it reads once at once, to catch up on what the stream did not replay. This covers the return of a hidden tab too, so a store catches up with no code of its own. A refused stream is asked for again when a hidden tab is shown.

In a shown tab it reports the stream connected from its first delivered event (the opening heartbeat, normally at once) until it fails, so a stream that opens through a proxy that holds events back never pauses polling. A stream fails when it reports an `error` (dropped, refused with an error status such as the cap's 429, or blocked) or when its watchdog finds it silent for longer than half again the heartbeat interval it named (30 seconds by default: a dead connection, or a proxy that started buffering).

A failed stream is closed, never left to the browser's own reconnect, and opened again after a pause the page spends shown (`whenShownAfter`): 1 second, doubling with each failure in a row up to a minute, and back to 1 second once a stream has delivered a heartbeat after connecting, so a stream that drops as soon as it delivers keeps the pauses growing. A hidden page opens nothing again until it is shown.

The client reads timeouts, visibility and page closing only from the page it is given (`PageEnvironment` in `frontend/src/page-environment.ts`), so a test can hide or close one tab of several.

## Following a topic

The status, download-progress, log and bulk-job stores follow their part of the server's state through one module, `followLiveTopic` (`frontend/src/live-topic.ts`). A new store follows a topic there and never copies the loop. While the stream is connected it takes events and polls nothing; while it is down it polls at the pace the store names. A hidden page polls nothing, and showing it reads at once.

It reads once as it starts, even on a connected stream, because that stream sent the topic's opening before the follower listened. A failed read is tried again even while the stream is connected, as the stream may have nothing to send.

Events of a topic that carries its whole state (`LiveTopic` in `shared/contracts.ts`) replace what a read answered, so a read asked before an event is dropped. A store that can tell older answers from newer ones itself sets `ordered`, and none of its reads are dropped. Log events add to what the last read answered instead, so they wait while a read is on its way and follow it in order.

`readNow` reads even while the stream is connected or the page is hidden. Asked while a read is on its way, it reads once more after it, unless its `stillNeeded` says no by then. It never reads beside it: concurrent reads share one answer, so a second one would learn nothing new and the change would wait for the next poll.

`restart` is for a changed question. It drops the read on its way and reads at once while the stream is down. While the stream is connected the next event is the answer, except that a read still owed is made at once, because an idle server may send no event.

Usenet observation, the Prowlarr coverage read and the event client's reopen pause follow no topic. They wait with `whenShownAfter(delay, run)`, which also asks nothing while the tab is hidden and runs at once when it is shown.

## The status store

The status store (`frontend/src/status-store.ts`) follows the status while anyone subscribes (`subscribeStatus`). An observer (`observeStatus`, used by the free-space cache) only listens while someone else follows it.

A subscriber still taking a status, as the library is while it reads its results, is handed only the latest of those that arrive meanwhile. A scan's stream of events therefore never discards a results read under way.

`startScan` tells each subscriber that a scan is starting and restarts the follower. When a status with another `scan_revision` arrived before the server's answer, nobody is told: it may be the only event of a scan that has already ended, and no later one would replace the "Starting scan…" notice.

A status that reports nothing new keeps the object already shown (`keepUnchangedStatus`), and the time of the last answer is kept apart from it, so only the "Updated …" line re-renders on every answer.

## The download store

The download store (`frontend/src/download-store.ts`) orders what it takes by ledger revision: within one run of the server a revision's count only grows, so it drops progress of an earlier revision than it last took. A status naming a newer revision than any read or event carried, as after a removal in another tab, is read once.

It alone merges concurrent progress reads (`refreshDownloads`); `getAllDownloadProgress` in the API module sends each read it is asked for.

A change the clients' progress does not show yet is told to the store with `invalidateDownloadProgress`, which drops the reads on their way and, while the store has readers, reads again. Saving a download client's address or sign-in does this, and so does a bulk send or cancellation finishing.

A Pause, Resume or Remove (`controlDownload`) shows its expected result at once and keeps showing it over progress reads answered meanwhile, since such a read may have seen the client before the control reached it. When the control fails, the store puts the download back as it was and reads progress once more, as the download may have changed on the server since the click.

Records that did not change keep their objects, and rows are indexed by season once per answer (`getDownloadsBySeason`), so a card re-renders only when one of its own rows changed.

## The log loop

The log loop (`logPoll` in `frontend/src/log-poll.ts`) appends each streamed line to the lines shown and skips one it already shows. It reads the log again when a line skips a number or belongs to another epoch, and when a `log_reset` names a newer line than it shows.
