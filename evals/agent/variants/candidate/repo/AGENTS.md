# Repository guidance

## README audience

- Keep `README.md` focused on people installing, configuring, using, updating, and backing up SeaDex Companion.
- Never add developer-only or maintainer-only information to the README. This includes CI or GitHub Actions setup, repository secrets, registry publishing credentials, release publishing procedures, development servers, source-build or test commands, and internal implementation details.
- Put development and release instructions in `docs/development.md`, and other technical details in an appropriate document under `docs/`.
- Keep installation commands, service connection guidance, persistent-volume instructions, and operational security advice in the README when users need them to run the application.
- When documenting a feature or release in the README, explain user-visible behavior and required user actions. Keep implementation notes, test results, and release engineering elsewhere.

## Writing code

Before writing or reviewing code, read `CODING_STANDARDS.md`. Code carries no comment by default: write one only for something a reader would get wrong without it, in one or two sentences (see "Comments are rare" there).

## Working with the user

### Set up a new checkout first

A new worktree has no dependencies. When `node_modules` is missing, run `npm ci && npm --prefix frontend ci` before any other npm, node or npx command.

### Finish what was asked

A request for a change (a fix, a feature, a ticket, a small edit) is also the request to ship it. Once its checks pass, commit it on a branch, push, open a pull request that names its issue (`Closes #<n>`), and end with the link. That is standing permission: do not ask for it again and do not end with uncommitted work. File a bug you came across the same way, without asking.

When the user asks whether an issue is done or can be closed, and everything it asks for is there, close it in the same turn with a comment that says where it was done, and report that you did. In any other conversation about an issue, say what you found and leave its state alone.

A review of our own branch or uncommitted work ends with its findings fixed, in the same session. Report each finding with what you did about it, and leave one open only when fixing it needs a decision about what the app should do.

Ask first before merging, releasing, deleting something you did not make, or choosing between behaviours the user would notice. A question, a request for a proposal or draft, and a review of someone else's pull request change nothing: no files, no issues, no pull requests.

### Ask questions the user can answer

The user decides what the app does and does not read its code. Before asking, also in a design interview and about a refactoring, sort the open choices:

- **Yours:** how the code is built, such as which module owns what, what is split or merged, and how it is tested. The app, the library and the user's data come out the same whichever way it goes. Decide it and say what you chose in one sentence, also when the user named the modules.
- **The user's:** what the app shows or does, what happens to their library or data, and whether to do a much larger piece of work.

Every question you do ask stands on its own:

- Say in plain words what happens today and what the user would see or get under each answer.
- Give one concrete case: a title, its episode numbers or files, what the screen says.
- Leave out names of files, functions, types and fields, and labels coined while working. Explain a term the app does not show the first time it comes up.

Status reports and results follow the same rules: what changed for the user first, with an example.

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
