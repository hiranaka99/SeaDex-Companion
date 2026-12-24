# Assessment: preferences, target and ownership

## Release preferences and eligibility

The title assessment receives the release preferences and the file-check switch. Preferences choose the target (the part pick, below) and decide which owned releases settle a part; they never remove a release from the result. Each listed release keeps SeaDex's own `kind` and may carry `target`, `excluded_by`, and its `ownership` (omitted for `none`); each of the season's part records says whether the part is `settled`. `shared/download-plan.ts` remains the single eligibility policy: `releaseOffered` and `wantedParts`, read with `releaseOwned` (`shared/release-ownership.ts`) and the season-parts reader's settled parts, are used by the scan, preflight, bulk review, tags, and the interface alike.

`shared/download-plan.ts` answers two questions, and no caller combines the status with `excluded` or a part's `ignored` itself. `upgradeAvailable` (in the season-status module: SeaDex lists a better release than the library holds, whatever the user ignored) is asked by the card, the library's **Upgrade** filter and its count, history and regressions. `wantedParts` (the parts **Upgrade plan** offers: an upgrade is available, the season and part are not ignored, the library does not settle the part, and a release is offered; which options it keeps is ADR 0002's) is asked by the library summary line (`upgradeSummary`), bulk review, Discord notifications and the upgrade tag.

Bulk review uses `unwantedReason` to validate each option. Single review allows ignored seasons and parts. The shared predicate `releaseForbidden` blocks incompatible episode numbering on every route, and `requiresWholeRelease` blocks any attempt to send an inseparable selection without an explicit whole-release request.

A notification is sent for a season with wanted parts, or for a regression that leaves nothing to offer (see [Regressions](scans.md#regressions)). It is forgotten only once no upgrade is available, so ignoring a part and restoring it announces nothing again. A season whose ignore a scan ended is forgotten at once, so it is announced again, with the comparison's change details, when it has wanted parts.

A part whose releases are all excluded and which the library does not already settle has the outcome `outside_preferences` (a season of such parts alone reports `uncovered`), while its releases stay listed for an explicit single download. The exception is a part where SeaDex's own pick is excluded for its episode order: that better release still exists, so the part keeps its upgrade and is simply not wanted, since nothing is offered.

## The part pick

The part pick (`pickPart`, `server/part-pick.ts`) gives one value for each part of a season's layout. A part SeaDex offers nothing to pick from carries only its outcome (`not_listed`, `no_releases`, `private_only` or `none_in_scope`) and its SeaDex page. Each release keeps its season scope (`ScopedCandidate`) throughout the pick.

A part with releases to judge carries its leading **target** (see `GLOSSARY.md`), or SeaDex's own pick when every release is excluded (`blocked`); its alternatives, their exclusions marked; whether it is settled and the groups the library holds it by, from what the library holds of it (`seasonHoldings`) through `partOwnership` (`server/part-ownership.ts`), which in public-tracker mode leaves out the private releases the library does not hold (`listedInPublicMode`) before the pick, and settles the pick's `PartListing` (`settle`) afterwards; and its release rows (`rows`), given the season's shared batch when there is one.

Every rule that decides a part's target lives there: the exclusions, SeaDex's own pick when all are excluded, reachable-mode displacement, a movie's lack of a per-episode limit, and the outcome `outside_preferences` of a blocked part the library does not settle.

The title assessment (`assessSeason`) looks each part's entry up in the catalog and combines the part values into the season: its status, `best_group`, `best_size`, `upgrade_available`, notes and part records, and the batch the library holds that every part lists as best (`commonBestRelease`). Strict mode accepts that batch only when every part is settled and the batch is the target of each part that has one, compared by its torrents and not by its group's name.

A release row that takes an episode the release holds in several cuts lists them (`cuts`, from the scope's `alternate_cuts` through `server/episode-cuts.ts`), the one in `selected_files` first. `tests/part-pick.test.ts` tests the rules through `pickPart`, with releases taken whole (`pickWhole` in `tests/support/assessment.ts`); the title assessment's tests cover how parts combine.

Copies of one release on several trackers are listed once, by the part pick's release rows and, for saved results, by `normalizeResults`. `replacesCopy` (`server/part-pick.ts`) says which copy is the listing: one that fits the series' episode order before one that does not, then one with a torrent before one without. A torrent that holds more than the season can fail the episode order where a private tracker's copy of the season's own files fits, and that copy then stays the listing and the target. A part listed with a shared batch the library owns first (`commonBestRelease` in the assessment) still lists its target among its rows.

## Stretches of episodes

The part pick uses the same choice for a part and each **stretch** of consecutive episodes covered by the same releases. Public mode recognizes episodes already held from a private release alongside public options. A private best can settle those episodes while the public choice leads the remaining download. Only a public torrent can be a target in that mode.

A marked best release makes alternatives ineligible for those episodes unless alternatives are accepted, or dual audio is preferred and only an alternative has it. The target always settles its episodes once held, whatever its kind.

Among eligible releases, the dual-audio preference applies first, then completeness, best flag, public torrent and size. When the smallest release is preferred, an accepted alternative competes with the best releases on public torrent and size if it is smaller than the one that would lead and holds as many episodes.

If the part's choice is blocked but a stretch has a target, its first such target leads the part's listing. Each episode is judged separately even when every release covers the entire part. Tracker copies must cover the same regular episodes to collapse into a single listing. A longer batch can share all the shorter batch's files and still supply its own later episodes. In strict mode only the episode's target settles it. A stretch outside preferences does not block the rest. The part record's `uncovered_episodes` lists episodes no release covers, which leave the season Partially on SeaDex.

For a split choice or a partially settled part, `episode-targets.ts` groups the unsettled episodes by target and narrows each release using the placements from the season scope. The saved `episode_selection` supplies coverage, holdings, target and wanted episodes to release details. Without it, saved results keep their part-level choice until the next scan.

`wantedParts` groups interchangeable options by part and wanted episodes. Review and preflight use that same key so different targets in a part can be sent together. Partial selections require a torrent and an exact file selection. `selectedEpisodes` and `needsFileSelection` determine the scope on scan and reload.

The scan reserves each release's unsettled target episodes before assigning other best options. A release whose own stretch is settled can still compete for another target. `leadsSelection` distinguishes those options when choosing a default. A missing replacement size on any held episode leaves the size change unknown for the selection, card and library. Only a deliberate whole-release action can widen them (ADR 0003).

The assessment sends each listed release's `ownership` (omitted for `none`) and whether each part record is `settled`.

## What the library holds

`server/part-ownership.ts` is the only module that decides what the library holds of a part. `seasonHoldings` reads what the library holds of each part of a season from the season's library data and the parts' episodes in the season layout: the groups holding every one of a part's episodes (`named`) and some of them (`partial`), by the groups Sonarr names per episode when it does (`precise`, saved as `precise_part_ownership`) and otherwise the season's groups for every part; the season's files; and the part's size, the size of its episodes' files, a part of several given its share of the season's size when the library gives no size per episode, and a season's only part the season's size.

`partOwnership` takes those holdings and the file-check switch once and answers in two steps over releases carrying their season scope (`HeldCandidate`): first which releases stay listed in public-tracker mode (`listedInPublicMode`), along with each candidate's **covered episodes** (`covered`) and listing identity (`sameListing`), and then why the library holds each listed release and whether the part is a **settled part** (`settle`, see `GLOSSARY.md`) under the release preferences' settlement rule.

With Sonarr groups per episode, it checks each release on its covered episodes, the part's episode numbers less the release's `missing_episodes`. The scan compares each local file with the sizes mapped to that same Sonarr episode in `episode_files` and `alternate_cuts`, so holding an episode's **alternate cut** (see `GLOSSARY.md`) is holding the release. Only a release with no file placements uses the release-wide size check. A missing size leaves that episode to the group name. A sibling release can explain a different size only on an episode it verifies. A partial hold contributes its matching episodes.

Without per-episode groups, it keeps the whole-part name and size checks; for a Radarr movie it compares the library's file with the movie's own file of the release (`movie_file` in the season scope), so holding another movie of the same torrent is not holding this one.

In public-tracker mode both checks keep a private release listed when the library holds it: its files' sizes match, or its group's name does and no size contradicts it. Only the per-episode check also keeps one held for some of its episodes, and only beside a public release; the whole-part check judges the part as one, so an incomplete part is held by name or not at all.

`releaseOwnership` (`shared/release-ownership.ts`) reads the **ownership** of a listed release (see `GLOSSARY.md`), one reason, first that holds: `verified`, `sibling` (the group's other release of the same part matches), `mismatched`, `named`, `partial` (the library holds some of the release's covered episodes, known only with `precise_part_ownership`) or `none`. `releaseOwned` is `verified` or `named`. The season-parts reader ([season-readers.md](season-readers.md)) says whether a part is settled, and whether the library holds a group's release of a part that no listed release shows (`holds`), from the part record's `holders` (or `have` without `precise_part_ownership`). Release details shows a note for each reason, and import follow-through judges a mismatch by it. `mismatchedGroups` lists the groups whose files of any part differ, for the season details, scan comparison and notifications.

Results saved before a release carried its `ownership` hold `files_match`, `satisfies`, `verified_by_part` and `mismatched_by_part` instead; `normalizeResults` (`server/result-model.ts`) derives `ownership` and the settled parts from them as it loads them, so they read the same without a rescan.

Lint (`eslint/no-restricted-properties` in `oxlint.config.ts`) keeps a release's `ownership` out of every other module: the part pick writes it, the results reader loads saved ones, and everything else asks these predicates. The download units are exempt, since their own `ownership` means something else.

## Private trackers Prowlarr can reach

The tracker mode `reachable` (**Include private trackers Prowlarr can reach**) lists every release, as `private` does. `AssessmentSettings.coveredTrackers` names the private trackers Prowlarr has an enabled private torrent indexer for (`trackerIndexers`), matched to a release's tracker by the send-routes module's `trackerCoverage`, the rule that decides whether its torrent can be sent, and read once at the start of a scan (a scan of single titles accepts the cached indexer list); the assessment asks nobody.

When a part's chosen target is a private-tracker release on a tracker not covered, the target becomes `pickBest` over every eligible candidate that can be fetched, public ones and those on a covered tracker alike, compared as the part's first pick compares them: a best-flagged one, or an alternative when none is flagged, alternatives are accepted, no flagged one that can be fetched is eligible (the preferences or the episode order exclude them), or dual audio is preferred and only an alternative has it. The part is judged against that target, which settles the part when owned even if it is only an alternative. The choice is made for each stretch. Every other allowed best release out of reach is displaced with the target, as the upgrade plan would offer it otherwise. A displaced release that leads another stretch still serves that stretch.

A release displaced everywhere keeps its own `kind` and carries `excluded_by` "On <tracker>, which Prowlarr cannot reach", which keeps it out of the upgrade plan like a preference exclusion; an explicit download from release details still works where it can be fetched. When the replacement is the same release on a covered tracker, the two are one listing and no note is added. When nothing else can be fetched, the target stays. Without Prowlarr enabled, no tracker counts as covered. `privateSearchSettings` treats `reachable` as `private`.

## Settings signatures

Saved results record the signatures of the settings they were computed under. A full scan stores new signatures; a scan of single titles keeps the saved ones, because the other results were not re-judged. Where there were no results before it, it stores the new assessment signature, and the new library signature unless a full scan that found nothing had saved one, as only a full scan applies the library scope.

The results a full scan keeps of an instance it could not reach were not re-judged either, so the signatures they were judged under are saved beside the new ones, by instance ID (`kept` in `ResultSettings`). They are saved only while they differ from the new ones in the assessment or in that instance's own part of the library signature, and go once a full scan reaches the instance or the settings are put back. `judgedUnder` in `server/scan.ts` answers which signatures an instance's results have.

When the assessment signature differs from the one a season's instance was judged under, the scan is a baseline for that season: it records no unseen release changes and reports no regressions for it. So an instance that stays down does not make every scan a baseline for the others. `/api/status` exposes `settings_changed` from these signatures, the kept ones included, cached per version of the results file and configuration generation: ignore rules and reviewed release changes move neither, so they do not ask for it again.

The `private` signature is the preferences and file-check switch, and `public` appends `'public'`. `reachable` appends `'reachable'` and the sorted, lower-cased covered trackers, so a change of coverage makes the next full scan a baseline. Every signature ends with the season scope's version, `{"season_scope":13}` (`SEASON_SCOPE_VERSION` in `server/season-scope.ts`, which the tests read too), after the settings, so `signatureCoverage` still reads the mode and coverage by position.

Results signed without it, and results saved without a signature, were judged by the season scope that counted episodes, so the first scan after the episode map decided the season scope is a baseline: its corrected selections are neither release changes nor regressions. A change to which AniList entry a title is matched to, which releases a season lists, which files it takes or accepts as held, or which of them is its target bumps the version.

When Prowlarr's indexer list cannot be read, the scan logs a warning and reuses the covered trackers of the saved signature (none when the saved signature is not a reachable one). `resultSettingsChanged` cannot read Prowlarr, so it compares against the saved signature's own coverage, and a coverage change alone never shows the settings-changed notice. The note travels in `excluded_by`, with `excluded_kind: 'unreachable_tracker'`.
