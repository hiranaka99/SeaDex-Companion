# The server: routes, responses and shutdown

## Composition and routes

`server/index.ts` composes the server: it builds one route table from the `*-routes.ts` modules, applies the session check, serves static files, and owns startup and shutdown; the order of a graceful shutdown is `server/shutdown.ts`.

A route is a method, a path, an access level, and a handler (`server/router.ts`). The first route registered for a request wins (`routeTable`). Handlers answer with `sendJson` and refuse by throwing `HttpError` (`server/http-error.ts`) with the status and any extra body fields; `AuthError`, `OwnershipError`, and `UsenetSelectionError` are subclasses. Anything else that is thrown is logged and answered with HTTP 500.

The rules behind a request live with the data they change (`user-rules.ts`, `config-service.ts`), not in the handlers. Production modules and tests import their owners directly; there is no barrel module.

Identities and guards used on both sides of the API are defined once under `shared/`: `ids.ts` (info hashes, review-row keys, season tags, card keys), `guards.ts`, and `errors.ts`.

## Requests from other sites

Every `/api/` request other than a read must say `Content-Type: application/json`, also without a body, or it is answered with HTTP 415. A page of another site cannot make a browser send that header. The browser's `change` and `post` (`frontend/src/api.ts`) set it. Webhooks are exempt, as each carries its own credentials.

## Addresses in errors

`fetch` quotes an address it refuses, and a webhook address or one with a password is a secret. `fetchWithTimeout` and the SABnzbd client therefore check the address first (`requireUsableAddress`) and say what is wrong without repeating it. Saved settings are not checked for this when they are read, because a refused setting would stop the app from starting.

## Request bodies

`readJson` (`server/http-response.ts`) reads a JSON request body and refuses one above 1 MiB. Two session routes accept 16 MiB (`LIBRARY_BODY_BYTES`), because their requests grow with the library: the plan's preflight, which names every selected file of each planned release, and the undo of reviewed release changes, which sends the changes whole. Public routes keep the small limit, since anyone who can reach the server can call them.

## JSON responses

`sendJson` compresses bodies of 1 KiB or more off the main thread, with Brotli where the request accepts it and gzip otherwise, at fast settings: they keep most of the saving on repetitive JSON for a fraction of the time. Its headers are written only once compression has finished, so every JSON response carries an exact `Content-Length` instead of chunked framing. If compression fails the body is sent uncompressed.

Hot JSON reads are answered through `cachedJson` (`server/cached-json.ts`) instead. The route passes a revision that must change whenever its answer may change; the body is serialized and compressed once per revision, and a request whose `If-None-Match` names the revision gets a `304` before anything is read or serialized. Session routes are checked before the route runs, so a request without a session gets `401` before any `304`.

The `ETag` is made of the revision and the app version, as an update can change an answer whose files stay the same. File versions in a revision, or the ID the log draws for each process, keep a tag from before a restart from matching what changed since.

## What each cached read is keyed by

| Route | Revision |
| --- | --- |
| `GET /api/results` | `resultsRevision()` |
| `GET /api/titles/:libraryKey/files` | `resultsRevision()` and the library key, kept for the last eight |
| `GET /api/history` | `scanHistoryRevision()`: the scans this process recorded and the history file's version |
| `GET /api/config` | `configRevision()`: the settings generation, the versions of the configuration and key files, and why the saved credentials cannot be read, if so ([saved-data.md](saved-data.md#settings-and-credentials)) |
| `GET /api/logs` | The ID of the last line and the number of lines asked for |

`/api/results` answers a **slim view** of the results (`LibraryResult`, projected by `server/results-view.ts`): file lists are summed up to a total and a count, and only the files of the release's season scope and its cuts are named. The server keeps the full results (`ResultItem`), because download review, Usenet copy checks, Prowlarr searching and scan comparison need complete file lists. The browser's `ResultItem` and `Release` (`frontend/src/types.ts`) are the slim types, so the type checker refuses browser code that reads a complete file list from the results. Shared code reads sizes and counts from either shape through `shared/file-summaries.ts`.

Two kinds of release differ from that rule. One taken whole names none of its files. One whose file lists share a path keeps every file named, because a file count counts that path once.

A title's file manifest (`GET /api/titles/:libraryKey/files`, `server/title-files.ts`) gives the complete file lists of its releases. Release details use the results' summaries until it arrives; a transfer named only by the client waits for the manifest unnamed, so its name does not change when the manifest lands. A key no title has is answered `404`, before the conditional check. The browser asks when Compare shows a title or the pointer or focus reaches an entry to Details in Browse, and forgets its manifests when the results revision moves (`frontend/src/title-files.ts`).

`GET /api/config` holds only what `publicConfig` returns, so a secret is never in the cached copy. While `config.json` is there but cannot be read it answers an error with the reason instead.

`/api/auth/artwork` lets browsers keep its covers for an hour (`Cache-Control: public, max-age=3600`) with a weak `ETag` from when the covers last came from AniList, and answers a matching `If-None-Match` with a 304. An empty answer, after AniList failed, stays `no-store`. The sign-in screen mounts its artwork gallery only on viewports wide enough to show it, so phones download no artwork. On desktop the bundled WebP covers under `frontend/public/auth-art/` load only once live covers fail, come back empty, or have not arrived within 2.5 seconds.

## Server log

`server/logging.ts` keeps the last 2,000 log lines in memory and serves the Server log from them, so a poll reads no file and a log file changed by hand shows only after a restart. They are seeded from the last 256 KiB of `logs/app.log` on the first read, preceded by the tail of `app.log.1` when that is the whole log and holds fewer lines than are kept (right after a rotation).

Logging a line makes no synchronous filesystem call: the line goes to stdout and a queue, and one asynchronous writer writes queued lines in batches, making the log directory once. For each batch it opens the file, looks at its size through that handle, rotates the file when it has reached 5 MiB (`app.log` becomes `app.log.1`, keeping up to `app.log.3`), and writes the batch at the offset where the file ended rather than appending it.

On process exit, lines the writer has not written, including a batch under way, are written synchronously at that batch's offset, so the lines of a graceful shutdown reach the file, and a write of the batch that the thread pool still finishes afterwards lands the same bytes in the same place instead of a second copy.

## Static files

`server/static-files.ts` resolves the static directory once at startup (`staticFiles`, created by `server/index.ts`) and serves it without blocking: a request reads the disk only through asynchronous calls. It serves text assets compressed at the slower `small` setting (Brotli quality 6, gzip level 9; quality 11 makes the files 8% smaller but takes the start from 18 ms to 658 ms) and keeps each compressed copy in memory per file version. The Manrope font is served as WOFF2, which is compressed already and sent as it is, and the entry HTML preloads it. At startup it compresses the entry HTML, the other compressible files at the top of the static directory, and the files under `assets/`, so the first visit after a restart waits for none of them. The font and the brand icons are imported through the bundler, so they are hashed files under `assets/`.

Hashed files under `assets/` are immutable: once read, their headers, `ETag`, bytes and compressed copies stay in memory and the disk is not asked again. Every other file carries `Cache-Control: no-cache` and a weak `ETag` from its size and modification time, so a reload revalidates it with a 304 instead of downloading it again and a new deploy is still picked up at once. Such a file is looked up on every request, and its bytes stay in memory until its size or modification time changes.

## Connections and shutdown

The server keeps idle connections open for 65 seconds (`headersTimeout` 66 seconds), longer than the 10-second status poll, so a click after a pause reuses the open connection instead of reconnecting. Shutdown closes idle keep-alive connections at once, ends open event streams at once and waits only for the other requests under way, so a restart is not held up by an open browser tab: `closeServer` (`server/index.ts`) ends each event stream it finds in flight, and an event stream asked for once shutdown has begun is refused with a 503.
