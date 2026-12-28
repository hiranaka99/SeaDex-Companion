# Saved data: results, file writes, settings and accounts

Data saved by 3.5.1 or later is read as it is. Older data is not converted: an older install is updated to 3.7.0 first, which converts it. A reader kept for an older format says which version last wrote it, so it can go once that version is no longer supported.

## The scan results

`server/current-results.ts` alone reads and writes `last_results.json`, and gives every reader the results through one of two reads:

- `currentResults()` is what the library shows: the running scan's results so far, otherwise the committed ones. `/api/results`, download review and acceptance, the cancel list and the routes that check a title exists read it, so they agree. The library shows the saved results until a scan publishes its first title.
- `committedResults()` is the last finished scan. The scan compares with it, and the sweep, import follow-through, the Sonarr and Radarr writes and notifications act on it. A sweep or the pruning of the Usenet stores never runs over a scan's partial results.

A scan starts with the committed results it does not assess again (`beginScanResults`), adds each title as it is done and commits at the end. The commit writes the file off the event loop. Readers keep the earlier state until it is on disk, and a failed write fails the scan and changes nothing. `discardScanResults` drops the results of a scan that fails or is cancelled.

Decoding (`normalizeResults`) is only for the saved file, which may hold older shapes. A scan's results already have the shape the file saves, so they are linked (`linkSplitSeasons`) as they are added and never decoded. A new field of `ResultItem`, `Release` or `PartRecord` must also be decoded, and `tests/results-round-trip.test.ts` fails to compile until it is listed there.

Both reads apply the user's ignore rules and the unseen release changes as they stand now. The file never holds them, so restoring an ignored season or part takes effect for every reader at once.

The results file, the rules and the release changes are each kept parsed until the file's version changes (`fileVersion`: inode, modification and change times, size). A status poll therefore parses nothing, and a file changed outside the app is read again.

What the reads return is shared, so readers must not modify it. A result keeps its object while the rules and release changes say the same of it, so what is cached per result, such as the slim view for the browser, survives a change to another season.

`resultsRevision()` moves with every publish, commit, discard and clear, and with the results, rules and release-changes files. `/api/status` reports it, so the browser reads the results only when they changed.

## Writing large files

Large files written in the background or after an action go through `writeJsonAtomicAsync` (`server/persistence.ts`), which does not block the event loop on the disk: the saved results, the AniList cache, the list of anime IDs ([anilist.md](anilist.md#matching-a-series-by-its-tvdb-id)), the Usenet stores, the scan history, the user rules and the release changes. A reader or a crash sees the previous file or the new one, and a failed write rejects and leaves the previous file.

A write may pass a function instead of a value, called when its turn comes. The rules, release-changes and history writers read the file there, so changes made at once each build on the one before and none is lost. `/api/exclusions` and the release-change review routes also run one at a time, so the results revisions they answer with frame their change alone.

Writes that must be on disk before the call returns use the synchronous `writeJsonAtomic`: the shutdown flushes, configuration, authentication, the download ledger and download jobs, the schedule state, and clearing scanned data. It overtakes every background write of the same file asked for before it, so an older one never lands over it.

The account file at setup and the credential encryption key are created by `createFileOnce`, which never touches a file that is already there, so two setups cannot both win and an existing key is never replaced. Their presence alone says that an account or key exists, so a failed write removes the file it created.

Graceful shutdown (`shutDown` in `server/shutdown.ts`) first waits for the background writes asked for before it (`settleJsonWrites`), so a restart reads them. It does not wait for later ones, so a scan that keeps saving cannot hold it up. The synchronous flushes then always run: when closing the server or the writes outlast the 10-second deadline, they overtake what is still pending and the process exits as failed.

## Settings and credentials

Configuration settings and their AES-GCM encrypted credentials share one atomic `config.json` commit. The parsed and decrypted configuration is kept until `config.json` or the key file changes, so ordinary reads neither parse nor decrypt it.

Server readers that do not modify the configuration read the shared snapshot from `readOnlyConfig()`, which is never copied and is frozen, so a reader that modifies it fails. Callers that modify the configuration, such as saving settings or building a draft to test an integration, receive their own copy from `loadConfig()`.

The Configuration page sends only the settings changed on it (`changedSettings`), and the server keeps the rest. A page left open on another device would otherwise put back every address it was opened with and remove an instance added since, with its key. The list of additional instances is one setting: when two devices change that list, the last save wins.

Saved credentials cannot be read when their key file is missing, holds another key or no key, or when they are damaged. The app then starts and runs without them (they read as empty) instead of stopping, because a stopped container explains nothing in the browser. `credentialsProblem()` gives the reason or null, `/api/config` passes it on as `credentials_problem` for the notice on the Configuration page, and the log names it once. Putting the right key back restores every credential, without a restart.

The encrypted credentials stay as they are until the person enters a new one. While they cannot be read, `saveConfig` carries the encrypted payload over unchanged, and a credential written into `config.json` by hand is used and stays there. A save that brings a credential the configuration did not have replaces them all, with a new key if the key file is missing. An existing key file is never replaced, so one that holds no key refuses that save until it is moved away.

That save ends the problem, but the credentials it did not bring are still lost. `lost_credentials` in the configuration names them, and `missingCredentials` (`shared/lost-credentials.ts`) gives those whose service is in use, which the notice on the Configuration page lists. No secret is stored for this: the encrypted payload carries two lists of names beside its ciphertext, `holds` (what is encrypted in it, so a lost key does not hide which credentials went with it) and `lost` (what an earlier lost key took along). A payload without `holds`, saved by 3.6.3 or earlier, may hold the credential of every service set up, so all of those without a value count as lost, the Discord webhook included. 3.6.3 ignores both lists, and its next save drops them.

A mark goes once the credential is entered, or once `clear_secrets` names it, which is what **Not needed** in the notice sends. An empty credential alone clears nothing, because that is also how a stored one is shown. A qBittorrent address without a username uses no password, so it never counts as missing. While the problem lasts, clearing is not kept: the credentials may still come back with their key.

A `config.json` that is there but cannot be read, is not valid JSON or holds a value the settings do not allow (an edit by hand, or a downgrade) is a credentials problem too (`settingsUnread`), so every wait below applies; only a missing one is a new install. `readOnlyConfig()` then gives the defaults, while `loadConfig()` and `saveConfig` throw the reason: no save replaces the file, and `GET /api/config` answers an error, so the browser shows the reason with a Retry instead of a form of defaults or the guided setup. A webhook to an additional instance, which only the settings name, is answered with the reason too, not as unknown. The reason never quotes a damaged file, which may hold a credential written by hand. A damaged file is read again once it changes.

The schedule state is restored without the settings at such a start and once more with them on the first tick that can read them ([scans.md](scans.md)).

A `config.json` or key file that is there but fails to be read (`CredentialFileReadError`, such as an I/O error of a network share) may be fine, so a save that brings a new credential is refused, and the scheduler's tick has it read again (`retryFailedCredentialsRead`). Nothing else retries it: a caller that has read its configuration and then asks `credentialsProblem()` would otherwise take the missing credentials for removed ones. The problem is part of `configRevision()`, since the files' versions stay the same when the read succeeds.

Readers that would take the empty credentials for a changed or disconnected service wait both while the credentials cannot be read and while one they need is lost:

- Scans, queued imports and import follow-through wait, removing status tags is refused and the results are not called outdated until every Sonarr and Radarr key is there (`libraryCredentialsProblem()`), since a scan without a library would drop its titles. Another lost credential does not hold them back.
- qBittorrent is not asked to sign in without its password, which would get the app's address banned. The other services are never asked without their key.
- The Usenet stores drop nothing for a changed connection while the AmeNZB or Prowlarr key is lost, and a scan that allows only trackers Prowlarr reaches keeps the coverage of the last scan.
- No usage report is sent while any credential in use is missing.

A `config.json` written by hand, without encrypted credentials, is encrypted at startup (`migrateConfig`).

## Accounts and sessions

`server/auth.ts` owns `auth.json` and `auth_sessions.json`. Every check of a session or credentials first compares the auth file's version, so an auth file removed by hand (account recovery) ends sessions from the next request. An expired session is ended even when the session file cannot be written then: the failure is logged, and the next start drops expired sessions as it reads the file. Setup attempts are not limited: there is no secret to guess, and the first valid one closes setup.

Setup, account changes, sign-ins and webhook Basic authentication run one at a time under one account lock. A burst of wrong passwords therefore stops at the per-address limit of failed attempts, which is checked before the password is hashed, and a password change always ends the sessions made with the old one. It writes the emptied session file before the new password, so a failed write never leaves old sessions to return at the next start.

Failed sign-ins and failed webhooks are counted apart, each up to the same limit. Behind a reverse proxy Sonarr and the person share one address, so a webhook that still sends the old password after a change would otherwise keep the person from signing in.

The session cookie has one name over HTTPS and another over HTTP. Browsers ignore ports in cookies and refuse to let a plain HTTP answer replace a `Secure` cookie, so with one name, signing in at `http://nas:8080` after `https://nas` fails without a message. A request may therefore carry two tokens: the one that is still a session counts, and signing out ends both.

Radarr and Sonarr 4 send Basic credentials as ISO-8859-1, later Sonarr versions as UTF-8, so `authenticateBasic` reads bytes that are not valid UTF-8 as ISO-8859-1. The header puts a colon between username and password, and a username may hold one itself, so the credentials are split after the account's username where they start with it, otherwise at the first colon.

Webhook Basic credentials, once verified, are accepted for five minutes without verifying them again (`verifyBasicCredentials`), so a burst of imports runs Argon2id once and does not hold up sign-ins behind it.

The app keeps only an HMAC-SHA256 of the username, password and stored password hash, keyed by a secret each process makes at startup, so no password is held in memory and a restart trusts nothing. Any change of the auth file the app makes or notices drops every trusted entry. Refused credentials are never remembered: each is verified again and counts against the limit, and an address over the limit is refused even with trusted credentials.
