# Development and releases

This guide covers source builds, local development, testing, and release publication. For installation and everyday use, see the [README](../README.md).

## Run from source

Requires **Node.js 26+**.

```bash
npm ci
npm --prefix frontend ci
npm start
```

`npm start` builds the server and frontend, then starts SeaDex Companion at [http://localhost:8080](http://localhost:8080).

The repository's `docker-compose.yml` builds from the current source:

```bash
docker compose up -d --build
```

The published-image Compose example in the README is for users who do not need a source build.

## Local development

Start the backend and frontend together:

```bash
npm run dev
```

Open the Vite URL printed in the terminal, normally [http://localhost:5173](http://localhost:5173). Frontend edits update automatically, and backend edits restart the API server. Vite proxies `/api` requests to the backend on port `8080`; opening port `8080` directly serves the last compiled frontend without live updates. Press Ctrl+C to stop both servers.

To run either server separately, use `npm run dev:server` or `npm run dev:frontend`.

To try Browse and Compare without connecting any services, run `npm run dev:sample` and open [the sample library](http://127.0.0.1:5173/#anime?sort=title). The local preview uses illustrative release notes, groups, sizes and episode files. Scans, downloads and changes to the library are disabled.

## Formatting

Source code is formatted with [Prettier](https://prettier.io) using the repository's `.prettierrc.json`. Run `npm run format` before committing, or `npm run format:check` to verify without writing. Documentation, JSON, and YAML files are not formatted.

## Linting

Source code is linted with [Oxlint](https://oxc.rs/docs/guide/usage/linter) using the repository's `oxlint.config.ts`. Run `npm run lint` to check the server, shared code, tests, scripts, and frontend, or `npm run lint:fix` to apply safe automatic fixes. Warnings and suppression comments that no longer suppress anything fail the check.

The configuration enables the `correctness` category with the TypeScript, Unicorn, Oxc, import, Node.js, and promise plugins, plus the React and JSX accessibility plugins for the frontend. On top of that it enables `no-empty`, `import/no-duplicates`, `typescript/no-explicit-any`, and the type-aware `no-floating-promises`, `no-misused-promises`, and `no-unnecessary-type-assertion` rules.

Linting runs in type-aware mode (`--type-aware`), which uses the `oxlint-tsgolint` dev dependency and the TypeScript compiler to check rules that need type information. ESLint is not used. Pass an async function to an event handler or callback that expects a void return as `() => void handler()`, so it is clear the promise is deliberately not awaited. Floating promises, unbound methods, and sort comparators are not checked in `tests/`, where `node:test` registers tests without awaiting them and sorting only puts values in a fixed order for comparison.

Two rules keep one reading of a domain fact in one module: `no-restricted-imports` keeps the file-name parser to the season scope and the episode map, and `no-restricted-properties` keeps a release's `ownership` to its reader in `shared/release-ownership.ts` and the modules that write or load it, a season's part records (`parts`) to the season-parts reader in `shared/season-parts.ts` and the modules that write, load or copy them, and the per-part fields of results saved before part records (`settled_parts`, `owned_by_part`, `unavailable_parts`, `anilist_ids` and the rest) to the results loader, which converts them, and a season result's stored `status` and `upgrade_available` to the season-status module in `shared/season-status.ts` and the modules that write or load them. Ask the predicates, the reader and the module instead of reading the field. Modules whose own `ownership`, `parts` or `status` mean something else (the season layout, the season scope, the download units, the Usenet runtime, HTTP responses and the rest) are exempt from that name alone, each in an override saying whose it is. The restricted names are listed once, and an override names the ones its files may read: `restrictedProperties('status')`.

Rules that conflict with deliberate patterns in this codebase are switched off in the configuration with the reason next to each. Suppress a single finding with `// oxlint-disable-next-line <rule> -- <reason>` only when the code is intentional, and always give the reason.

## Validation

- `npm run format:check` checks the source formatting with Prettier.
- `npm run lint` checks the source with Oxlint. In tests too, every promise is awaited except node:test's own `test()`, `describe()`, `it()` and `suite()` calls, so making a function async flags the calls that don't wait for it.
- `npm run typecheck` type-checks the server, the tests, and the frontend. The scripts under `scripts/` are plain JavaScript run against `dist/`; `tests/script-imports.test.ts` checks that every name they import from `dist/` is still exported there.
- `npm test` builds the server and runs backend, HTTP, scheduling, and frontend utility regressions, splitting multiple test files across up to four worker processes (`TEST_WORKERS` overrides the count; `SKIP_BUILD=1` reuses an existing `dist/`). `npm test -- episode-order release-actions` runs only the test files whose names contain one of the words. `TEST_REPORTER=dot npm test` prints a dot per test, the failures in full, and none of the application's log lines. Run tests through `npm test` rather than `node --test`: it gives each worker its own temporary `DATA_DIR`, so they never read or clear your live data or collide with one another, and sets `NODE_ENV=test`, under which the server freezes the configuration it shares with read-only readers (`readOnlyConfig()`), so a test path that modifies it fails. A test still running after 30 seconds fails as timed out, and the run then exits even if something the test left running would keep the process alive. The build never empties `dist`, so the runner skips a compiled test whose source under `tests/` was deleted. Test files in a worker share one process, so a leak guard (`tests/support/leak-guard.ts`) fails a test that leaves a live-change listener registered once its own cleanup has run, such as an event hub it never closed; the hub's listeners would otherwise go on reading state and starting timers during the tests after it. `TEST_REPEAT=200 npm test -- event-stream` runs the chosen files 200 times, each on fresh data, and stops at the first failing run: use it on a new test that depends on timing, sockets or a fake clock, since a race there can pass every local run and fail on CI.
- `npm test` and `npm run test:browser` both rebuild `dist/` and run from it, so each holds a lock on the checkout (`dist/.test-run.lock`, `tests/checkout-lock.mjs`) from its build until it ends, and a second run in the same checkout refuses to start and names the one running. Run them one after the other. A lock left by a run that was killed is taken over.
- `npm run build` builds the server and frontend for production.
- `npm run test:browser` builds the server and the frontend and checks browser workflows with isolated local fixtures. Its fixture server answers the library results and title file manifests with the built server's own projections (`dist/server/results-view.js` and `dist/server/title-files.js`), so the browser reads exactly what the server would send. Browsers treat a loopback address as a secure context and leave some functions, such as `crypto.randomUUID` and `navigator.clipboard`, out of a page opened at any other plain-HTTP address, as many people open the app. The browser is therefore started with `--host-resolver-rules` mapping `seadex.test` to 127.0.0.1, and opening `plainHttpBase` instead of `base` shows the fixtures as a page that is not a secure context; a check of something that could need one runs at both. A step that copies text clicks with `press`, as browsers let a page copy only in answer to a real click. The smoke test defaults to Microsoft Edge on Windows; set `BROWSER_PATH` to a Chromium executable on other systems.
- `npm run test:docker` builds a fresh image and checks startup, health, assets, authentication, encrypted persistence, job IDs, starting an in-app update bundle through the launcher, restart recovery, and graceful shutdown with a browser's event stream open (the container must stop within 5 seconds and exit with code 0). It uses an isolated container without mounting host data.

Tests that check how often the acquisition ledger is written wrap the work in `countLedgerWrites` from `tests/support/ledger.ts`, which resolves with the work's result and the number of atomic writes of `owned_downloads.json` it made. The same module finds active records by source hash or SABnzbd job ID for assertions.

Tests that look up hashes, search Prowlarr or sweep build their own Usenet runtime with `testUsenetRuntime` from `tests/support/usenet-runtime.ts`, and hand it their fake hash indexers and Prowlarr as its `fetch`. The global `fetch` fakes only the download clients and other services. `restart()` simulates a new process on the same data paths, and `fresh()` one on empty data paths. A test that reading search records must not copy them counts the copies with `countRecordCopies` from `tests/support/record-copies.ts`, which counts the records cloned with `structuredClone` until the test ends; status, availability and send reads should make none.

The runtime's schedulers run unpaced in tests. A test of request pacing passes the shipped pacing (`HASH_LOOKUP_PACING` from `server/usenet.ts`, `SEARCH_PACING` from `server/usenet-search.ts`) as the runtime's `pacing`, mocks `Date` and `setTimeout` with `t.mock.timers`, and waits for its lookups with `settleOnFakeClock` from `tests/support/fake-clock.ts`, which moves the fake clock a step per turn of the event loop until they settle; request start times then read in fake milliseconds. When the work also does real I/O that spans many turns, such as an NZB gzipped and stored by the search store, pass `busy`, a function that says such work is in flight: the clock then waits for it instead of moving on, so paced requests are not pushed apart by turns spent waiting for the disk.

Tests that send real requests to the composed server start the built `dist/server/index.js` with `startServer` from `tests/support/server-process.ts`, giving it its own `DATA_DIR` (and `STATIC_DIR` when they serve files), and the path of another copy of the app to start that one instead; it resolves with the server's `baseUrl` once it listens, and `stop()` ends it. To read a response as it arrives on the wire, still compressed, use `rawGet` from `tests/support/http-client.ts`. To read the event stream, `openEventStream` from `tests/support/event-stream.ts` opens it and parses its events as they arrive: `next()` waits for the next one other than a heartbeat, with its `id` when it has one (and rejects after a timeout), `heartbeats()` lists the data of the `heartbeat` events received so far, `received()` gives every byte so far, `ended` resolves once the server ends it, and `close()` drops it. `tests/event-stream.test.ts` runs the composed server in its own process (`makeServer`), so a test can drive the scan coordinator (`createScanCoordinator`), change the results or the download jobs (`downloadJobs`) directly, or write log lines with `log`, and watch the events that follow.

Tests of the live event stream make an event hub with `createEventHub` (`server/event-stream.ts`), serve it over HTTP in the test and read it with `openEventStream` from `tests/support/event-stream.ts`. A test closes each hub it makes (`hub.close()`), so the hub stops hearing the owners' signals once the test ends. A client that drops its stream sees it end at once, but the hub learns of it only when the server sees the connection close, which can be a turn of the event loop later: before asserting what the hub does with no stream open, wait for the server-side response to close, as `closedOnServer()` in `tests/event-stream-downloads.test.ts` does.

Tests of the browser's live-update code (the event client, `followLiveTopic`, the status, download and bulk-job stores, the free-space cache and the log poll) build it without React or a browser, from the stand-ins in `tests/support/live-stream.ts`. `fakeLiveEvents()` gives a tab: its page (`fakePage`), whose timers wait until the test runs them (`run(delay)`, `runAll()`) and whose clock moves only when the test moves it (`advance(ms)`), which the test hides, shows, closes and reopens; its event client over `FakeEventSource` streams the test opens, feeds and drops (`stream()`); pass `eventSource: false` for a tab that never connects and polls. Build each store with `{ events, page: page.page, read }` (and `statuses` for the stores that take the status), with a reader the test answers; `fakeStatusFeed()` stands in for the status store where the test reports the status by hand, and `idleStatus(changes)` gives a status. Give each tab of a test a page and event client of its own. Never patch `window`, `document`, `fetch` or the global timers.

Tests that need scan results in place await `seedResults` from `tests/support/results.ts`, which commits them as a finished scan would (`commitResults`, written to the test's `DATA_DIR`), or clears them when given none. Readers then see them through `currentResults()` and `committedResults()`, with the ignore rules and unseen release changes applied; there is no other way to put results in, and a scan in a test commits its results the same way. `resetRuntimeForTests` drops a running scan's snapshot as a restart would and keeps the saved results.

Tests of what one scan changes against the one before it (ended ignores, release changes, history, notifications) build a `scannedLibrary` from `tests/support/scanned-library.ts`: a real scan service over faked Sonarr titles, or Radarr movies with `movie: true`, and their SeaDex entries. Its last argument is the indexers Prowlarr has. Between two scans (`scan()`, `failedScan()` for one that fails while saving, or `scanWithRadarrDown()` for a partial one, which reads the Sonarr titles through a faked API and cannot reach Radarr) the test changes what SeaDex lists (`list`), what the library holds (`hold`), which episodes Sonarr has (`addEpisodes`), whether AniList finds the title (`unmatch`, and `match` to find it again) or how many episodes it counts in each part of a title given `cours` (`countCours`), then reads the season, its recorded release changes, the history entry's changes and what was announced. `splitCandidate` gives a release spread over several torrents. Call `isolateScans({ beforeEach, afterEach })` with the hooks of such a suite: each of its tests then starts with no results, user rules or unseen changes, and the files that were there are put back.

Tests of a file that cannot be saved wrap the work in `failingWrites` from `tests/support/failing-writes.ts`, which fails every atomic write of the file it names until the work is done. `onFullDisk` from `tests/support/full-disk.ts` fails every synchronous write as a full disk does, leaving an empty file behind.

Tests that need a season result build it with `seasonResult({ parts, ...seasonFields })` from the same module (defined in `tests/support/season-result.ts`, which imports types only). Each part is described as the season-parts reader (`shared/season-parts.ts`) gives it: its key (`''` for the unnamed part), outcome, link, notes, whether it is settled or ignored, its local size and the groups holding it. The builder writes the season's part records (`parts`), and when no parts are given, one for each part its releases are tagged with, or the unnamed part; use it rather than writing part records by hand. `partRecord` gives one record, for the structural seasons of the download-plan policy. Tests of browser code take a result as the browser reads it, the slim library result of `GET /api/results` (`server/results-view.ts`): `libraryItem(fields)` gives a complete scan result that way and `librarySeason({ parts, ...seasonFields })` a `seasonResult`, both projected as the server sends them. The browser smoke test, which Node runs from its TypeScript source, imports the builder from `./support/season-result.ts` with its `.ts` extension; `rewriteRelativeImportExtensions` in `tsconfig.json` turns that into `.js` when the tests are compiled.

Tests that need a SeaDex entry build it with `seadexEntry` from `tests/support/seadex-entry.ts`, which takes the entry's release list (and optionally its `url` and `notes`) and gives the entry as the catalog reading would. It is the one place in the tests that knows an entry's shape: use it rather than writing a `SeaDexEntry` literal.

Tests that assess a title import `assessTitle` from `tests/support/assessment.ts`, the scan's one call per library item, and `assessedSeason` to pick one season's result from it. It fails any season's result that breaks a listing rule from `tests/support/listing-invariants.ts`: a source file selected for two parts (explicitly or by taking the whole source), one release listed twice for the same covered episodes in a part, a release excluded for its episode order that is the target or selects files, a release whose selected files name one episode twice (unless they are the pieces of an episode split over several files), or a release listed at size 0 with no files selected. How a title's seasons divide into parts is tested in `tests/season-layout.test.ts`, with season layouts built from AniList entries and Sonarr's episodes alone, without releases.

For tests that answer AniList requests, `parseGraphQL(init)` in `tests/support/anilist.ts` returns the query, variables and ID pages. It checks the metadata page aliases and 50-ID limit. Pass those pages to `metadataPages(pages, read)` to build the response's `data`. The helper reverses the records on each page so the test exercises matching by ID. In `tests/scan-performance.test.ts`, `hundredTitleScan()` provides a Sonarr library, a controllable clock and the page sizes for each AniList request. Passing a cache file seeds the title matches on disk.

### Measuring runtime performance

Run `npm run build` and then `node scripts/benchmark-runtime.mjs` from the repository root.
The benchmark uses a temporary data directory, offline metadata and a simulated Sonarr. The last line
reports median milliseconds from five runs after a warm-up, the number of whole releases and reused
cards, and a digest of the scan, library, cards, upgrade totals and release hashes. Compare that digest
across builds. To time compression on identical input, pass the same built static directory as the
first argument to both runs. The fixture is 1,000 one-season
titles, 600 of them listed on SeaDex. The time that services take to answer is not included.

For alternating rescans, run `node scripts/benchmark-runtime.mjs --compare-scans <baseline-dist>`
with a separate compiled `dist` directory from the build being compared. Each build has its own
temporary data directory. After two warm-up pairs the script reports 14 pairs and their medians
and checks that both builds returned identical results.

### Replaying SeaDex entries

When a title's releases look wrong (listed twice, scoped to the wrong episodes, the wrong target), replay its real SeaDex entries before reading code. Start from the title:

```sh
npm run replay:seadex -- --series "To LOVE-Ru" --files
```

`--series` looks the title up on AniList as a scan does and replays every season of its match with AniList's IDs, episode counts and titles (`--season <n>` replays one). It fetches the seasons' entries from seadex.moe and assesses each for a one-title library that holds every episode of the season. AniList's match says nothing of the title's Sonarr seasons, so give the series' TVDB ID with `--tvdb` or its seasons with `--sonarr` (below); without either, the replay assumes each season has AniList's episode count and its output starts with `Sonarr seasons assumed from AniList`. It then prints each part's releases with the episodes they select and the bundled specials they take, and lists any broken listing rule with exit code 1. `--files` also prints every file of each release, `+` picked and `-` left out. Run it with `--help` for every option. `--save <file>` keeps the fetched entries, and `--from <file>` replays them offline.

To replay entries by hand, as for a season whose Sonarr numbering differs from AniList's, give the AniList IDs (one per part, in order) and their episode counts:

```sh
npm run replay:seadex -- --alid 131518,162670 --episodes 11,11 --season 3 --sonarr 24,11,22,37 --own sam
```

`--episodes` gives AniList's count per part. `--sonarr` gives the title's Sonarr seasons, so the replay describes a library that can exist: each season's episode count under the series' episode order, from season 1 on, as TVDB has them. The replay numbers each season's episodes from 1 and their absolute numbers through the series in order, and gives the library item those episodes as the library reader does. Where TVDB numbers absolutely in another way (it gives some specials an absolute number), or the series' specials matter, pass a saved Sonarr episode list with `--sonarr-episodes <file>` instead: the JSON answer of Sonarr's `/api/v3/episode?seriesId=<id>`, which `tests/fixtures/sonarr/fate-grand-order-babylonia-episodes.json` is an example of. When the series follows another episode order than AniList, give the counts of that order and the order with `--order` (`official`, `dvd`…, as Sonarr v5 names it; leave it out to replay a Sonarr v3 series). `--own-files <group>` puts that group's listed files in the library byte for byte, so ownership is proven by file size rather than by group name. For example, Panty & Stocking's Season 2 in DVD order, where NAN0's 30 segment files do not fit:

```sh
npm run replay:seadex -- --alid 151799 --episodes 13 --season 2 --sonarr 13,13 --order dvd --own GetItTwisted
```

A multi-series release (see `GLOSSARY.md`) needs each part's AniList title, which a scan takes from AniList. `--series` passes it; with `--alid`, give `--title` once per part, in the same order. Without it, the replay selects every series' files. For example, To LOVE-Ru's Season 1 from Holomux's multi-series release:

```sh
npm run replay:seadex -- --alid 3455 --episodes 26 --title "To LOVE-Ru"
```

A multi-season batch (see `GLOSSARY.md`) is read against the title's other seasons, which a scan has in the title's AniList chain. `--series` passes them all; with `--alid`, give each one with `--other <season>:<id>=<episodes>` (repeat the option, and list a season's parts with commas). Without it, the replay reads the batch as the season's own and takes its first episodes. For example, Valvrave the Liberator's Season 2 from FFF's batch numbered 01–24:

```sh
npm run replay:seadex -- --alid 18295 --episodes 12 --season 2 --other 1:16668=12 --sonarr 12,12
```

`--tvdb <id>` reads the series' episodes, specials and absolute numbers from TVDB through Sonarr's metadata service (`skyhook.sonarr.tv`), the episodes Sonarr itself would list, in place of `--sonarr`; `--save-episodes <file>` keeps them, as for a fixture under `tests/fixtures/sonarr/`. With `--series`, it replays the title as a scan reads it: every season TVDB has aired, against AniList's whole chain, which the season layout aligns with them. This is the replay to reach for when a season looks matched to the wrong AniList entry:

```sh
npm run replay:seadex -- --series "Tokyo Revengers" --tvdb 393478
```

Without `--tvdb`, `--series` replays one Sonarr season of each of AniList's seasons, which is not always how TVDB cuts the title: TVDB keeps Black Lagoon's two AniList seasons as one season of 24. Where they differ, replay the season by hand with `--alid`, the parts TVDB puts in it and `--sonarr` or `--tvdb`.

For a Radarr movie, start from its title with `--movie`, which looks it up on AniList as a scan does for a movie and prints the file the movie takes of each release, or `whole torrent`. Radarr's year and other titles, which a scan also goes by, are not known here, so the title can lead to another film: "The Girl from the Other Side" finds the 2022 one, with or without a year. For the 2019 one, give a title only it has on AniList (`"Totsukuni no Shoujo"`), or its AniList ID with `--alid 108354`, as below. Adding the year (`"<title> (2019)"`) helps only where both films have that title on AniList:

```sh
npm run replay:seadex -- --movie "Broken Blade 3" --files
```

With `--alid`, nothing is looked up: `--movie` is one of the movie's AniList titles, and `--title` gives the others (repeat the option). The movie's file is told by those titles, so give both the English and the romaji one. `--own-file <name>` puts that listed file in the library, to check what a library holding it, or another movie of the same torrent, owns. `replayMovie` does the same from a test.

For an entry that TVDB splits into several Sonarr seasons (split seasons), pass `--split` with each season's episode count instead of `--episodes` and `--season`, for example `npm run replay:seadex -- --alid 269 --split 20,21,22,28,18,22,20,16,22,16,7,17,36,51,26,24` for Bleach. The split seasons are the Sonarr seasons, so it takes no `--sonarr`. It prints every split season's releases and, for each release that covers more than its season, the seasons and files of its whole release. `replaySplitCatalog` does the same from a test, as `tests/seadex-replay.test.ts` does with Bleach. Both replays finish their results as a scan adds them (`finishResults`), so they check the results as the app serves them.

Saved entries live in `tests/fixtures/seadex/`. `tests/fixtures/seadex/cases.json` says for each fixture what it holds, when it was fetched, and the cases it is replayed in: a replayed `season` with the title's Sonarr `seasons`, a `split`, or a `movie` with its `alid` and AniList `titles`, with the same options as the command line. A `split` also takes release `preferences`, such as `{ "accept_alternatives": true }`, in place of the defaults. Each Sonarr season gives its `episodes` count, optionally its `specials` (each with its `episode` number in season 0, `title` and `air_date`, and no absolute number, so one is never a leading episode, as the counted episodes have no dates; a case that needs another names a saved list, below), and the `parts` of its SeaDex entries where it has them, as `--alid` and `--other` do. A case can name a saved Sonarr episode list under `tests/fixtures/sonarr/` as `sonarrEpisodes` in place of the counts and specials. A case that gives AniList's `chain` (each AniList season's parts, in order, with AniList's `year` where it decides the match) and a `sonarrEpisodes` list replays the whole title as `--series` with `--tvdb` does, every season shown by its `now` day aligned by the season layout, so it guards which AniList entries each Sonarr season takes (`tests/fixtures/seadex/tokyo-revengers.json` is one). Every case states the seasons TVDB has, never AniList's, and `tests/seadex-replay-library.test.ts` fails on a case that leaves a count to AniList. `npm run replay:seadex -- --case bleach` replays every case of one fixture. `tests/fixtures/seadex/movies.json` holds the movies: one of a torrent of six (Broken Blade 3), one of a multi-series release (Kizumonogatari Part 2), one numbered by chapter (The Garden of Sinners 3), one beside numbered extras (Venus Wars), two that only one of their titles tells from the other files (Nichijou Episode 0 and The Empire of Corpses), and two taken whole, as several files fit the title (Pop in Q) or one entry covers two movies (Date A Bullet).

Each fixture's replayed listing is recorded beside it in `<fixture>.listing.txt`, and `npm test -- seadex-listings` fails when a replay lists anything else. After a change to the catalog, the season layout, the title assessment or the season scope that moves a listing on purpose, run `UPDATE_LISTINGS=1 npm test -- seadex-listings` and read the diff of the listing files: every line it changes is a listing the change moved.

How file names read is recorded the same way, over one real name of each way the catalog names its files: `tests/fixtures/file-names.txt` gives each name's episode as `episodeFromFilename` reads it (`S1:5`, `S1:14-15` for a file of two, `-:5?` for an unlabelled number, `-:15/1?` for "15 Part 1" and `-:9/a?` for "09a", `∅` for none) and its series title as `episodeTitle` reads it. `npm test -- file-names` fails when a name reads otherwise; after a change to how file names are read, run `UPDATE_LISTINGS=1 npm test -- file-names` and read the diff. To add a name, append a line `?<tab><tab><name>` and rewrite the file.

To turn a case into a regression test, save its entries with `--save`, add the fixture and its cases to `cases.json`, record its listing with `UPDATE_LISTINGS=1`, and assert what the listing means with `replayCase` from `tests/support/seadex-replay.ts`, as `tests/seadex-replay.test.ts` does.

### Replaying mixed ownership

`--own` accepts a comma-separated list of release groups. A bare name holds the whole season. Append an inclusive range of Sonarr episode numbers to hold only those episodes. Repeated ranges for one group are combined. With `--split`, a range counts the entry's episodes through its seasons, so `--split 58,78,12 --own "sam:1-75,Vodes:76-148"` holds sam through the seventeenth episode of Season 2. For example, these files settle Black Clover under the default preferences.

```sh
npm run replay:seadex -- --from tests/fixtures/seadex/black-clover.json --alid 97940 --episodes 170 --sonarr 170 --own "CloverKnights:1-51,iAHD:52-100,iAHD:101-170"
```

In tests, `seasonResult` accepts `uncoveredEpisodes` on a part. Use synthetic assessment tests for gaps that do not occur in the real TVDB season.

### Auditing the whole catalog

A fixture replays a few titles; a change to how file names are read, the episode map, the season layout, the season scope or which file a movie takes can move listings of titles no fixture holds. Before such a change is done, audit the whole catalog:

```sh
npm run audit:catalog
```

The audit loads the catalog once and reuses the season layout and file scopes from each title's
assessment for the diagnostic listing. Cached source files are rewritten only when fetched or extended.

It replays every TVDB series that holds a SeaDex entry as a scan reads it, starting from the AniList entry a scan matches by TVDB ID where there is one, its real seasons from Sonarr's metadata service against AniList's chain, and prints what reads wrong: listing rules broken, releases missing episodes of their part, releases that do not fit the episode order, releases no season lists, releases taken whole although their episodes can be read, and Sonarr seasons matched to other AniList entries than [Fribb's anime-lists](https://github.com/Fribb/anime-lists) give. That list is community-kept, so a disagreement is a lead to read, not a bug. `--show <finding>` prints each finding of one kind, and `--tvdb <id,…>` audits only those series, and no movies. It exits with code 1 when a listing rule is broken.

The first run downloads the SeaDex catalog, AniList's metadata for every entry and its sequels, Fribb's list, about 1,600 TVDB series and some 500 Radarr movies into `.cache/catalog-audit/` (ignored by Git), which takes several minutes as AniList allows about 30 requests a minute; later runs reuse them and take seconds, and `--refresh` downloads them again. Each run writes every season's AniList entries and every listed release's season scope to `.cache/catalog-audit/listing.txt` and prints the lines that moved since the last run, so run it once before a change and once after: every moved line is a title the change reads differently. The movies' listing is `movies.txt` beside it, compared the same way.

After the series, the audit replays the movies: every entry SeaDex lists that a Radarr movie stands for, with what Radarr's own metadata service, which needs no API key, says of the movie. An entry's movies are those of its TMDB IDs in Fribb's list. That list gives most films released as a set, such as *Broken Blade*, no ID, so any other movie or single episode is searched for by its AniList titles, and the one movie of such a title released within a year of it is taken. A movie's file is told by its AniList entry alone, so each entry is replayed once, whatever a scan would match the movie to. The movies' findings, each printed by `--show`, are:

- `movie-violations`: listing rules broken, which also exit with code 1.
- `movie-mismatched`: a movie whose title, year and other titles in Radarr lead to another AniList entry than the one expected, so a scan matches it there. A `radarr.json` cached before the audit kept the other titles has none until `--refresh`.
- `movie-inexact`: a movie none of whose Radarr titles is an AniList title. A scan then takes one of the entries AniList's search answers, which the audit does not ask, so it cannot tell which.
- `movie-whole`: a release of several videos taken whole for an entry of one episode. Where another release of the entry holds one of those videos alone, as AnimeBytes' listing of a batch often does, the finding names it: that is the movie's file.
- `movie-other`: a release giving another file than that one.
- `movie-small`: a release giving a file under half the size of its largest video, which may be an extra or a trailer. A short special beside a series is meant.
- `movie-shared`: one file taken for two AniList entries.
- `movie-unfound`: an AniList movie for which no Radarr movie was found. It is replayed all the same.

A match is judged against the AniList entries the audit has cached, which are those SeaDex lists and their prequels and sequels: an entry outside them with the same title is not seen, and neither is a movie SeaDex does not list that a scan would match to an entry it does.

See the [maintainability notes](maintainability/) for how each subsystem is built and why; [AGENTS.md](../AGENTS.md) lists what each file covers.

## Git hooks

`npm ci` installs the [Husky](https://typicode.github.io/husky/) hooks in `.husky/`. Before each commit, the hook formats the staged files with Prettier and runs `npm run lint`. Before each push, the hook runs `npm run typecheck`. The test suites run in CI on the pull request, so run the test files your change affects before pushing, and merge once CI passes.

## Continuous integration

The [CI workflow](../.github/workflows/ci.yml) runs on every pull request, and on every push to `main` unless only Markdown files, `docs/` or `LICENSE` change. Its jobs run side by side:

- **Format, lint, typecheck and test** runs `zizmor` (configured in `.github/zizmor.yml`) whenever `.github/` changes, builds and typechecks in parallel with `lint`, and runs `npm test` across parallel workers with `format:check` overlapping in the background.
- **Browser smoke test** runs `npm run test:browser` in the runner's Google Chrome as two parallel jobs, each running two parts side by side (`BROWSER_WORKERS=2`).

A last job, **check**, passes only when all of them did. The "Require CI" ruleset requires it before a pull request merges into `main`, so renaming the job means changing the ruleset too. Repository admins can bypass the ruleset, which lets a release commit be pushed straight to `main`.

The [Docker image workflow](../.github/workflows/docker.yml) builds the production image for amd64 and runs `tests/docker-smoke.mjs` against it. Pull requests run it when they change the image's packaging (`Dockerfile`, `.dockerignore`, `docker-entrypoint.sh`, the package and lock files, `tsconfig.json`, `scripts/`) or any server or shared code (`server/`, `shared/`), since the container checks cover startup, shutdown and updates, which code anywhere in the server can reach. Pull requests read the shared build cache without uploading intermediate layers; every push to `main` refreshes the cache for releases. It is the only run of these checks for a change made on a machine without Docker.

The browser smoke test is one sequence of checks, cut into four parts of about equal length. `npm run test:browser` runs them all in one browser, `BROWSER_WORKERS=4 npm run test:browser` runs the parts in parallel browsers, and `npm run test:browser -- 2/4` runs only the second. Within a part, a check may rely on what the checks before it left behind. A part itself must pass in a browser and fixture server that have just started, so anything two parts need is declared above the first. To add a part, wrap its checks in `runsPart` and update `PARTS` in `tests/browser-smoke.ts` and `tests/run-browser-smoke.mjs`.

The browser smoke test waits for app state, not for wall-clock time. `browserClock` wraps `Date`, `setTimeout`, and `setInterval` on every loaded document while keeping normal real-time scheduling; checks that verify polling intervals, grace periods, or idle silence call `advanceClock(ms)` to jump the browser's clock and fire due timers in order instead of sleeping. When a check needs the app's next status poll, it calls `pollStatusNow()`, which hides the tab and shows it again, as the app then polls at once instead of after the 10-second idle interval, also while an earlier poll is on its way. To check what the app does in a background tab, `setPageHidden(true)` makes `document.hidden` and `visibilityState` report a hidden page and tells the app, as the browser does; `setPageHidden(false)` puts the browser's own answer back and tells the app again. To check that the page has dealt with an answer, or that it sent no request, `countReads(path)` counts in every page loaded from then on the reads of that path: wait for its `allAnswered`, then for `nextFrames` when what follows depends on React having rendered the answer, compare its `sent`, and call `stop()` at the end. To check what a page shows while a read is on its way, set the fixture's `historyHeld` to a promise: `/api/history` answers only once it resolves (set it back to `null` afterwards). Saving the configuration goes through the server's own `applyConfigUpdate` and `publicConfig`, so the fixture tidies, refuses and leaves out what the server does; `storedConfig` is what the last save left there, keys included. The fixture serves no event stream unless `eventStreamServed` is set, so the app polls and `pollStatusNow()` works; a check of the event stream sets it, reloads, pushes the fixture's status with `sendStatusEvent()` and its bulk job (`bulkState`) with `sendDownloadJobEvent()` and its download progress with `sendDownloadsEvent()`, and drops the open streams with `endEventStreams()` (clear `eventStreamServed` first, or the browser reconnects). Like the server, the fixture opens each stream with a heartbeat, the status and the bulk job. A stream the Log page opens asks for log lines (`logEventStreams` holds those); `writeLogLine(line)` adds a line to the fixture log and sends it to them as a `log` event. To stand in for a proxy that buffers the stream, set `eventStreamBuffered` before the stream opens: the stream's headers arrive but everything it is sent is held back until `releaseBufferedEvents()` delivers it. A check that spans tabs opens another with `openTab(url)`, in a window of its own so that both tabs are shown, which answers `wait(expression)` for that tab and `close()`, which closes it as a person does.

To check what re-renders, a smoke check wraps the interaction in `recordRenders(during)`. It returns the components React rendered meanwhile, each named by where it sits on the page: `card <key>` for a library card, `scan <id>` for a Scan history scan, `settings-panel <tab>` for a Configuration panel, `draft-state` for a part of a panel that follows the draft's unsaved changes (marked `data-follows-draft`), `timestamp` for the mobile "Updated …" line, otherwise the element it renders, such as `div.progress-fill`. It reads React's DevTools hook, which `renderRecorder` installs before the app loads and which production builds report to as well.

## Dependency updates

[Dependabot](https://docs.github.com/code-security/dependabot) is configured in [`.github/dependabot.yml`](../.github/dependabot.yml). Every Monday it checks for new versions and opens pull requests, which run CI like any other pull request:

- **npm** (`/` and `/frontend`): minor and patch updates are grouped into one pull request per directory for production packages and one for development packages. Each major update gets its own pull request. Releases younger than 3 days (7 for majors) are skipped, which gives the registry time to catch broken or compromised publishes. `@types/node` majors are ignored because they follow the Node.js runtime.
- **GitHub Actions**: all action updates arrive in one pull request, with the pinned SHA and its version comment updated together. Releases younger than 3 days are skipped. Dependabot cannot tell majors apart for actions, so there is no separate major cooldown.
- **Docker**: proposes a new `node:<major>-alpine` base image once it is 7 days old, the npm cooldown for majors. Patch and minor Node.js releases already arrive on every image build. A Node.js major update also needs `node-version` in every workflow, `engines` in `package.json`, and `@types/node` changed in the same pull request. Close pull requests for odd-numbered, non-LTS majors; Dependabot then ignores that version.

Dependabot security updates are separate from this schedule. They open a pull request as soon as an advisory affects a locked version, with no cooldown.

A production package update in the root `package-lock.json` changes the container runtime, so the next release needs a new image instead of an in-app update (see [In-app update package](#in-app-update-package)). Batch these updates into one release where possible. Frontend packages and development packages do not affect the runtime.

To control Dependabot from a pull request, comment `@dependabot rebase`, `@dependabot recreate`, `@dependabot ignore this major version`, or `@dependabot ignore this dependency`.

## Usage statistics

Installs send the anonymous usage report (`shared/usage-report.ts`) to the usage Worker at `usage.hiranet.de`. The Worker takes the reports of SeaDex Companion and H-Tosho, keeps them in Cloudflare D1, and serves the usage dashboard. It lives in its own private repository, [hiranaka99/usage-stats](https://github.com/hiranaka99/usage-stats), whose README covers deploying it, setting it up from nothing, Cloudflare Access and reading the numbers. The README here lists what users are told a report holds; keep it in step with the report's fields.

Released installs send to `USAGE_REPORT_URL` (`https://usage.hiranet.de/v1/reports`) for as long as they run, so that address must keep answering.

The development server (`npm run dev`, `npm run dev:server`) sends no report: it reads `scripts/dev.env`, which sets `DO_NOT_TRACK=1`. To try the report from it, start it with `DO_NOT_TRACK=0`, which wins over the file. `npm start` runs the built server like any install and reports once it has run for 10 minutes; set `DO_NOT_TRACK=1` in its environment to keep it out of the numbers. Tests never send a report.

### Changing the report

The Worker's SeaDex Companion entry (`apps.ts` in usage-stats) restates the checks of `shared/usage-report.ts`. It refuses a report with a field it does not know or without one it expects, and installs keep sending the fields of the version they run. To add a field:

1. Change `shared/usage-report.ts` and the server here.
2. In usage-stats, make the entry accept reports with and without the field, and deploy the Worker.
3. Only then release a version that sends it.

Never add a field that holds an address, a name, a key, a title or an exact count, and add each new field to the README's list. `tests/usage-report.test.ts` checks the report the server builds against `parseUsageReport`.

## Publishing a release

The [Publish Docker image workflow](../.github/workflows/docker-release.yml) builds and pushes Linux amd64 and arm64 images when a GitHub release is published.

Configure these repository secrets under **Settings → Secrets and variables → Actions**:

- `DOCKERHUB_USERNAME`: the Docker Hub account with push access to `hiranaka/seadex-companion`.
- `DOCKERHUB_TOKEN`: a Docker Hub access token with write permission for that repository.

Before publishing:

1. Update `package.json` and `frontend/package.json`, including the root package versions in both lockfiles. The UI reads its installed version from `frontend/package.json`.
2. Finish the draft release notes in `docs/releases/unreleased.md`, which pull requests add to, and have them reviewed. The release commit deletes the draft; its text becomes the body of the GitHub release, the only published copy.
3. Run the relevant validation commands above and review the changes.
4. Commit the changes and push the commit and matching version tag, such as `v2.6.1`.
5. Publish the GitHub release using that tag and the reviewed notes, which `git show v2.6.1~1:docs/releases/unreleased.md` prints for that tag, then verify the Docker publishing workflow completes successfully.

The release tag must match both package versions. A stable release such as `v2.6.1` publishes `:2.6.1`, `:2.6`, and `:latest`; prereleases publish only their full version tag. The workflow validates the package versions, runs the same checks as CI (formatting, lint, typecheck, server tests and the browser smoke test), and builds the production Dockerfile before pushing images. It installs packages without the npm cache, so nothing another workflow cached can reach the published image or update package.

To rerun publication, use **Actions → Publish Docker image → Run workflow** with an existing release tag and the prerelease option when appropriate. Publishing an image does not update running containers. Users either install the release in-app or pull the image and recreate their containers.

### In-app update package

After the images are pushed, the workflow attaches two assets to the GitHub release with the built-in `GITHUB_TOKEN` (the job has `contents: write`; no extra secret is needed):

- `seadex-companion-app-<version>.tar.gz`: the compiled server and frontend.
- `seadex-companion-update.json`: the package's size and SHA-256, and the container runtime it needs.

Running installations read the manifest from the latest release. They offer **Install and restart** only when the runtime matches the image they run. Otherwise they warn that a new Docker image is required and list what changed. The runtime covers:

- the `Dockerfile` and `docker-entrypoint.sh`, including the Node.js version and system packages;
- `server/launcher.ts`;
- every production package version in `package-lock.json`.

A change to any of these makes the release an image-only update for every existing installation. Group such changes into one release where possible, and say so in its release notes. A release without the manifest, for example while the workflow is still running, is also reported as needing a new image; installations check again within five minutes.

To build and inspect the package locally:

```bash
npm run build
node scripts/release-bundle.mjs bundle release-assets
```

The first release that contains the launcher must be installed by pulling the image, because older images cannot install updates in-app.
