# Reviews, sends and tracked downloads

## Eligibility and file selection

`shared/download-plan.ts` owns upgrade eligibility, torrent hash normalization, and per-hash file selection. Review, estimation, and execution consume those rules. Whole-torrent requests override scoped requests; file scopes are united across selections. Incomplete metadata stays uncertain and never becomes permission to download unrelated files.

## Download modes

**Torrents only** and **Usenet only** are strict: the server refuses a send over the other protocol (`mode_conflict`), and nothing falls back to the other protocol without the person asking. The mode governs new sends alone. A download already sent keeps its client, its progress and its controls whatever the mode is changed to.

An update never makes an installation contact a service it did not contact before. New installations start on **Torrents only**, and AmeNZB, Prowlarr and its background search start off.

## Send routes

One module decides which download client receives a release: `shared/send-routes.ts` decides which client can take a send of it, the default protocol with torrent-only and Usenet-only applied (`modeAllowsProtocol`), which releases Usenet may be asked about (`usenetLookupBlocked` and `lookupBlocked`), that a chosen NZB goes only over Usenet (`chosenNzbBlocked`), and why neither client can, as reason codes (`SEND_ROUTE_REASONS`) with their wording (`sendRouteWording`, and `sendRouteSentence` for the server's block copy). It reads the settings in either shape, the server's configuration or the browser's with secrets reported as `*_configured`, through `sendReadiness`, and calls `releaseForbidden` and the split-season rules instead of restating them.

`sendRoutes(settings, coverage).send` gives the send route of a row's own files, so the Usenet route refuses a split season's own files (`split_season`) or a narrowed set of episodes (`episode_selection`). An unchecked split season reads `split_season` rather than `usenet_unchecked`, since no check could open it. `sendWhole` checks the whole release separately and returns null where the row offers none. A split season row has one protocol for both sends, decided by the whole release's send route.

An inseparable selection can go by neither client, for the one reason `inseparableReason` gives: `inseparable`, which points to **Download whole release**, where `wholeReleaseOf` offers one, and `inseparable_no_whole_release` where it does not. A torrent route already closed keeps its own reason. On Usenet it comes before whatever a lookup answers, since no copy could open the route, and gives way only to the download mode, a missing SABnzbd and a misfit episode order. The preflight blocks such a selection with the same reason's sentence.

The server and the browser are adapters over the module. On the server, download review (`resolveRows` in `download-preflight.ts`) takes the protocol from `protocolFor`, its Usenet blocks from `send` and the chosen-NZB block from `chosenNzbBlocked`; the hash indexers and Prowlarr read `sendReadiness`, the scan's covered-trackers signature keys trackers by `trackerKey`, and the background sweep and the Usenet copy resolver use the lookup pieces described in [Where lookups start](usenet-lookups.md#where-lookups-start). The server learns Usenet availability later, per download unit, so it passes none.

The browser's adapter, `frontend/src/send-routes.ts`, folds what the browser knows of a release's Usenet copies into the send route (`proven`, `pending`, `ruled_out` or `unchecked`) and owns the availability fingerprint that invalidates cached Usenet answers. Its torrent half is the module's own; its Usenet half says whether a proven copy can be sent now (`sendable`), apart from a pending check, and carries the reason code when it is closed and a refusal as wording. While the browser does not yet know what Prowlarr's indexers cover, a private-tracker release is not taken to lack a Usenet indexer: it is looked up, and reads as not checked yet until its availability is known. The card, release details and bulk review read `browserSendRoutes(config).release` and `whole` instead of configuration flags, so they offer exactly the sends the server accepts, and bulk review never offers Usenet for a split season's files.

A release is called private only where its torrent route is closed for its tracker (`torrentPrivate`), never because the download mode, an inseparable selection or a missing NZB rules it out.

A release whose Usenet check is still pending (a Prowlarr search or NZB check can still prove a copy) counts as a Usenet send route everywhere: it is offered for Usenet and defaults to it when no torrent works.

## Reviews and plans

A review is a single review or a bulk review (see **Review** in `GLOSSARY.md`). The browser names the kind on every `/api/download_bulk/preflight` request (`review: 'single' | 'bulk'`), and the server never infers it from the number of rows: a request without it is refused with a reload message, and a single review must name exactly one release. `planDownloads` takes the kind and the stage (`review` or `acceptance`); the kind decides the rules `resolveRows` applies, and with the stage it decides the intent. The stored plan keeps its kind, so its acceptance applies the same rules however many of its rows remain, and `/api/download` confirms only single plans while `/api/download-jobs` confirms only bulk ones. A plan sent to the other route is refused before it is consumed, so it can still be confirmed at its own.

`planDownloads` is pure planning; `buildDownloadPlan` additionally stores the expiring plan a review is confirmed with, so accepting a plan re-plans without storing another one.

Both send routes call `acceptReview` in `server/download-routes.ts`. It checks for a busy operation before reading the request body and claims the operation slot afterwards, before consuming the plan. A send that loses the slot while its body is arriving can retry with the same plan. A rejected plan releases the slot immediately. An accepted job holds it until completion, even when the bulk route has already answered.

Bulk review retains its selected result snapshot. Acceptance checks current identities, client presence, and acknowledgements again before writing intents. Provider-backed reviews are cancellable and rely on bounded provider requests rather than a fixed aggregate frontend deadline. Expired or consumed single plans require an explicit fresh review with acknowledgements reset.

A plan is kept in memory for 15 minutes (`server/download-plans.ts`), so a restart expires it, and saving settings makes it invalid, also when the review was still being worked out at that moment: a plan carries the settings generation read before planning starts. The browser sends row and release identities and never an NZB address, a client job ID or a category: the server works those out from the results and the ledger.

The units the clients plan are merged by `unit_id` once every blocked row is known (`mergeUnits` in `download-preflight.ts`). A new NZB has one ID per source and category, so the rows sharing it are one send, and its extra files are the ones none of those rows takes. A source a download covers has one ID per covering download, so a cour one download covers never answers for another cour of the same source.

When the rows of one review ask for the same source over both protocols, neither is sent (`conflict`) until the person picks one.

## Chosen cuts

A selection may name a **chosen cut** (`cuts` in `DownloadSelection`, see `GLOSSARY.md`), for a torrent of selected files only. `withCuts` (`shared/episode-cuts.ts`) puts its file and size in place of the default ones, for the browser's estimates and the server's plan and send alike, while the release's identity stays that of the listed release. A name the release does not list refuses the plan as a changed release, and a saved pick with one is outdated, so the default is never fetched instead. `cutInScope` counts a torrent holding one cut of an episode as holding the episode: its download still belongs to the release, and a later send never adds the other cut to it.

## Tracked downloads

A listed release is identified by its result and release identity. A tracked download is identified by its record ID in the ledger and bound client endpoint, with source hashes, effective file scope, and every library/release association retained separately. Frontend projection validates the current hashes, and that the download covers the release, before attaching a record to a listed release. A changed target therefore cannot change which download a control or a cancellation acts on.

`server/tracked-downloads.ts` is the one place that decides whether a **tracked download** or an **untracked torrent** (see `GLOSSARY.md`) already answers a send. `readHeldDownloads` takes the sources each row would send, finds the ledger records of each by info hash or file-list identity (a private torrent is recorded by its hash with the file list as `source_alias`, while its NZB is recorded by the file list), and reads from each client whether they are still there. `check` then gives one of four answers for a source: `covered` by a download, `widen` one, `blocked` with the review's block code, or `none`. Review adds the blocks and hands the check to each planner, which only builds units from it.

- Whether a download covers a send is `downloadCovers` (`shared/download-coverage.ts`), which the browser also uses to attach a download to a release card. A record without a `scope` fetches everything, as every NZB does. A scoped torrent never covers a whole source whose file list is incomplete.
- A download in the other client matters only when it covers the send. A torrent holding only Cour 1 therefore leaves Cour 2 to be fetched over Usenet beside it, even while qBittorrent is unreachable or never confirmed that torrent.
- A torrent recorded at another qBittorrent address still counts as covering what it fetches, but it cannot be read or widened there. Asking it for other files is blocked as `other_address`: the ledger holds one record per torrent hash, so adding it again would replace the record of the first.
- An `existing` job entry carries the protocol of the download that covers it, not the one that was asked for, so the receipt and the bulk outcome name the client that has it.
- Confirming a send that is covered links its releases and library targets to that download (`linkCovered` in `server/download-submit.ts`), so the card of the new part shows its progress. A target the download did not have yet starts its import follow-through again, except after a `mismatch`, which is final. A season of another library instance is left out while the others are linked, because only the instance the download is filed under imports it. A download at another client address gets the releases but no new targets, because it cannot be followed there.

A send of other files from a torrent the app added widens that torrent instead of adding one. `qbEnableTorrentFiles` starts the torrent as a new one is started, because changing file priorities does not resume a torrent qBittorrent stopped after its seeding goal, and then switches the files on. That also starts one the person had paused, since a send asks for the download. When every requested file is on already, it writes nothing, which is why the start comes first: whichever of the two fails, the files are still off and a retry does both again.

A download is followed only in the library instance it is filed under, for a new send and for files added to a torrent too (`followedTargets`): one torrent has one category, that of the first selection it was sent for. The rows of another instance sent with it stay associated, so its card shows the progress, but nothing imports the files there.

## Untracked torrents

A torrent in qBittorrent without a record at its address is only read, never changed or started, and never added to the ledger. It is judged once the tracked downloads answer `none`, from the files switched on in it (`fileSelection` of the adapter), which a review and its acceptance each read again.

- When it covers the send, the check answers `covered` with a download that has no record ID, so the unit is `existing` in qBittorrent for either protocol and confirming it links nothing.
- When it does not, or its files cannot be read, a torrent send is blocked (`untracked_partial`, `untracked_unreadable`), because qBittorrent holds one torrent per hash and the app may not widen this one. The reason suggests Usenet only when the send route of the release is open for it, as far as Prowlarr's indexers are known. A Usenet send goes ahead beside it.
- A Usenet send asks qBittorrent about its info hashes only when the download mode is `choose` and a qBittorrent address is set. An unreachable qBittorrent then stops nothing, unlike one that may hold a tracked download covering the send.
- Its state, progress and category do not matter. With every file on it covers the whole source even when SeaDex's file list is incomplete. Otherwise the listed files that are on, other cuts included, are the scope given to `downloadCovers`. A torrent with none of them on never reaches `downloadCovers`, which reads an empty scope as every file.
- Listed names are matched to qBittorrent's paths exactly, then by trailing path (`sameTrailingPath`), since either side may leave out the root folder. A name that several paths could be is on only when all of them are.

## Split seasons and whole releases

`shared/split-season.ts` owns split seasons and their whole releases, for the server and the browser alike. A split season's result names its sibling seasons (`split_seasons`). `linkSplitSeasons` gives each release that more than one of a title's split seasons list, in the same library instance and by `wholeReleaseIdentity`, its whole release. That identity is made of every torrent the release lists (its `info_hashes` and the hashes of its `torrent_files`), so a release of one torrent per stretch of episodes, whose split seasons each take files of one torrent, is still one whole release of all of them. A pass gathers each library instance's seasons once (by `library_key`) and works out each release's identity once, so linking reads only a release's own title in its own instance and is linear in the results plus the split releases. The whole release names the split seasons listing it and those holding it (`whole_release`). For a partial episode selection, linking also records a safe single-season listing.

A split season must have this link to offer a whole download, because a sibling with incompatible episode numbering suppresses the link for every season. An ordinary season can offer a whole download directly from its episode selection. A release whose listing on any of them is excluded for its episode order gets none, since downloading it whole would put that season's files on the wrong episodes.

Finishing results (`finishResults` in `server/result-model.ts`) links them: `normalizeResults` links every set of results it decodes, and the current results link each title a scan adds, so a saved `whole_release` is always derived again under the current rule and the scan does not link separately.

A row offers a whole release exactly when `wholeReleaseOf` returns one, and `seasonAlone` says that a split season's own files of such a release cannot go over Usenet, since its NZB would carry every season: the send route of the season's own files refuses Usenet and the preflight blocks such a selection as `split_season`. A selection with `whole_release` on a row that offers none, as after a rescan, is answered 409 like a changed release. Otherwise it is planned from the release without its `selected_files` and with every torrent it lists (`wholeRelease`).

Once the clients planned their units, review marks each unit that still carries a whole-release selection with `whole_release` and gives it `links`: the same release on the other split seasons (`splitSiblings`, which reads the results once for every row the review resolves) that are not already its selections. A unit that also carries a season-only selection of the same torrent stays whole, as a whole source overrides narrower requests. Adapters never see either field. The record keeps the links as associations, so progress shows on each, and submission names the card after the whole release by `whole_release`.

A torrent unit whose hash is held by this endpoint under an app-owned record with a narrower file scope becomes a `widens` unit: it is sized by the files still to switch on, submitted as file priorities on the existing torrent, and grows the record's scope, associations and library targets (`widenDownloadRecord`), with import follow-through restarted. A torrent the app did not add is never widened.

## Download jobs

Download jobs capture each unit's actual selection associations before external work. `POST /api/download-jobs` returns an accepted job ID; `GET /api/download-jobs/:id` and `/latest` expose the job as the server holds it. The job store (`server/download-jobs.ts`) signals `liveChanged('download_job')` after each change to a job, and its jobs file is written when a job begins, when it finishes, and when a storage failure stops it; units that settle in between are written together at most once a second, and at shutdown. The download ledger already holds each sent unit's ownership intent and native ID, so a restart that loses those unit writes loses no ownership.

A job sends its torrent and Usenet units as two streams side by side, each holding at most its client's share of sends at once (`SUBMISSION_LIMITS` in `server/download-submit.ts`: four torrent adds with their metadata waits, two Usenet sends). Each unit's ownership intent is written to the ledger before its send and its native IDs once the client accepts it; a unit whose ownership could not be written stops the job from starting any further unit, the sends already running settle and are reported, and the units never started finish as unsettled. Units may settle in any order, and the finish lists them in the order the job began with, so outcomes, receipts and row results read as a one-at-a-time submission would.

Unfinished jobs become interrupted on restart rather than repeating side effects. Every admitted job reaches a terminal outcome when its state can be persisted, including ownership-intent failures. Single-release receipts aggregate every required source, and row outcomes stay pending until all sources settle.

A job beginning, its finish and a storage failure are written before the in-memory job changes, so a failed write leaves the job as it was. Readers receive copies, and no credentials are stored with jobs. Unknown acceptance retains duplicate protection. A fresh complete client read can establish presence or absence; malformed, failed, or endpoint-mismatched reads cannot. Removing a tracked download its client no longer holds changes only the ledger and preserves files.

## The download ledger

`owned_downloads.json` contains the versioned protocol-neutral record ledger and its release associations. Legacy ownership arrays, versioned torrent dictionaries, and separate `download_records.json` details are read together during migration. Ownership, scope, native-ID bindings, and associations are committed before publishing in-memory state. Failed writes leave the prior ledger intact.

The file is written as compact JSON. In memory, `download-store.ts` keeps the records with an index by record ID, rebuilt with every published ledger; a change copies only the records it changes and writes the whole file once. Readers (`findDownloadRecord`, `downloadRecords`, `allDownloadRecords`, `downloadRows`) get the published records and rows themselves, deeply frozen, so a reader that tries to change one gets a `TypeError` instead of changing the ledger.

A pass that changes many records stages its changes on a ledger batch (`beginLedgerBatch`: `setPhase`, `markRemoved`, `updateImport`) and commits them in one atomic write; each change is applied at commit to the record as the ledger then holds it, so a batch can stay open across client reads. A torrent sent again meanwhile has the same record ID, so a change names the record it was decided from and is dropped when the ledger's record was added at another time (`added_at`). An import change is also dropped when the import state of that record has changed since, as when a scan confirms the import meanwhile. A progress read, a bulk cancellation, import settlement and the queue pass of the import follow-up each write the ledger at most once; a cancellation whose write fails reports each of its removals as a failure, and their records stay active.

A removed record stays in the file with its `removed_at` time, out of every reader's list of downloads, and each write of the ledger drops the records removed more than 30 days before (`REMOVED_RECORD_RETENTION_MS`) with their associations, so the file does not grow with every download ever removed; reading the ledger drops nothing. Sending a torrent again replaces the record of its hash, removed or not, and dates it by the new send (`added_at`), which the 10 minutes a sent download has to appear in its client are counted from.

A record's source is a BitTorrent v1 info hash, except for a Usenet copy of a private-tracker release, which uses that release's `files:<sha1>` file-list identity. Torrent records always keep a real info hash and may carry the file-list identity as `source_alias` (see [Private-tracker releases](usenet-finder.md#private-tracker-releases)).

A record sent from an NZB found through Prowlarr carries the `proof` of that NZB, and each library target the part's library size when the download was sent (`local_size`). Both are optional: records without them load unchanged, and an unknown proof value is dropped.
