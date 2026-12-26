# Repository guidance

## README audience

- Keep `README.md` focused on people installing, configuring, using, updating, and backing up SeaDex Companion.
- Never add developer-only or maintainer-only information to the README. This includes CI or GitHub Actions setup, repository secrets, registry publishing credentials, release publishing procedures, development servers, source-build or test commands, and internal implementation details.
- Put development and release instructions in `docs/development.md`, and other technical details in an appropriate document under `docs/`.
- Keep installation commands, service connection guidance, persistent-volume instructions, and operational security advice in the README when users need them to run the application.
- When documenting a feature or release in the README, explain user-visible behavior and required user actions. Keep implementation notes, test results, and release engineering elsewhere.

## Writing code

Before writing or reviewing code, read `CODING_STANDARDS.md`. Code carries no comment by default: write one only for something a reader would get wrong without it, in one or two sentences (see "Comments are rare" there).

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues for `hiranaka99/SeaDex-Companion` (via `gh`). See `docs/agents/issue-tracker.md`. A bug confirmed while doing other work becomes a `needs-triage` issue before the session ends.

### Triage labels

Uses the five default triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. Read the ADRs of the area you change, use the glossary's terms, and say so when a proposal contradicts an ADR.

### How the code is put together

`docs/maintainability/` records how each subsystem is built and why. Before changing one, read its file:

- **Server routes, JSON responses, `ETag` caching, static files, the server log, shutdown**: `server-and-responses.md`
- **qBittorrent, SABnzbd or a new download client; pause, resume, remove**: `download-clients.md`
- **What may be sent and to which client; reviews, tracked downloads, whole releases, download jobs, the ledger**: `downloads.md`
- **AnimeTosho, AmeNZB, lookup pacing, NZB reading, the Usenet cache**: `usenet-lookups.md`
- **Prowlarr, private-tracker releases, NZB proof levels, stored searches and NZBs**: `usenet-finder.md`
- **Starting, queueing or scheduling a scan; what a scan reports as changed**: `scans.md`
- **More than one Sonarr or Radarr, library scope, reading episodes from Sonarr**: `library-instances.md`
- **Release preferences, the target, ownership, reachable trackers, settings signatures**: `assessment.md`
- **Season parts, season and title statuses, ignore rules**: `season-readers.md`
- **Which files a season takes**: `season-layout.md` (AniList entries and parts), then `season-scope.md` (files, specials, movies), then `episode-map.md` (episode numbering, reading file names)
- **AniList requests, matching, quota**: `anilist.md`
- **Following a download into the library; any write to Sonarr or Radarr**: `imports-and-arr-writes.md`
- **A file under `DATA_DIR`, settings, credentials, sign-in**: `saved-data.md`
- **Live updates**: `event-stream.md` (server), `browser-polling.md` (browser stores and polling)
- **Browser pages, loading, edits to results**: `library-page.md`
- **Release details, Upgrade plan, batches of downloads**: `release-details.md`
- **In-app updates; the usage report**: `in-app-updates.md`; `usage-reports.md`

### Replaying SeaDex entries

When a title's releases, scoping, targets or season match look wrong, replay real SeaDex entries with `npm run replay:seadex` and read its listing. When a change touches how file names are read, the episode map, the season layout, season assessment, which file a movie takes or target picking, run `npm run audit:catalog` before and after it. See `docs/development.md`.

### Running tests

Run test files by name with `npm test -- <name>`: it builds first and gives the tests a temporary `DATA_DIR`, away from live data. Run `npm test` and `npm run test:browser` one after the other; a second run in the same checkout refuses to start. Repeat a new timing-sensitive test with `TEST_REPEAT=200 npm test -- <name>`. See `docs/development.md`.
