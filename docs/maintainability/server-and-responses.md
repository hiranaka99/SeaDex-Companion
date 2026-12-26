# The server: routes, responses and shutdown

## Composition and routes

`server/index.ts` composes the server: it builds one route table from the `*-routes.ts` modules, applies the session check, serves static files, and owns startup and shutdown; the order of a graceful shutdown is `server/shutdown.ts`.

A route is a method, a path, an access level, and a handler (`server/router.ts`). `routeTable` finds fixed paths through a map keyed by method and path and tries only the pattern routes in turn; the first route registered for a request still wins. Handlers answer with `sendJson` and refuse by throwing `HttpError` (`server/http-error.ts`) with the status and any extra body fields; `AuthError`, `PlanRejected`, `OwnershipError`, `DownloadJobConflict`, and `UsenetSelectionError` are subclasses. Anything else that is thrown is logged and answered with HTTP 500.

The rules behind a request live with the data they change (`user-rules.ts`, `config-service.ts`), not in the handlers. Production modules and tests import their owners directly; there is no barrel module.

Identities and guards used on both sides of the API are defined once under `shared/`: `ids.ts` (info hashes, review-row keys, season tags, card keys), `guards.ts`, and `errors.ts`.

## Request bodies

`readJson` (`server/http-response.ts`) reads a JSON request body and refuses one above 1 MiB. Two session routes accept 16 MiB (`LIBRARY_BODY_BYTES`), because their requests grow with the library: the plan's preflight, which names every selected file of each planned release, and the undo of reviewed release changes, which sends the changes whole. Public routes keep the small limit, since anyone who can reach the server can call them.

## JSON responses

`sendJson` compresses bodies of 1 KiB or more with Brotli or gzip, whichever the request's `Accept-Encoding` prefers, off the main thread; smaller bodies, and requests that accept neither, are sent as they are. A response built for one request uses fast settings, Brotli quality 2 and gzip level 2, which keep most of the saving on repetitive JSON for a fraction of the time. Its headers are written only once compression has finished, so every JSON response carries an exact `Content-Length` instead of chunked framing. While the body is compressed, the response counts as answered: a failure in the same request does not start a second response, and if compression fails the body is sent uncompressed.

Hot JSON reads are answered through `cachedJson` (`server/cached-json.ts`) instead, which uses weak `ETag` revalidation with revision-keyed compressed buffers: the route passes a revision that changes whenever its answer may change, and the response keeps the latest revision's body, serialized once, plus a Brotli and a gzip copy compressed at the fast settings on first request, so concurrent and later requests for that revision share the same buffers. It sends `Cache-Control: private, no-cache`, `Vary: Accept-Encoding` and a weak `ETag` derived from the app version and the revision, and answers `304 Not Modified` without reading or serializing anything when `If-None-Match` names it. Session routes are checked before the route runs, so a request without a session gets `401` before any `304`.

Five reads are served from this revision-keyed cache.

## What each cached read is keyed by

Library results (`GET /api/results`) are keyed by `resultsRevision()`, which moves with every scan publish or commit, rule change, reviewed release change and clearing of scanned data. They are the slim view of the results (`LibraryResult` in `shared/contracts.ts`, projected by `libraryResults` in `server/results-view.ts`): each season result leaves out `search_titles`, which only Prowlarr searching reads, `held_episodes`, which only the import follow-through reads, and its parts' `seadex_listing` and `sonarr_episodes`, which only the scan reads to say what changed, and each listed torrent and private source keeps its hash or identity, its tracker page, its file summary (whole byte total and file count) and, as `scope_files`, only the names and sizes of the files of the release's season scope; a release taken whole names none of its files. Two kinds of release keep every file named: those of a result saved before results named their library title, which has no manifest, and a release whose file lists share a path, which a file count counts once. `selected_files` stays, as release identity includes it.

The server keeps the full results (`ResultItem`) in memory and on disk, so download review and acceptance, Usenet copy checks, Prowlarr searching and scan comparison read complete file lists. The browser's `ResultItem` and `Release` (`frontend/src/types.ts`) are the slim types, so the type checker refuses browser code that reads a complete file list or `search_titles` from the results; the shared estimators read sizes and counts from either shape through `fileSummary`, `totalBytes` and `namedFiles` (`shared/file-summaries.ts`, which also holds the torrent and file list shapes of either results: `AnyTorrent`, `AnyFiles`), so cards, upgrade estimates, bulk review, send routes and download associations read the slim results exactly as the full ones.

The projection reuses a summary while the underlying result object stays the same. A weak index groups seasons by library key for each results array. The server checks membership before conditional requests and caches up to eight serialized manifests by revision and key.

A title's file manifest (`GET /api/titles/:libraryKey/files`, the URL-encoded library key) is keyed by the same revision and the library key: it gives every season of that title with the complete file lists of its releases (`TitleFiles` in `shared/contracts.ts`, built by `server/title-files.ts`), each release named by its identity, and answers `404` for a key no title has. Release details read their file lists, episode ranges (a split season's whole release's among them), bundled specials and transfer names from it, and size transfers from the results' summaries until it arrives; a transfer named only by the client waits for the manifest unnamed, so its name does not change when the manifest lands.

A result saved before results named their library title has no manifest, so its Release details inspect the release the results name in full; the browser keeps fetched manifests for the results revision it shows (`frontend/src/title-files.ts`), asks for each title at most once at a time, starts when Compare shows a title or the pointer or focus reaches an entry to Details in Browse, and forgets them all when the revision moves.

Scan history (`GET /api/history`) is keyed by `scanHistoryRevision()`, the count of scans this process recorded plus the history file's version.

The public configuration (`GET /api/config`) is keyed by `configRevision()`, the configuration generation plus the versions of the configuration, key and secrets files and the reason the saved credentials cannot be read, if any ([saved-data.md](saved-data.md#settings-and-credentials)); it holds only what `publicConfig` returns, so a secret is never in the cached copy. While `config.json` is there but cannot be read it answers an error with the reason instead.

Server logs (`GET /api/logs`) are keyed by `recentLog()`'s revision, a per-process ID plus the log sequence and the number of lines kept, and the number of lines asked for.

The other file versions keep a tag from before a restart from matching a file that changed since; the per-process ID does that for the log. Each of these five tags also names the app version, as an update can change an answer whose files stay the same.

`/api/auth/artwork` lets browsers keep its covers for an hour (`Cache-Control: public, max-age=3600`) with a weak `ETag` from when the covers last came from AniList, and answers a matching `If-None-Match` with a 304. An empty answer, after AniList failed, stays `no-store`. The sign-in screen mounts its artwork gallery only on viewports wide enough to show it, so phones download no artwork. On desktop the bundled WebP covers under `frontend/public/auth-art/` load only once live covers fail, come back empty, or have not arrived within 2.5 seconds.

## Server log

`server/logging.ts` keeps the last 2,000 log lines in memory and serves the Server log from them, so a poll reads no file. They are seeded from the last 256 KiB of `logs/app.log` on the first read, preceded by the tail of `app.log.1` when that is the whole log and holds fewer lines than are kept (right after a rotation), and again only when the file's identity or size differs from what the app last saw (replaced, truncated, removed or appended to from outside). A read while the writer is idle touches no file: it starts an asynchronous `stat`, and a change it finds is read on the next poll.

Logging a line makes no synchronous filesystem call: the line goes to stdout and a queue, and one asynchronous writer writes queued lines in batches, making the log directory once. For each batch it opens the file, looks at its size through that handle, rotates the file when it has reached 5 MiB (`app.log` becomes `app.log.1`, keeping up to `app.log.3`), and writes the batch at the offset where the file ended rather than appending it.

On process exit, lines the writer has not written, including a batch under way, are written synchronously at that batch's offset, so the lines of a graceful shutdown reach the file, and a write of the batch that the thread pool still finishes afterwards lands the same bytes in the same place instead of a second copy.

## Static files

`server/static-files.ts` resolves the static directory once at startup (`staticFiles`, created by `server/index.ts`) and serves it without blocking: a request reads the disk only through asynchronous calls. It serves text assets compressed at the slower `small` setting (Brotli quality 6, gzip level 9; quality 11 makes the files 8% smaller but takes the start from 18 ms to 658 ms) and keeps each compressed copy in memory per file version. The Manrope font is served as WOFF2, which is compressed already and sent as it is, and the entry HTML preloads it. At startup it compresses the entry HTML, the other compressible files at the top of the static directory, and the files under `assets/`, so the first visit after a restart waits for none of them. The font and the brand icons are imported through the bundler, so they are hashed files under `assets/`.

Hashed files under `assets/` are immutable: once read, their headers, `ETag`, bytes and compressed copies stay in memory and the disk is not asked again. Every other file carries `Cache-Control: no-cache` and a weak `ETag` from its size and modification time, so a reload revalidates it with a 304 instead of downloading it again and a new deploy is still picked up at once. Such a file is looked up on every request, and a small one sent as it is (an icon, an image) is held in memory until its size or modification time changes.

## Connections and shutdown

The server keeps idle connections open for 65 seconds (`headersTimeout` 66 seconds), longer than the 10-second status poll, so a click after a pause reuses the open connection instead of reconnecting. Shutdown closes idle keep-alive connections at once, ends open event streams at once and waits only for the other requests under way, so a restart is not held up by an open browser tab: `closeServer` (`server/index.ts`) ends each event stream it finds in flight, and an event stream asked for once shutdown has begun is refused with a 503.
