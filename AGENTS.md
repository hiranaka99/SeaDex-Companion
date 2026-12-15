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

Issues are tracked in GitHub Issues for `hiranaka99/SeaDex-Companion` (via `gh`). See `docs/agents/issue-tracker.md`.

### Triage labels

Uses the five default triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### How the code is put together

Before changing how a subsystem works (who owns a piece of state, responses and polling, the event stream, persistence, updates), read its section of `docs/maintainability.md`, which records how it is built and why.

### Replaying SeaDex entries

When a title's releases, scoping, targets or season match look wrong, replay real SeaDex entries with `npm run replay:seadex` and read its listing. When a change touches how file names are read, the episode map, the season layout, season assessment or target picking, run `npm run audit:catalog` before and after it. See `docs/development.md`.

### Running tests

Run test files by name with `npm test -- <name>`: it builds first and gives the tests a temporary `DATA_DIR`, away from live data. Run `npm test` and `npm run test:browser` one after the other; a second run in the same checkout refuses to start. Repeat a new timing-sensitive test with `TEST_REPEAT=200 npm test -- <name>`. See `docs/development.md`.
