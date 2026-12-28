# Coding standards

Rules a reviewer applies to a diff. Formatting, lint and types are enforced by `npm run format:check`, `npm run lint` and `npm run typecheck`; these are the judgement calls no check can make. Apply every rule to every hunk.

## Documentation stays true

`docs/maintainability/` holds what a reader cannot learn from the code, one file per subject: the reason for a choice, how an outside system behaves, the real release that forced a rule, and a constraint that spans files. Conditions, orders, thresholds, field lists, callers and walks through functions stay in the code. A new file there also gets its line in `AGENTS.md`. A paragraph covers one point, and a plan that has been built is deleted once the rules that outlive it are in these files.

A change that makes a statement false corrects it in the same change, there and in comments, in `docs/development.md` for commands and rules, and in `docs/user-guide.md` and `README.md` for what users see (within the audience rules in `AGENTS.md`). It also removes what the code now says by itself. After removing or renaming something, search the whole repository for its old name, test messages and `tests/browser-smoke.ts` included. New code needs new text only for a reason, hazard or outside behaviour of the kinds above.

## Comments are rare

Code carries no comment by default; names, types and tests say what it does. A comment is written only for something a reader would get wrong without it and cannot learn from the code:

- a security rule, such as where a key may be sent or what is never logged;
- an order that a crash or a race depends on;
- a quirk of an outside system (Sonarr, Radarr, Prowlarr, SABnzbd, qBittorrent, AniList, SeaDex, a browser, Node);
- a constraint the code cannot show, such as a shared value no caller may modify, or a choice that looks like a mistake and is not.

It gives the reason in one or two sentences. Remove any that restates a name, type or the next line, describes a field, introduces a file or section, or tells what the code used to do. Why a mechanism works as it does, where a sentence or two cannot say it, goes in `docs/maintainability/`, and what a term means in `GLOSSARY.md`. Lint suppressions and the reason inside an empty `catch` stay.

`server/launcher.ts`, `Dockerfile` and `docker-entrypoint.sh` are hashed as text into the runtime identity, so editing even a comment there makes a release that needs a new Docker image. Leave their comments alone unless the file changes anyway.

## Each rule is tested once

One test layer owns a rule and checks its cases; a layer above it gets one test that it is wired in. A bug fix adds a case to the owner's test, and a new test that covers an older one replaces it. A recorded SeaDex title is added only when it fails for a reason no other one shows.

## Machinery states its reason

A cache, lock, journal or retry is added for a measured cost or a failure that was seen, and the commit message gives the number or the case. A reader for an older file format names the oldest version that writes it, so it can go when support for that version ends.

## Listing changes are meant

A change to a `tests/fixtures/seadex/*.listing.txt` file records that a replayed release listing moved, and a change to `tests/fixtures/file-names.txt` that a file name reads differently. Every changed line follows from what the change sets out to do, as its description or commit message states; a moved target, size, file count or exclusion the change does not account for is a regression.

## One eligibility policy

Whether a release is owned, settles its part, is offered, is wanted, or may be downloaded at all is answered by the ownership reader in `shared/release-ownership.ts` (`releaseOwnership`, `releaseOwned`, `mismatchedGroups`) and the predicates in `shared/download-plan.ts` (`releaseOffered`, `wantedParts`, `releaseForbidden`, `seasonIgnored`, `partIgnored`, `anyPartIgnored`, `releaseIgnored`, `unwantedReason`). What a season result says about one of its parts (whether it is settled or ignored and by which kind of ignore, which groups hold it, its local size, its outcome) is read by the season-parts reader in `shared/season-parts.ts` (`seasonParts`, `seasonPart`), which also owns the one comparison of release group names (`groupKey`, `sameGroup`). Server, frontend, scripts and tests call those predicates and the reader. A new answer becomes a new predicate there; a field test such as `release.excluded_kind === …` written at the call site is a second policy.

## Domain vocabulary

Names of types, functions, variables and tests, and interface copy, use the terms in `GLOSSARY.md` with their glossary meaning, and leave out its _Avoid_ terms ("cour" only as a part's label). A new domain concept gets a glossary entry in the same change.
