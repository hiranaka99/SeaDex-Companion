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

Source code is linted with [Oxlint](https://oxc.rs/docs/guide/usage/linter) using the repository's `oxlint.config.ts`. Run `npm run lint` to check the server, shared code, tests, scripts, and frontend, or `npm run lint:fix` to apply safe automatic fixes. Warnings and suppression comments that no longer suppress anything fail the check.

Linting runs in type-aware mode (`--type-aware`), which uses the `oxlint-tsgolint` dev dependency and the TypeScript compiler to check rules that need type information. ESLint is not used. Pass an async function to an event handler or callback that expects a void return as `() => void handler()`, so it is clear the promise is deliberately not awaited.

Restricted imports and properties name the module to ask in their lint message.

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

### Writing tests

Use the helpers in `tests/support/` instead of building your own:

| To test | Use |
| --- | --- |
| Writes of the acquisition ledger | `countLedgerWrites`, `onWritesOf` or `withFailingLedgerWrites` in `ledger.ts` |
| Hash lookups, Prowlarr searches, sweeps | `testUsenetRuntime` in `usenet-runtime.ts`, with the fake hash indexers and Prowlarr as its `fetch` |
| That reading search records copies none | `countRecordCopies` in `record-copies.ts` |
| Request pacing | `settleOnFakeClock` in `fake-clock.ts`, with the shipped pacing as the runtime's `pacing` |
| The built server over HTTP | `startServer` and `signIn` in `server-process.ts` |
| A response as it arrives, still compressed | `rawGet` in `http-client.ts` |
| The event stream | `openEventStream` in `event-stream.ts` |
| Browser stores and live updates | `fakeLiveEvents`, `fakePage` and `fakeStatusFeed` in `live-stream.ts` |
| Downloads and bulk jobs in the browser | `downloadProgress` and `downloadJob` in `download-rows.ts` |
| Scan results in place | `seedResults` in `results.ts` |
| A season result | `seasonResult` in `season-result.ts`, or `librarySeason` in `results.ts` as the browser reads it |
| A SeaDex entry | `seadexEntry` in `seadex-entry.ts` |
| How a title is assessed | `assessTitle` and `assessedSeason` in `assessment.ts` |
| What one scan changes against the one before | `scannedLibrary` in `scanned-library.ts` |
| AniList requests | `parseGraphQL` and `metadataPages` in `anilist.ts` |
| Files under `DATA_DIR` | `keepFiles` or `keepConfigFiles` in `config-files.ts` |
| A file that cannot be saved, or a full disk | `failingWrites` in `failing-writes.ts`, `onFullDisk` in `full-disk.ts` |
| A temporary folder, or waiting for a condition | `temporaryDirectory` in `temporary-directory.ts`, `until` in `until.ts` |

These rules prevent wrong or flaky tests:

- `seedResults` is the only way to put scan results in.
- Use `seasonResult` and `seadexEntry` rather than writing part records or a `SeaDexEntry` by hand.
- `assessTitle` fails when a season's result breaks a listing rule.
- Call `isolateScans` with the suite's hooks when you use `scannedLibrary`, so each test starts without results, user rules or unseen changes.
- Close every event hub a test makes (`hub.close()`). The leak guard fails the test otherwise.
- The server learns that a client dropped its stream a moment after the client does. Before asserting that no stream is open, wait for the server side to close, as `closedOnServer` in `tests/event-stream-downloads.test.ts` does.
- Pass `busy` to `settleOnFakeClock` when paced work does real I/O, so the fake clock waits for the disk.
- In tests of browser stores, give each tab its own page and event client. Never patch `window`, `document`, `fetch` or the global timers.
- `tests/frontend-live-topic.test.ts` proves once how every store follows the live stream. A store's own tests cover only what that store does with its answers.

### Replaying SeaDex entries

When a title's releases look wrong (listed twice, scoped to the wrong episodes, the wrong target), replay its real SeaDex entries before reading code. Start from the title:

```sh
npm run replay:seadex -- --series "To LOVE-Ru" --files
```

It prints each part's releases with the episodes they select. A broken listing rule makes it exit with code 1. Every option is in `--help`.

AniList does not know the title's Sonarr seasons, so without `--tvdb` the replay assumes each season has AniList's episode count, and says so. Give the series' TVDB ID to replay the title as a scan reads it. This is the replay to reach for when a season looks matched to the wrong AniList entry:

```sh
npm run replay:seadex -- --series "Tokyo Revengers" --tvdb 393478
```

TVDB can cut a title differently from AniList: it keeps Black Lagoon's two AniList seasons as one season of 24. Use `--tvdb` there, or replay the season by hand with `--alid`. By hand, give the AniList IDs (one per part, in order), their episode counts and the title's Sonarr seasons:

```sh
npm run replay:seadex -- --alid 131518,162670 --episodes 11,11 --season 3 --sonarr 24,11,22,37 --own sam
```

For a Radarr movie, start from its title:

```sh
npm run replay:seadex -- --movie "Broken Blade 3" --files
```

A movie title can match another film: "The Girl from the Other Side" finds the 2022 one. For the 2019 one, add `--alid 108354`.

Fixtures live in `tests/fixtures/seadex/`, and `cases.json` there describes each one and the cases it is replayed in. Every case states the seasons TVDB has, never AniList's. `npm run replay:seadex -- --case bleach` replays every case of one fixture. A case with AniList's `chain` and a `sonarrEpisodes` list replays the whole title as `--series` with `--tvdb` does, as of its `now` day; `tokyo-revengers` is one.

Each fixture's replayed listing is recorded beside it in `<fixture>.listing.txt`, and `npm test -- seadex-listings` fails when a replay lists anything else. After a change to the catalog, the season layout, the title assessment or the season scope that moves a listing on purpose, run `UPDATE_LISTINGS=1 npm test -- seadex-listings` and read the diff of the listing files: every line it changes is a listing the change moved.

How file names read is recorded the same way, over one real name of each way the catalog names its files: `tests/fixtures/file-names.txt` gives each name's episode as `episodeFromFilename` reads it (`S1:5`, `S1:14-15` for a file of two, `-:5?` for an unlabelled number, `-:15/1?` for "15 Part 1" and `-:9/a?` for "09a", `∅` for none) and its series title as `episodeTitle` reads it. `npm test -- file-names` fails when a name reads otherwise; after a change to how file names are read, run `UPDATE_LISTINGS=1 npm test -- file-names` and read the diff. To add a name, append a line `?<tab><tab><name>` and rewrite the file.

To turn a case into a regression test, save its entries with `--save`, add the fixture and its cases to `cases.json`, and record its listing with `UPDATE_LISTINGS=1`. Say what the listing means in the fixture's `about`. Write a test in `tests/seadex-replay.test.ts` only for what the listing does not show, such as which files stand behind a bare byte total: `replayCase` from `tests/support/seadex-replay.ts` replays the case.

### Replaying mixed ownership

`--own` takes release groups, each with an optional range of Sonarr episode numbers. For example, these files settle Black Clover under the default preferences:

```sh
npm run replay:seadex -- --from tests/fixtures/seadex/black-clover.json --alid 97940 --episodes 170 --sonarr 170 --own "CloverKnights:1-51,iAHD:52-100,iAHD:101-170"
```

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

- **Format, lint, typecheck and test** runs `zizmor` (configured in `.github/zizmor.yml`), builds and typechecks in parallel with `lint`, runs `npm test` across parallel workers, and then `format:check`, also when a test failed.
- **Browser smoke test** runs `npm run test:browser` in the runner's Google Chrome as two parallel jobs, each running two parts side by side (`BROWSER_WORKERS=2`).

A last job, **check**, passes only when all of them did. The "Require CI" ruleset requires it before a pull request merges into `main`, so renaming the job means changing the ruleset too. Repository admins can bypass the ruleset, which lets a release commit be pushed straight to `main`.

The [Docker image workflow](../.github/workflows/docker.yml) builds the production image for amd64 and runs `tests/docker-smoke.mjs` against it. Pull requests run it when they change the image's packaging (`Dockerfile`, `.dockerignore`, `docker-entrypoint.sh`, the package and lock files, `tsconfig.json`, `scripts/`) or any server or shared code (`server/`, `shared/`), since the container checks cover startup, shutdown and updates, which code anywhere in the server can reach. Pull requests read the shared build cache without uploading intermediate layers; every push to `main` refreshes the cache for releases. It is the only run of these checks for a change made on a machine without Docker.

The browser smoke test is one sequence of checks, cut into four parts of about equal length. `npm run test:browser` runs them all in one browser, `BROWSER_WORKERS=4 npm run test:browser` runs the parts in parallel browsers, and `npm run test:browser -- 2/4` runs only the second. Within a part, a check may rely on what the checks before it left behind. A part itself must pass in a browser and fixture server that have just started, so anything two parts need is declared above the first. To add a part, wrap its checks in `runsPart` and update `PARTS` in `tests/browser-smoke.ts` and `tests/run-browser-smoke.mjs`.

Rules for a check in the browser smoke test:

- Advance time with `advanceClock(ms)`, and never sleep.
- Call `pollStatusNow()` when a check needs the app's next status poll.
- Use `countReads(path)` to check that the page has dealt with an answer, or that it sent no request.
- To hold back the answer to a history read, set `historyHeld` to a promise. Set it back to `null` afterwards.
- For a check of the event stream, set `eventStreamServed` and reload; without it the app polls. Clear it before `endEventStreams()`, or the browser reconnects.
- Run a check of something that could need a secure context at both `base` and `plainHttpBase`.
- Wrap an interaction in `recordRenders` to check what re-renders.

## Dependency updates

[Dependabot](https://docs.github.com/code-security/dependabot) is configured in [`.github/dependabot.yml`](../.github/dependabot.yml). Every Monday it checks for new versions and opens pull requests, which run CI like any other pull request:

- **npm** (`/` and `/frontend`): minor and patch updates are grouped into one pull request per directory for production packages and one for development packages. Each major update gets its own pull request. Releases younger than 3 days (7 for majors) are skipped, which gives the registry time to catch broken or compromised publishes. `@types/node` majors are ignored because they follow the Node.js runtime.
- **GitHub Actions**: all action updates arrive in one pull request, with the pinned SHA and its version comment updated together. Releases younger than 3 days are skipped. Dependabot cannot tell majors apart for actions, so there is no separate major cooldown.
- **Docker**: proposes a new `node:<major>-alpine` base image once it is 7 days old, the npm cooldown for majors. Patch and minor Node.js releases already arrive on every image build. A Node.js major update also needs `node-version` in every workflow, `engines` in `package.json`, and `@types/node` changed in the same pull request.

Dependabot security updates are separate from this schedule. They open a pull request as soon as an advisory affects a locked version, with no cooldown.

A production package update in the root `package-lock.json` changes the container runtime, so the next release needs a new image instead of an in-app update (see [In-app update package](#in-app-update-package)). Batch these updates into one release where possible. Frontend packages and development packages do not affect the runtime.

To control Dependabot from a pull request, comment `@dependabot rebase`, `@dependabot recreate`, `@dependabot ignore this major version`, or `@dependabot ignore this dependency`.

## Usage statistics

Installs send the anonymous usage report (`shared/usage-report.ts`) to the usage Worker at `usage.hiranet.de`. The Worker takes the reports of SeaDex Companion and H-Tosho, keeps them in Cloudflare D1, and serves the usage dashboard. It lives in its own private repository, [hiranaka99/usage-stats](https://github.com/hiranaka99/usage-stats), whose README covers deploying it, setting it up from nothing, Cloudflare Access and reading the numbers. The README here lists what users are told a report holds; keep it in step with the report's fields.

Released installs send to `USAGE_REPORT_URL` (`https://usage.hiranet.de/v1/reports`) for as long as they run, so that address must keep answering.

The development server (`npm run dev`, `npm run dev:server`) sends no report: it reads `scripts/dev.env`, which sets `DO_NOT_TRACK=1`. To try the report from it, start it with `DO_NOT_TRACK=0`, which wins over the file. `npm start` runs the built server like any install and reports once it has run for 10 minutes; set `DO_NOT_TRACK=1` in its environment to keep it out of the numbers. Tests never send a report.

### Changing the report

The Worker's SeaDex Companion entry (`apps.ts` in usage-stats) checks every report. It refuses a report with a field it does not know or without one it expects, and installs keep sending the fields of the version they run. To add a field:

1. Change `shared/usage-report.ts` and the server here.
2. In usage-stats, make the entry accept reports with and without the field, and deploy the Worker.
3. Only then release a version that sends it.

Never add a field that holds an address, a name, a key, a title or an exact count, and add each new field to the README's list.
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

The release tag must match both package versions. A stable release such as `v2.6.1` publishes `:2.6.1`, `:2.6`, and `:latest`; prereleases publish only their full version tag. The workflow validates the package versions, runs the same checks as CI (formatting, lint, typecheck, server tests and the browser smoke test), and builds the production Dockerfile before pushing images. It installs packages without the npm cache, so nothing another workflow cached can reach the update package. The image build does reuse the shared build cache, which pushes to `main` write and pull requests cannot.

To rerun publication, use **Actions → Publish Docker image → Run workflow** with an existing release tag and the prerelease option when appropriate. Publishing an image does not update running containers. Users either install the release in-app or pull the image and recreate their containers.

### In-app update package

After the images are pushed, the workflow attaches two assets to the GitHub release with the built-in `GITHUB_TOKEN` (the job has `contents: write`; no extra secret is needed):

- `seadex-companion-app-<version>.tar.gz`: the compiled server and frontend.
- `seadex-companion-update.json`: the package's size and SHA-256, and the container runtime it needs.

Running installations read the manifest from the latest release. They offer **Install and restart** only when the runtime matches the image they run. Otherwise they warn that a new Docker image is required. The runtime covers:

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
