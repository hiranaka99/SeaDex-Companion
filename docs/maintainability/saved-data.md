# Saved data: results, file writes, settings and accounts

Data saved by 3.5.1 or later is read as it is. Older data is not converted: an older install is updated to 3.7.0 first, which converts it. A reader kept for an older format says which version last wrote it, so it can go once that version is no longer supported.

## The scan results

`server/current-results.ts` owns the scan results every reader sees, in memory and in `last_results.json`; nothing else reads or writes that file, and the scan state holds only progress. A running scan starts its results with `beginScanResults`, which keeps the committed results the scan does not assess again as they are, since they are normalized already. It adds each title's results (`add`), normalized once as they are added, and commits them when it finishes (`commit`: written as they are, without normalizing them again, then shown: the file is written off the event loop, readers keep seeing the scan's results and the earlier commit until it is on disk, and a failed write rejects, fails the scan and changes nothing); `discardScanResults` drops them when the scan fails or is cancelled. `clearResults` empties both. Readers take one of two reads:

- `currentResults()` is what the library shows: the running scan's snapshot, otherwise the committed results. `/api/results`, download review and acceptance, the cancel list and the routes that check a title exists read it, so they agree, and the library shows the saved results until a scan publishes its first title.
- `committedResults()` is the last finished scan. The scan reads its previous results there and hands the committed results to the sweep, import follow-through, the Sonarr and Radarr writes and notifications; startup and saved settings sweep them too, and the Usenet cache keeps what they reference. A sweep or the cache's retention never runs over a scan's partial snapshot.

Both reads apply the user's ignore rules (`excluded` on a season, `ignored` on every part record a rule covers, each with the rule's `ignore_kind`) and the unseen release changes (`unseen_changes`) as they stand now. Only what readers receive says what is ignored, never what is published or committed (everything committed was given by a scan's assessment or decoded by `normalizeResults`, neither of which keeps an ignore flag or an unseen change), so restoring an ignored season or part takes effect for every reader at once.

`loadUserRules` and `loadReleaseChanges` keep each file parsed until its version (identity, modification and change times and size, `fileVersion` in `server/file-version.ts`) changes, and a write by the app keeps what it wrote, so neither file is parsed on every read and a file changed outside the app is read again on the next read; what they return is shared and never modified.

A result keeps its read object while what the rules and release changes say of it stays as it was: its ignore flags (`ignoredFlags`) and its list of unseen changes, which a review or undo leaves in place for every season it does not touch. So a read during a scan copies no earlier title, and a rule or review reads only the seasons it touches again while every other title keeps the object readers already hold. The returned arrays are shared, so readers must not modify them.

`resultsRevision()` moves with every publish, commit, discard and clear, and with the results, user-rules and release-changes files; `/api/status` reports it so the browser reloads the results only when they changed.

`committedLastRun()` and `loadResultSettings()` read the last run and the settings signatures ([assessment.md](assessment.md#settings-signatures)) from the same loaded file, so a status poll neither parses the results nor applies the rules to them. `fileVersion` stats with `throwIfNoEntry: false`, so an absent rules, release-changes or secrets file costs no exception on every poll. Tests seed results by committing them as a scan does, through `seedResults` (`tests/support/results.ts`, awaited), in their temporary `DATA_DIR`.

## The results file

The current results keep the parsed and decoded results file until its inode, modification time, or size changes; a commit and clearing keep what they wrote instead of reading it back. A scan never decodes its results: the assessment gives every field in the shape the results file saves, so each title's split seasons are only linked (`linkSplitSeasons`) as they are added, and neither the results the scan keeps from the committed ones nor its commit are linked again. Decoding (`normalizeResults`) is for what the results file holds: older shapes, a release listed once per tracker and torrents outside a release's season scope are read there, while a scan's part pick lists each copy once and scopes its torrents itself. `tests/results-round-trip.test.ts` adds scanned titles, commits them and reads the file back, and checks that every title reads back as it was scanned, with every optional field of `ResultItem`, `Release` and `PartRecord` given by some title; a field added to one of them fails to compile there until it is listed, and must then be decoded too.

Readers see every title added so far, but the growing results are copied only when someone reads them after a title was added, never once per title, and a copy a reader holds never changes; the commit writes that same copy, so the reads that follow keep their cached views. The browser reloads that snapshot at most every 10 seconds while a scan runs, and once more when it ends.

## Writing large files

Large files written in the background or after an action go through `writeJsonAtomicAsync` in `server/persistence.ts`, which writes, chmods and renames them without blocking the event loop on the disk: the saved results, the AniList cache's debounced and scan-end saves, the scan history, the user rules and the unseen release changes. Writes to one file are serialized, each starting once the one asked for before it settled, so the last one asked for is what the file holds; each goes to a temporary file with a unique name beside the file and is renamed over it, so a reader or a crash sees the previous file or the new one.

A write may pass a function instead of a value, called when its turn comes: the rules, release-changes and history writers read the file there (the rules and release changes through `changeStampedFile`, which keeps what it wrote as the next read), so changes made at once each build on the one before and none is lost, and `/api/exclusions` and the release-change review routes also run one at a time, so the results revisions they answer with frame their change alone.

The final rename is synchronous and is skipped when a `writeJsonAtomic` of the same file came after the write was asked for, so a shutdown flush is never overwritten by an older background write. A failed write rejects, leaves the previous file and no temporary file, and its caller reports the failure (the route answers an error, the scan fails). The list of anime IDs (`anime_ids.json`, [anilist.md](anilist.md#matching-a-series-by-its-tvdb-id)) goes through it too. Writes that must be on disk before the call returns keep the synchronous `writeJsonAtomic`: the shutdown flushes, configuration, authentication, the download ledger and download jobs, the schedule state, and clearing scanned data.

The account file at setup and the credential encryption key are created by `createFileOnce`, which never touches a file that is already there, so two setups cannot both win and an existing key is never replaced. Their presence alone says that an account or key exists, so a failed write removes the file it created.

Graceful shutdown (`shutDown` in `server/shutdown.ts`) waits for the background writes asked for before it (`settleJsonWrites`, which does not wait for writes asked for afterwards, so a scan or AniList saves that keep writing cannot hold it up) before its synchronous flushes, so a restart reads them. The flushes always run: when closing the server or the writes outlast the 10-second deadline, they run then, overtaking any background write still pending, and the process exits as failed.
## Settings and credentials

Configuration settings and their AES-GCM encrypted credentials share one atomic `config.json` commit. Ordinary reads do not write. The parsed and decrypted configuration is kept until `config.json` or the key file changes (inode, modification and change time, size; a missing file is stat-ed without an exception), and `saveConfig` replaces it with what it wrote, so the next read neither reads nor decrypts the file. The key is kept by the key file's version too.

Server readers that do not modify the configuration read the shared snapshot from `readOnlyConfig()`, which is never copied and is frozen, so a reader that modifies it fails. Callers that modify the configuration, such as saving settings or building a draft to test an integration, receive their own copy from `loadConfig()`.

Saved credentials cannot be read when their key file is missing, holds another key or no key, or when they are damaged. The app then starts and runs without them (they read as empty) instead of stopping, because a stopped container explains nothing in the browser. `credentialsProblem()` gives the reason or null, `/api/config` passes it on as `credentials_problem` for the notice on the Configuration page, and the log names it once. Putting the right key back restores every credential, without a restart.

The encrypted credentials stay as they are until the person enters a new one. While they cannot be read, `saveConfig` carries the encrypted payload over unchanged, and a credential written into `config.json` by hand is used and stays there. A save that brings a credential the configuration did not have replaces them all, with a new key if the key file is missing. An existing key file is never replaced, so one that holds no key refuses that save until it is moved away.

That save ends the problem, but the credentials it did not bring are still lost. `lost_credentials` in the configuration names them, and `missingCredentials` (`shared/lost-credentials.ts`) gives those whose service is in use, which the notice on the Configuration page lists. No secret is stored for this: the encrypted payload carries two lists of names beside its ciphertext, `holds` (what is encrypted in it, so a lost key does not hide which credentials went with it) and `lost` (what an earlier lost key took along). A payload without `holds`, saved by 3.6.3 or earlier, may hold the credential of every service set up, so all of those without a value count as lost, the Discord webhook included. 3.6.3 ignores both lists, and its next save drops them.

A mark goes once the credential is entered, or once `clear_secrets` names it, which is what **Not needed** in the notice sends. An empty field alone clears nothing, because the page always sends every field. A qBittorrent address without a username uses no password, so it never counts as missing. While the problem lasts, clearing is not kept: the credentials may still come back with their key.

A `config.json` that is there but cannot be read, or is not valid JSON, is a credentials problem too (`settingsUnread`), so every wait below applies; only a missing one is a new install. `readOnlyConfig()` then gives the defaults, while `loadConfig()` and `saveConfig` throw the reason: no save replaces the file, and `GET /api/config` answers an error, so the browser shows the reason with a Retry instead of a form of defaults or the guided setup. A webhook to an additional instance, which only the settings name, is answered with the reason too, not as unknown. The reason never quotes a damaged file, which may hold a credential written by hand. A damaged file is read again once it changes.

The schedule state is restored without the settings at such a start and once more with them on the first tick that can read them ([scans.md](scans.md)).

A `config.json`, key file or former secrets file that is there but fails to be read (`CredentialFileReadError`, such as an I/O error of a network share) may be fine, so a save that brings a new credential is refused, and the scheduler's tick has it read again (`retryFailedCredentialsRead`). Nothing else retries it: a caller that has read its configuration and then asks `credentialsProblem()` would otherwise take the missing credentials for removed ones. The problem is part of `configRevision()`, since the files' versions stay the same when the read succeeds.

Readers that would take the empty credentials for a changed or disconnected service wait both while the credentials cannot be read and while one they need is lost:

- Scans, queued imports and import follow-through wait, removing status tags is refused and the results are not called outdated until every Sonarr and Radarr key is there (`libraryCredentialsProblem()`), since a scan without a library would drop its titles. Another lost credential does not hold them back.
- qBittorrent is not asked to sign in without its password, which would get the app's address banned. The other services are never asked without their key.
- The Usenet stores drop nothing for a changed connection while the AmeNZB or Prowlarr key is lost, and a scan that allows only trackers Prowlarr reaches keeps the coverage of the last scan.
- No usage report is sent while any credential in use is missing.

`tests/unreadable-credentials.test.ts` covers each.

A `config.json` written by hand, without encrypted credentials, is encrypted at startup (`migrateConfig`).

## Accounts and sessions

`server/auth.ts` owns `auth.json` and `auth_sessions.json`. It keeps the auth file's version and, once read, its record in memory. Every check of a session or credentials first looks at the file with one stat that does not throw and reads the record again only when its version changed, so an auth file removed by hand (account recovery) ends sessions from the next request. The app's own writes record what they wrote. An expired session is ended even when the session file cannot be written then: the failure is logged, and the next start drops expired sessions as it reads the file. Setup attempts are not limited: there is no secret to guess, and the first valid one closes setup.

Setup, account changes, sign-ins and webhook Basic authentication run one at a time under one account lock. A burst of wrong passwords therefore stops at the per-address limit of failed attempts, which is checked before the password is hashed, and a password change always ends the sessions made with the old one.

Radarr and Sonarr 4 send Basic credentials as ISO-8859-1, later Sonarr versions as UTF-8, so `authenticateBasic` reads bytes that are not valid UTF-8 as ISO-8859-1. The header puts a colon between username and password, and a username may hold one itself, so the credentials are split after the account's username where they start with it, otherwise at the first colon.

Webhook Basic credentials, once verified, are accepted for five minutes without verifying them again (`verifyBasicCredentials`), so a burst of imports runs Argon2id once and leaves the per-address limit free for sign-ins.

The app keeps only an HMAC-SHA256 of the username, password and stored password hash, keyed by a secret each process makes at startup, so no password is held in memory and a restart trusts nothing. Any change of the auth file the app makes or notices drops every trusted entry. Refused credentials are never remembered: each is verified again and counts against the limit, and an address over the limit is refused even with trusted credentials.
