# What a season result says: parts, status and ignore rules

## The season-parts reader

`shared/season-parts.ts` is the **season-parts reader**, used by the server and the browser alike. `seasonParts(season)` gives the season's parts in layout order (none for a season whose match needs review, `isUnmatched`) and `seasonPart(season, key)` one of them, `''` being the unnamed part's key. The server and the browser read every per-part fact (links, notes, holders, ignored parts, local size, the **part outcome** in `GLOSSARY.md`) through these part views.

The reader reads the season's **part records** (`parts`, `PartRecord` in `shared/contracts.ts`), one per part in layout order. The assessment writes them, and the ignore rules set `ignored` as results are read. Lint (`eslint/no-restricted-properties`) keeps other modules away from them.

A new per-part fact is added to the part record, written by the assessment, validated by `savedParts` in the results loader, and given to callers by the part view. The season result carries no other per-part field.

`seasonAnilistIds(season)` gives the season's AniList entries: its parts', or on an unmatched season the entries of its manual season match (`season_mapping_ids`), which the user may still correct. The unnamed part is sized as the season; a part with no recorded size has an unknown size, which import follow-through takes as "cannot tell" rather than comparing it with the season's. The reader also works out what the parts say about the whole season: `preferencesBlockAPart` (some part is `outside_preferences`) and `privateOnly` (some part is unavailable, and every unavailable one is `private_only`).

The reader also owns the one comparison of release group names, ignoring case and surrounding space (`groupKey`, `sameGroup`).

The words for a season, a part and a title are the [season-status module's](#the-season-status-module), built on this reader. For a part SeaDex offers nothing for, the season summary (`frontend/src/season-summary.ts`) gives the release details' sentence, naming the cour, or the season where it has no cours. A split season's part with no releases for it reads as one SeaDex lists none for.

The size change of a season (`seasonGrowth` in `frontend/src/utils.ts`, shown on the card, in the title's summary and in the library's) adds up its wanted parts, each target's size less what the library holds for it, so a part that is ignored, settled or not listed counts on neither side. Only a season of one part without an episode selection takes the season's own sizes. What the library holds for a part is the sum of its episodes' files, whether or not they name a release group (`seasonHoldings` in `server/part-ownership.ts`); a file Sonarr gives no size for counts as zero there. A part whose local size is unknown shows as unknown, with no size change claimed.

A season result is never changed once made, so `seasonParts` reads a season's parts once and hands every caller the same frozen list; should one of the fields it reads from be replaced (`partsSource` lists them, and must list every field the reading uses), it reads them again. Tests build season results from parts with `seasonResult({ parts })` (`tests/support/results.ts`).

The scan comparison compares the notes of each part's saved SeaDex listing. In results without one it compares each part's `notes`, or the season's own notes when no part has any.

## Labels that change

A season's only part has no label until AniList announces another, and is "Cour 1" from then on; the label goes again when the other part does. No season has both, so whatever is saved under a label compares it with `samePart` and finds its part with `savedPart`, and never compares labels as text: the targets of an ignore, the notifications of an ended one, tracked downloads and planned releases all do. For release changes and regressions the scan comparison reads the previous season under the labels the current one has (`relabelledParts`, by the part's AniList entry), so a new label alone is no release change. An ended ignore needs the original labels to recognise a corrected match where a new entry came before the old one.

## The season-status module

`shared/season-status.ts` is the **season-status module**, used by the server and the browser alike: the one reading of how the library describes a season, a part and a title (**Season status** and **Title status** in `GLOSSARY.md`). It is the only module that reads a season result's stored `status` and `upgrade_available`, which the assessment writes. Whether an upgrade is available (`upgradeAvailable`) is a fact beside the season's kind: a season Partially on SeaDex can have one.

The kind follows the ignore rules applied to the result (`excluded` on the season, `ignored` on its part records; see [ADR 0005](../adr/0005-ignore-lapses-when-targets-change.md)), asked of `partIgnored` in `shared/download-plan.ts`, which reads an ignored season as every part of it ignored: when every part with an upgrade is ignored (a part with an upgrade is one SeaDex lists that the library does not settle), the season reads as its other parts do, combined as a title combines its seasons, and `ignored` when it has none, so an ignored season reads the same as one whose parts with an upgrade are ignored on their own. A season with an upgrade that no part shows reads `ignored` when the season is ignored.

`upgradeIgnored` says so, while `upgradeAvailable`, `precise` and `history` read as if nothing were ignored, and `upgradeWanted(status)` tells a season with an upgrade available that the user has not ignored, which the library's counts and walks of upgrades ask.

`seasonStatusWithoutIgnores` gives that reading for rules that judge the catalog and library alone or apply ignores by their own rules: regressions (`describeRegression`) and the status tags (`titleTagState`); `offeredNothing` tells a season SeaDex itself offers nothing (not listed, no releases, none in scope), which the unlisted tag counts, from one whose releases the settings leave out.

`partStatus(season, part)` gives a part's chip segment reading (Ignored for a part with an upgrade that the user ignored, on its own or with its season, Best owned for a settled part of a season of several parts, Alternative owned for a part holding an alternative that does not settle it, otherwise the season's) and its precise line in release details.

`titleStatus(seasons)` gives the card's status, read from the seasons that do not read Ignored (`ignored` when every season does), whether any season has an upgrade available that is not ignored (`upgradeAvailable`, which the library's Upgrade available filter and count read), and the title-wide "Outside your preferences" or "No public release".

`savedHistoryStatus` reads a status saved in scan history by the same rule, `uncovered` from older scans as Not on SeaDex.

A new status, a change to a status rule or to its wording goes in the module and its table test (`tests/season-status.test.ts`), not at a call site. Rules built on statuses stay with their callers, such as the tags' ignore rules (`titleTagState` in `server/arr-tags.ts`) and the season summaries' wording.

Lint keeps `status` and `upgrade_available` to the module, the assessment and the results loader. The rule matches the name alone, so a module that reads another object's `status`, such as an HTTP response's, needs an override in `oxlint.config.ts`. Name one of this module's own readings for what it is (`titleStatus`, `reading`, `kind`), and it needs none.

## Ignore rules

An ignore rule is either kind (**Ignored** in `GLOSSARY.md`, ADR 0005). `server/user-rules.ts` keeps every ignored season and part as a rule key in `exclusions`; a rule that lasts until its targets change also has the targets it was set against under the same key in `ignore_targets`, and a key without them is ignored always, as every rule saved before kinds existed is. The rule of a part also has the part's AniList entry in `ignored_entries`. A season that is one part without a label takes the rule set on its "Cour 1" while that is the same entry (`firstPartRule`), and reads as ignored whole; under another match the rule would hide episodes nobody ignored. Restoring such a season or switching the kind changes the season's own rule if it has one, and the part's rule otherwise (`setExclusion`). 3.6.3 and earlier do not know `ignored_entries` and drop it when they save, and a rule without its entry learns it from results that have the part under its label (`nameIgnoredEntries`): those before a scan, before the scan replaces them, as the label may go with it, and those of the scan at its end. `ignoreRuleOf` reads one rule as `{ kind: 'always' }` or `{ kind: 'until_targets_change', targets }`.

The targets are `IgnoredTarget`s (`shared/ignore-targets.ts`): the part, group, tracker and sorted info hashes of each release the result marks `target`, of one part or, for a rule on the whole season, of every part. For a season the hashes are those of every torrent SeaDex lists for the release (`listedHashes` in `shared/download-plan.ts`), also where only some of them hold its episodes or the files still wanted, so importing part of a target does not end its ignore. An episode Sonarr adds ends it only by bringing another target, as when only an alternative has that episode. For a movie they are those of its own file (`info_hashes`), so its ignore outlasts a change to another movie's torrent in the same release. `ignoreTargets(result, part)` reads them from a result in the shape stored, and `ignoreHolds` tells whether a stored list still matches the result's targets.

SeaDex gives no hash for a release on a private tracker, so its target has the ids of its file lists instead (`private_sources`), for a movie only those with its own file. A target saved by 3.8.0 or earlier has none of them: it holds as long as the rest agrees, and is saved again with them.

Targets saved by 3.5.3 or earlier have only the torrents that were still wanted, or for a movie those of the first movie the release numbers, and lack the `listed` mark of the others: such a target holds while every torrent it names is still among those SeaDex lists for the whole release (its `torrent_files`), and the scan that finds it so saves it again as the current one (`renewIgnores`).

`POST /api/exclusions` takes an optional `kind` (`always` by default), stores the targets from the current results when the kind is `until_targets_change`, refuses that kind where there is no target, and stores the targets afresh whenever that kind is set again, so switching kinds measures change from then.

## How a scan ends ignore rules

A scan ends these rules (`server/ended-ignores.ts`). Once the results are assessed, `targetIgnoresByTitle` groups the active rules with saved targets by library key in a single pass over their sorted keys. `reviewIgnores` visits titles in assessment order and compares each of their rules with the targets that season or part has now, including rules on seasons and parts the results no longer have. Any difference ends it, a missing target included, and a rule on a season the results no longer have ends with no target left (its title has no season to record a history line on, and nothing to announce); this holds whichever kind of scan it is, and rules of titles the scan did not assess, and rules ignored always, are never touched.

The rules are ended only once the scan's results are committed and its release changes recorded, and before anything reads the committed results with the ignore rules applied: `endIgnores` removes them in one write (`endTargetIgnores`), and `renewIgnores` saves the outdated ones again. Both keep a rule that was switched or set again since the scan read it, and each ended one is logged. So a scan that fails or is cancelled before its results are committed ends no rule, and never one without its history line and announcement: the next scan finds the same differences.

`endedReason` names a cause only where the two scans show it: the AniList match changed, or the release preferences or tracker mode did. Otherwise it says "its target changed", and what SeaDex changed shows in the release changes beside it. A change to the file check, the trackers Prowlarr can reach or the season scope's version alone is never blamed on the preferences. When the preferences did change, a change SeaDex made or a new AniList episode count in the same scan is not told apart from them.

Scan history and notifications then read the ended ones from the comparison (`withEndedIgnores`); a notification sends them as fresh upgrades and leaves the reason to scan history. A failed rules write is logged and ends none, so the next scan finds the same differences; a scan history write that fails afterwards loses the lines of the ignores it ended, as it does every other line of that scan.
