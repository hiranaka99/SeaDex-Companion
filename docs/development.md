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

## Formatting

Source code is formatted with [Prettier](https://prettier.io) using the repository's `.prettierrc.json`. Run `npm run format` before committing, or `npm run format:check` to verify without writing. Documentation, JSON, and YAML files are not formatted.

## Linting

Source code is linted with [Oxlint](https://oxc.rs/docs/guide/usage/linter) using the repository's `.oxlintrc.json`. Run `npm run lint` to check the server, shared code, tests, scripts, and frontend, or `npm run lint:fix` to apply safe automatic fixes. Warnings and suppression comments that no longer suppress anything fail the check.

The configuration enables the `correctness` category with the TypeScript, Unicorn, Oxc, import, Node.js, and promise plugins, plus the React and JSX accessibility plugins for the frontend. On top of that it enables `no-empty`, `import/no-duplicates`, `typescript/no-explicit-any`, and the type-aware `no-floating-promises`, `no-misused-promises`, and `no-unnecessary-type-assertion` rules.

Linting runs in type-aware mode (`--type-aware`), which uses the `oxlint-tsgolint` dev dependency and the TypeScript compiler to check rules that need type information. ESLint is not used. Pass an async function to an event handler or callback that expects a void return as `() => void handler()`, so it is clear the promise is deliberately not awaited. Floating promises, unbound methods, and sort comparators are not checked in `tests/`, where `node:test` registers tests without awaiting them and sorting only puts values in a fixed order for comparison.

Two rules keep one reading of a domain fact in one module: `no-restricted-imports` keeps the file-name parser to the season scope and the episode map, and `no-restricted-properties` keeps a release's `ownership` to its reader in `shared/release-ownership.ts` and the modules that write or load it, a season's part records (`parts`) to the season-parts reader in `shared/season-parts.ts` and the modules that write or load them, and the per-part fields of results saved before part records (`settled_parts`, `owned_by_part`, `unavailable_parts`, `anilist_ids` and the rest) to the results loader, which converts them, and a season result's stored `status` and `upgrade_available` to the season-status module in `shared/season-status.ts` and the modules that write or load them. Ask the predicates, the reader and the module instead of reading the field. Modules whose own `ownership`, `parts` or `status` mean something else (the season layout, the season scope, the download units, the Usenet runtime, HTTP responses and the rest) are exempt from that name alone, each in an override saying whose it is.

Rules that conflict with deliberate patterns in this codebase are switched off in the configuration with the reason next to each. Suppress a single finding with `// oxlint-disable-next-line <rule> -- <reason>` only when the code is intentional, and always give the reason.

## Validation

- `npm run format:check` checks the source formatting with Prettier.
- `npm run lint` checks the source with Oxlint. In tests too, every promise is awaited except node:test's own `test()`, `describe()`, `it()` and `suite()` calls, so making a function async flags the calls that don't wait for it.
- `npm run typecheck` type-checks the server, the tests, and the frontend. The scripts under `scripts/` are plain JavaScript run against `dist/`; `tests/script-imports.test.ts` checks that every name they import from `dist/` is still exported there.
- `npm test` builds the server and runs backend, HTTP, scheduling, and frontend utility regressions. `npm test -- episode-order release-actions` runs only the test files whose names contain one of the words. `TEST_REPORTER=dot npm test` prints a dot per test, the failures in full, and none of the application's log lines; the pre-push hook runs it this way. Run tests through `npm test` rather than `node --test`: it gives them a temporary `DATA_DIR`, so they never read or clear your live data, and sets `NODE_ENV=test`, under which the server freezes the configuration it shares with read-only readers (`readOnlyConfig()`), so a test path that modifies it fails. A test still running after 30 seconds fails as timed out, and the run then exits even if something the test left running would keep the process alive. The build never empties `dist`, so the runner skips a compiled test whose source under `tests/` was deleted. All test files share one process, so a leak guard (`tests/support/leak-guard.ts`) fails a test that leaves a live-change listener registered once its own cleanup has run, such as an event hub it never closed; the hub's listeners would otherwise go on reading state and starting timers during the tests after it. `TEST_REPEAT=200 npm test -- event-stream` runs the chosen files 200 times, each on fresh data, and stops at the first failing run: use it on a new test that depends on timing, sockets or a fake clock, since a race there can pass every local run and fail on CI.
- `npm test` and `npm run test:browser` both rebuild `dist/` and run from it, so each holds a lock on the checkout (`dist/.test-run.lock`, `tests/checkout-lock.mjs`) from its build until it ends, and a second run in the same checkout refuses to start and names the one running. Run them one after the other. A lock left by a run that was killed is taken over.
- `npm run build` builds the server and frontend for production.
- `npm run test:browser` builds the server and the frontend and checks browser workflows with isolated local fixtures. Its fixture server answers the library results and title file manifests with the built server's own projections (`dist/server/results-view.js` and `dist/server/title-files.js`), so the browser reads exactly what the server would send. It defaults to Microsoft Edge on Windows; set `BROWSER_PATH` to a Chromium executable on other systems.
- `npm run test:docker` builds a fresh image and checks startup, health, assets, authentication, persistence, download recovery, and shutdown with an open event stream in an isolated container.

Tests that check how often the acquisition ledger is written wrap the work in `countLedgerWrites` from `tests/support/ledger.ts`, which resolves with the work's result and the number of atomic writes of `owned_downloads.json` it made. The same module finds active records by source hash or SABnzbd job ID for assertions.

Tests that look up hashes, search Prowlarr or sweep build their own Usenet runtime with `testUsenetRuntime` from `tests/support/usenet-runtime.ts`, and hand it their fake hash indexers and Prowlarr as its `fetch`. The global `fetch` fakes only the download clients and other services. `restart()` simulates a new process on the same data paths, and `fresh()` one on empty data paths. A test that reading search records must not copy them counts the copies with `countRecordCopies` from `tests/support/record-copies.ts`, which counts the records cloned with `structuredClone` until the test ends; status, availability and send reads should make none.

The runtime's schedulers run unpaced in tests. A test of request pacing passes the shipped pacing (`HASH_LOOKUP_PACING` from `server/usenet.ts`, `SEARCH_PACING` from `server/usenet-search.ts`) as the runtime's `pacing`, mocks `Date` and `setTimeout` with `t.mock.timers`, and waits for its lookups with `settleOnFakeClock` from `tests/support/fake-clock.ts`, which moves the fake clock a step per turn of the event loop until they settle; request start times then read in fake milliseconds. When the work also does real I/O that spans many turns, such as an NZB gzipped and stored by the search store, pass `busy`, a function that says such work is in flight: the clock then waits for it instead of moving on, so paced requests are not pushed apart by turns spent waiting for the disk.

Tests that send real requests to the composed server start the built `dist/server/index.js` with `startServer` from `tests/support/server-process.ts`, giving it its own `DATA_DIR` (and `STATIC_DIR` when they serve files); it resolves with the server's `baseUrl` once it listens, and `stop()` ends it. To read a response as it arrives on the wire, still compressed, use `rawGet` from `tests/support/http-client.ts`. To read the event stream, `openEventStream` from `tests/support/event-stream.ts` opens it and parses its events as they arrive: `next()` waits for the next one other than a heartbeat, with its `id` when it has one (and rejects after a timeout), `heartbeats()` lists the data of the `heartbeat` events received so far, `received()` gives every byte so far, `ended` resolves once the server ends it, and `close()` drops it. `tests/event-stream.test.ts` runs the composed server in its own process (`makeServer`), so a test can drive the scan coordinator (`createScanCoordinator`), change the results or the download jobs (`downloadJobs`) directly, or write log lines with `log`, and watch the events that follow.

Tests of the live event stream make an event hub with `createEventHub` (`server/event-stream.ts`), serve it over HTTP in the test and read it with `openEventStream` from `tests/support/event-stream.ts`. A test closes each hub it makes (`hub.close()`), so the hub stops hearing the owners' signals once the test ends. A client that drops its stream sees it end at once, but the hub learns of it only when the server sees the connection close, which can be a turn of the event loop later: before asserting what the hub does with no stream open, wait for the server-side response to close, as `closedOnServer()` in `tests/event-stream-downloads.test.ts` does.

Tests of the browser's live-update code (the event client, `followLiveTopic`, the status, download and bulk-job stores, the free-space cache and the log poll) build it without React or a browser, from the stand-ins in `tests/support/live-stream.ts`. `fakeLiveEvents()` gives a tab: its page (`fakePage`), whose timers wait until the test runs them (`run(delay)`, `runAll()`) and whose clock moves only when the test moves it (`advance(ms)`), which the test hides, shows, closes and reopens; its event client over `FakeEventSource` streams the test opens, feeds and drops (`stream()`); pass `eventSource: false` for a tab that never connects and polls. Build each store with `{ events, page: page.page, read }` (and `statuses` for the stores that take the status), with a reader the test answers; `fakeStatusFeed()` stands in for the status store where the test reports the status by hand, and `idleStatus(changes)` gives a status. Give each tab of a test a page and event client of its own. Never patch `window`, `document`, `fetch` or the global timers.

Tests that need scan results in place await `seedResults` from `tests/support/results.ts`, which commits them as a finished scan would (`commitResults`, written to the test's `DATA_DIR`), or clears them when given none. Readers then see them through `currentResults()` and `committedResults()`, with the ignore rules and unseen release changes applied; there is no other way to put results in, and a scan in a test commits its results the same way. `resetRuntimeForTests` drops a running scan's snapshot as a restart would and keeps the saved results.

Tests that need a season result build it with `seasonResult({ parts, ...seasonFields })` from the same module (defined in `tests/support/season-result.ts`, which imports types only). Each part is described as the season-parts reader (`shared/season-parts.ts`) gives it: its key (`''` for the unnamed part), outcome, link, notes, whether it is settled or ignored, its local size and the groups holding it. The builder writes the season's part records (`parts`), and when no parts are given, one for each part its releases are tagged with, or the unnamed part; use it rather than writing part records by hand. `partRecord` gives one record, for the structural seasons of the download-plan policy. Tests of browser code take a result as the browser reads it, the slim library result of `GET /api/results` (`server/results-view.ts`): `libraryItem(fields)` gives a complete scan result that way and `librarySeason({ parts, ...seasonFields })` a `seasonResult`, both projected as the server sends them. The browser smoke test, which Node runs from its TypeScript source, imports the builder from `./support/season-result.ts` with its `.ts` extension; `rewriteRelativeImportExtensions` in `tsconfig.json` turns that into `.js` when the tests are compiled.

Tests that need a SeaDex entry build it with `seadexEntry` from `tests/support/seadex-entry.ts`, which takes the entry's release list (and optionally its `url` and `notes`) and gives the entry as the catalog reading would. It is the one place in the tests that knows an entry's shape: use it rather than writing a `SeaDexEntry` literal.

Tests that assess a title import `assessTitle` from `tests/support/assessment.ts`, the scan's one call per library item, and `assessedSeason` to pick one season's result from it. It fails any season's result that breaks a listing rule from `tests/support/listing-invariants.ts`: a source file selected for two parts (explicitly or by taking the whole source), one release listed twice for the same covered episodes in a part, a release excluded for its episode order that is the target or selects files, a release whose selected files name one episode twice, or a release listed at size 0 with no files selected. How a title's seasons divide into parts is tested in `tests/season-layout.test.ts`, with season layouts built from AniList entries and Sonarr's episodes alone, without releases.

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

For an entry that TVDB splits into several Sonarr seasons (split seasons), pass `--split` with each season's episode count instead of `--episodes` and `--season`, for example `npm run replay:seadex -- --alid 269 --split 20,21,22,28,18,22,20,16,22,16,7,17,36,51,26,24` for Bleach. The split seasons are the Sonarr seasons, so it takes no `--sonarr`. It prints every split season's releases and, for each release that covers more than its season, the seasons and files of its whole release. `replaySplitCatalog` does the same from a test, as `tests/seadex-replay.test.ts` does with Bleach. Both replays finish their results as a scan adds them (`finishResults`), so they check the results as the app serves them.

Saved entries live in `tests/fixtures/seadex/`. `tests/fixtures/seadex/cases.json` says for each fixture what it holds, when it was fetched, and the cases it is replayed in: a replayed `season` with the title's Sonarr `seasons`, or a `split`, with the same options as the command line. Each Sonarr season gives its `episodes` count, optionally its `specials` (each with its `episode` number in season 0, `title` and `air_date`, and no absolute number, so none of them is a leading episode; a case that needs one names a saved list, below), and the `parts` of its SeaDex entries where it has them, as `--alid` and `--other` do. A case can name a saved Sonarr episode list under `tests/fixtures/sonarr/` as `sonarrEpisodes` in place of the counts and specials. A case that gives AniList's `chain` (each AniList season's parts, in order) and a `sonarrEpisodes` list replays the whole title as `--series` with `--tvdb` does, every season shown by its `now` day aligned by the season layout, so it guards which AniList entries each Sonarr season takes (`tests/fixtures/seadex/tokyo-revengers.json` is one). Every case states the seasons TVDB has, never AniList's, and `tests/seadex-replay-library.test.ts` fails on a case that leaves a count to AniList. `npm run replay:seadex -- --case bleach` replays every case of one fixture.

Each fixture's replayed listing is recorded beside it in `<fixture>.listing.txt`, and `npm test -- seadex-listings` fails when a replay lists anything else. After a change to the catalog, the season layout, the title assessment or the season scope that moves a listing on purpose, run `UPDATE_LISTINGS=1 npm test -- seadex-listings` and read the diff of the listing files: every line it changes is a listing the change moved.

How file names read is recorded the same way, over one real name of each way the catalog names its files: `tests/fixtures/file-names.txt` gives each name's episode as `episodeFromFilename` reads it (`S1:5`, `S1:14-15` for a file of two, `-:5?` for an unlabelled number, `∅` for none) and its series title as `episodeTitle` reads it. `npm test -- file-names` fails when a name reads otherwise; after a change to how file names are read, run `UPDATE_LISTINGS=1 npm test -- file-names` and read the diff. To add a name, append a line `?<tab><tab><name>` and rewrite the file.

To turn a case into a regression test, save its entries with `--save`, add the fixture and its cases to `cases.json`, record its listing with `UPDATE_LISTINGS=1`, and assert what the listing means with `replayCase` from `tests/support/seadex-replay.ts`, as `tests/seadex-replay.test.ts` does.

### Replaying mixed ownership

`--own` accepts a comma-separated list of release groups. A bare name holds the whole season. Append an inclusive range of Sonarr episode numbers to hold only those episodes. Repeated ranges for one group are combined. For example, these files settle Black Clover under the default preferences.

```sh
npm run replay:seadex -- --from tests/fixtures/seadex/black-clover.json --alid 97940 --episodes 170 --sonarr 170 --own "CloverKnights:1-51,iAHD:52-100,iAHD:101-170"
```

In tests, `seasonResult` accepts `uncoveredEpisodes` on a part. Use synthetic assessment tests for gaps that do not occur in the real TVDB season.

### Auditing the whole catalog

A fixture replays a few titles; a change to how file names are read, the episode map, the season layout or the season scope can move listings of titles no fixture holds. Before such a change is done, audit the whole catalog:

```sh
npm run audit:catalog
```

It replays every TVDB series that holds a SeaDex entry as a scan reads it, its real seasons from Sonarr's metadata service against AniList's chain, and prints what reads wrong: listing rules broken, releases missing episodes of their part, releases that do not fit the episode order, releases no season lists, releases taken whole although their episodes can be read, and Sonarr seasons matched to other AniList entries than [Fribb's anime-lists](https://github.com/Fribb/anime-lists) give. That list is community-kept, so a disagreement is a lead to read, not a bug. `--show <finding>` prints each finding of one kind, and `--tvdb <id,…>` audits only those series. It exits with code 1 when a listing rule is broken.

The first run downloads the SeaDex catalog, AniList's metadata for every entry and its sequels, Fribb's list and about 1,600 TVDB series into `.cache/catalog-audit/` (ignored by Git), which takes several minutes as AniList allows about 30 requests a minute; later runs reuse them and take seconds, and `--refresh` downloads them again. Each run writes every season's AniList entries and every listed release's season scope to `.cache/catalog-audit/listing.txt` and prints the lines that moved since the last run, so run it once before a change and once after: every moved line is a title the change reads differently.

See [maintainability notes](maintainability.md) for runtime ownership, persistence, and compatibility details.

## Git hooks

`npm ci` installs the [Husky](https://typicode.github.io/husky/) hooks in `.husky/`. Before each commit, the hook formats the staged files with Prettier and runs `npm run lint`. Before each push, the hook runs `npm run typecheck` and `TEST_REPORTER=dot npm test`, so commits stay quick and a push carries only checked code.

## Continuous integration

The [CI workflow](../.github/workflows/ci.yml) runs on every pull request and every push to `main`, except when only Markdown files, `docs/` or `LICENSE` change. Three jobs run side by side:

- **Format, lint, typecheck and test** runs `format:check`, `lint`, `typecheck` and `npm test`.
- **Browser smoke test** runs `npm run test:browser` in the runner's Google Chrome. It is the longest job, so it does not wait for the others.
- **Workflow security** audits the workflows and the Dependabot configuration with [zizmor](https://docs.zizmor.sh), configured in `.github/zizmor.yml`.

The [Docker image workflow](../.github/workflows/docker.yml) builds the production image for amd64 and runs `tests/docker-smoke.mjs` against it. Pull requests run it when they change the image's packaging (`Dockerfile`, `.dockerignore`, `docker-entrypoint.sh`, the package and lock files, `tsconfig.json`, `scripts/`) or any server or shared code (`server/`, `shared/`), since the container checks cover startup, shutdown and updates, which code anywhere in the server can reach. Every push to `main` runs it, which also keeps the build cache warm for releases. It is the only run of these checks for a change made on a machine without Docker.

The browser smoke test waits for app state, not for time. When a check needs the app's next status poll, it calls `pollStatusNow()`, which fires the poll the app makes when its tab becomes visible instead of waiting out the 10-second idle interval. To check what the app does in a background tab, `setPageHidden(true)` makes `document.hidden` and `visibilityState` report a hidden page and tells the app, as the browser does; `setPageHidden(false)` puts the browser's own answer back and tells the app again. To check what a page shows while a read is on its way, set the fixture's `historyHeld` to a promise: `/api/history` answers only once it resolves (set it back to `null` afterwards). The fixture serves no event stream unless `eventStreamServed` is set, so the app polls and `pollStatusNow()` works; a check of the event stream sets it, reloads, pushes the fixture's status with `sendStatusEvent()` and its bulk job (`bulkState`) with `sendDownloadJobEvent()` and its download progress with `sendDownloadsEvent()`, and drops the open streams with `endEventStreams()` (clear `eventStreamServed` first, or the browser reconnects). Like the server, the fixture opens each stream with a heartbeat, the status and the bulk job. A stream the Log page opens asks for log lines (`logEventStreams` holds those); `writeLogLine(line)` adds a line to the fixture log and sends it to them as a `log` event. To stand in for a proxy that buffers the stream, set `eventStreamBuffered` before the stream opens: the stream's headers arrive but everything it is sent is held back until `releaseBufferedEvents()` delivers it. A check that spans tabs opens another with `openTab(url)`, in a window of its own so that both tabs are shown, which answers `wait(expression)` for that tab and `close()`, which closes it as a person does.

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

Installs send the anonymous usage report (`shared/usage-report.ts`) to the usage Worker in `usage-worker/`, a Cloudflare Worker with a D1 database, which also serves the usage dashboard. The README lists what users are told a report holds; keep it in step with the report's fields.

The Worker can take reports from other apps too. Each app is an entry in `usage-worker/apps.ts`: its ID, its name, how its reports are checked (`parse`), and how the dashboard labels its fields. Its installs report to `/v1/<id>/reports`, and its rows are kept apart by the `app` column. SeaDex Companion also reports to `/v1/reports`, the address released before apps had their own. H-Tosho reports to `/v1/h-tosho/reports`; its entry restates the checks of H-Tosho's own report contract (`server/src/contracts/usageReport.ts` in that repository), so a field H-Tosho adds must be added here and deployed before an H-Tosho release sends it.

### Deploying the Worker

The Worker runs as `seadex-companion-usage` on the custom domain `usage.hiranet.de`, with the D1 database `seadex-companion-usage`. Released installs send to `USAGE_REPORT_URL` (`https://usage.hiranet.de/v1/reports`) for as long as they run, so that address must keep answering; never move the Worker to another hostname.

After changing anything in `usage-worker/`, `shared/usage-report.ts` or `shared/settings.ts`, deploy from `usage-worker/` with Wrangler 4.36 or later, signed in to the Cloudflare account that holds the data (`npx wrangler@4 login`):

```bash
npx wrangler@4 deploy
```

To set it up again from nothing, for example in another account:

1. `npx wrangler@4 d1 create seadex-companion-usage`, and put the `database_id` it prints into `wrangler.toml`.
2. `npx wrangler@4 d1 execute seadex-companion-usage --remote --file=schema.sql` creates the tables. It is safe to run again.
3. Open **Workers & Pages** in the Cloudflare dashboard once, so the account has a workers.dev subdomain; Cloudflare refuses cron triggers without one, although this Worker does not use it.
4. `npx wrangler@4 deploy`. The hostname in `routes` must be on a domain in the same account, with no DNS record of that name yet; Cloudflare creates the record and its certificate.
5. `npx wrangler@4 secret put STATS_TOKEN` with a long random value, such as the output of `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. Without it, the stats route answers 404.
6. In Cloudflare Zero Trust, put the hostname behind Access: a self-hosted application on `usage.hiranet.de` with an Allow policy for the people who may read the numbers, and public paths `/v1/reports` and `/v1/*/reports`, so installs can still send reports. Check it from outside: `POST /v1/reports` with an empty body must answer 400, and `/` and `/v1/stats` must redirect to the Access login.

`wrangler.toml` turns Workers Logs off, so request headers and addresses are not recorded, and limits each address to 10 reports a minute; the address is only counted, never stored. A daily cron trigger deletes days and installs not seen for 400 days.

`worker.ts` is the entry point and exports only the handlers: Cloudflare reads every export of that module as one, and refuses to start on any other. Everything else lives in `handler.ts`.

A server run from source (`npm run dev`, `npm start`) reports like any install once it has run for 10 minutes. Set `DO_NOT_TRACK=1` in its environment to keep development copies out of the numbers. Tests never start the reports.

### Reading the numbers

Open [usage.hiranet.de](https://usage.hiranet.de), sign in through Cloudflare Access, and enter the stats token; the page can remember it on that device. It shows the active installs, a 90-day chart, and, for installs active in the last 30 days, every field of the report, with an app switcher once there is more than one app. The page is `usage-worker/dashboard/`: plain HTML, CSS and JavaScript the Worker serves under a content security policy that allows only its own scripts, styles and data. It knows no app; everything it shows comes from the stats. When the Access sign-in has expired, the page says so and asks for a reload, which leads to the sign-in.

The same numbers come as JSON from the stats route, for the first app or the one `app` names. Access stands in front of it, so outside a signed-in browser the request also needs an Access service token (the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers) that a Service Auth policy on the application allows:

```bash
curl -H "Authorization: Bearer $STATS_TOKEN" \
  -H "CF-Access-Client-Id: $ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $ACCESS_CLIENT_SECRET" \
  "https://usage.hiranet.de/v1/stats?app=seadex-companion"
```

The answer gives installs active today and in the last 7 and 30 days (by the Worker's UTC calendar day), installs seen in the last 400 days and those new in the last 30, the installs active on each of the last 90 days, and, for installs seen in the last 30 days, how many report each value of every field, as of their latest report. For anything else, query D1 directly with `npx wrangler@4 d1 execute seadex-companion-usage --remote --command "…"`: `installs.report` is the latest report as JSON, without its install ID, and `app` says which app it belongs to.

To try a change to the Worker or the dashboard locally, run `npx wrangler@4 dev --local` in `usage-worker/` with `STATS_TOKEN=<any value>` in `usage-worker/.dev.vars`, after creating the local tables with `npx wrangler@4 d1 execute seadex-companion-usage --local --file=schema.sql`. The local database and `.dev.vars` stay out of git.

### Changing the report

The Worker refuses a report with a field it does not know or without one it expects, and installs keep sending the fields of the version they run. To add a field, make the Worker accept reports with and without it and deploy the Worker first; only then release an app that sends it. Never add a field that holds an address, a name, a key, a title or an exact count, and add each new field to the README's list. `tests/usage-report.test.ts` runs the Worker against an in-memory SQLite database with the real `schema.sql`.

## Publishing a release

The [Publish Docker image workflow](../.github/workflows/docker-release.yml) builds and pushes Linux amd64 and arm64 images when a GitHub release is published.

Configure these repository secrets under **Settings → Secrets and variables → Actions**:

- `DOCKERHUB_USERNAME`: the Docker Hub account with push access to `hiranaka/seadex-companion`.
- `DOCKERHUB_TOKEN`: a Docker Hub access token with write permission for that repository.

Before publishing:

1. Update `package.json` and `frontend/package.json`, including the root package versions in both lockfiles. The UI reads its installed version from `frontend/package.json`.
2. Write release notes in `docs/releases/v<version>.md`: fold the draft in `docs/releases/unreleased.md` into them, or rename the draft to that name when it is the whole of the notes, so no draft is left behind.
3. Run the relevant validation commands above and review the changes.
4. Commit the changes and push the commit and matching version tag, such as `v2.6.1`.
5. Publish the GitHub release using that tag and the release notes, then verify the Docker publishing workflow completes successfully.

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
