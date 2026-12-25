# SeaDex Companion

SeaDex Companion compares a Sonarr or Radarr anime library with the releases SeaDex recommends, and acquires the better ones through a torrent or a Usenet client.

## Library

**Library instance**:
One Sonarr or Radarr connection whose titles are scanned. Every result belongs to exactly one, and a download is filed under that instance's category so the same instance imports it.
_Avoid_: arr, source (a source is what a release is acquired by)

**Primary instance**:
The first Sonarr or the first Radarr, set up under its own settings. Results and rules saved before additional instances existed belong to it.
_Avoid_: main instance, default instance

**Additional instance**:
Any library instance after the primary instance of its kind, with its own name, categories and scope.
_Avoid_: extra instance, secondary instance

**Episode order**:
The TVDB numbering a Sonarr series follows: aired order by default, or another order such as DVD order, chosen when the series is added. Orders can differ in episode count as well as sequence, as when aired order counts each segment as an episode and DVD order combines them.
_Avoid_: air date order, season type

A library is **connected** when at least one library instance, primary or additional, has both an address and an API key.

## Upgrades

**Part**:
One piece of a season that SeaDex lists releases for separately, labelled as SeaDex labels it ("Cour 2", "Part 1"); a season SeaDex does not split has a single unnamed part.
_Avoid_: cour (except as a part's label)

**Part outcome**:
Whether SeaDex offers a part anything: listed (it has releases to judge), not listed (SeaDex has no entry for it), no releases (its entry lists none), none for this part (its entry lists releases, but none holds this part's episodes), private only (public-tracker mode leaves out every release it lists), or outside preferences (the release preferences rule out every release it lists, and the library does not already settle it; a part whose SeaDex pick is ruled out for its episode numbering stays listed, as the better release still exists).
_Avoid_: unavailable reason, part status

**SeaDex listing**:
What SeaDex lists for a season: its parts and their notes, and the releases of each with their best marks, sizes and torrents. It reads the same whatever episodes, specials or files the library has and whichever release the preferences pick, so only an edit on SeaDex changes it, and only such a change is described as a new or changed best release. One group's copies of a release on several trackers count once when they hold the same episodes, even if one adds an extra such as a creditless opening; copies whose episodes differ count apart (aro's Shigofumi has episodes 1–13 on Nyaa and 1–12 on AB).
_Avoid_: catalog, listing (alone), recommendation (the app's own choice is the target)

**Season layout**:
How one Sonarr season divides into parts: each part's SeaDex entry and the Sonarr episodes it holds, whether the season is a split season and which seasons it is split with, and the leading episodes of its first part. Every season of a title is laid out together, as one AniList entry can span several seasons and several entries can share one (Mushoku Tensei Season 2: two parts, the first holding Sonarr's episodes 1–12 and a leading episode, the second 13–24).
_Avoid_: season mapping (the user's manual match of a season), part boundaries (only one aspect of it)

**Leading episode**:
An episode AniList counts at the start of a season that Sonarr files as a special instead of numbering it in the season, usually an episode 0 (Mushoku Tensei Season 2's "Guardian Fitz"). Recognised from AniList and Sonarr alone: the Sonarr season is shorter than AniList's count, and Sonarr's absolute numbering puts as many specials directly before the season's first episode (Guardian Fitz is absolute 25, between Season 1's last episode at 24 and Season 2's first at 26). Most specials there are OVAs or movies AniList does not count, which the count tells apart. Where the absolute numbers show none, exactly as many specials without one that aired in as many weeks before the season are its leading episodes, once the season's own episodes show that it is short at its start and not still airing: by the break between its parts, or by its finale (Fate/stay night: Unlimited Blade Works' prologue). It belongs to the first part, whose Sonarr episodes are that many fewer than AniList counts, and the first part takes a release's file for it; a download narrowed to some episodes takes it only with the season's first one.
_Avoid_: episode 0 (a release may file it as a special instead), special (it is one only in Sonarr), prologue

**Split season**:
One of several Sonarr seasons that hold a single AniList entry between them, because TVDB cuts one continuous series into seasons where AniList does not (Bleach: one entry of 366 episodes in 16 Sonarr seasons). Recognised when those seasons' episodes add up exactly to the entry's episode count, unless the first nearly fills the entry alone and AniList has another entry for the next. Each split season lists the entry's releases that cover at least one of its episodes, each with its own season scope.
_Avoid_: mismatched season (a mismatch is a release whose files differ from the library's), part or cour (the opposite case: one Sonarr season holding several AniList entries), sub-season

**Whole release**:
Every file of a release, including files outside the selected episodes or split season. The user can choose this explicitly in release details.
_Avoid_: full release, complete series, batch

**Multi-series release**:
A release whose files hold several series of one franchise, each numbered from 1, so one episode number names a file of each (Holomux's To LOVE-Ru release holds To LOVE-Ru, Motto To LOVE-Ru, To LOVE-Ru Darkness and Darkness 2nd). A season takes the files of the series named like its own, and leaves those of a series named as another season that lists the release to that season, unless their labels or numbers show that the one name covers this season too.
_Avoid_: batch, franchise batch

**Multi-season batch**:
A release that numbers several seasons of a title in one run, without telling them apart (FFF's Valvrave the Liberator numbers two Sonarr seasons of 12 as 01–24). Recognised when the SeaDex entries of those seasons list the same torrent. Each season takes its own stretch of it, after the episodes of the earlier seasons.
_Avoid_: whole release (a split season's), multi-series release (each series is numbered from 1), season batch (one season's episodes)

**Season scope**:
The files of a listed release that one season, part or split season takes: its own episodes, found by looking each file up in Sonarr's episodes of the series, and its bundled specials, read the same way wherever they are counted, sized or downloaded. Sonarr's season of specials has no regular episodes to look its files up in and takes as many as it has of the first episodes the release numbers. A movie takes its own file of a release that holds several videos: the one named most like the movie, by all its titles where one file fits them all, else the one with the movie's number ("3", "Part 2", "II" in its AniList titles), else, for a movie whose titles give it no number, the only one the release does not number beside its series' episodes. A movie whose file cannot be told apart takes the release whole (Pop in Q, whose release names nineteen videos after it). An episode takes one file, the latest version of it and its plain cut before a variant, except that a split episode takes each of its files; a file of two episodes fills both, though one that joins two of the release's numbers (aro's Wandering Son "10+11") is the one episode Sonarr has for it where the files then add up to the season. Files in extras folders, creditless openings, endings and cuts, bonus material numbered like episodes (a menu, a preview, the fourth ending), the other series of a multi-series release and the other seasons of a multi-season batch are never in it; a release whose episode numbering does not fit the series' episode order takes none.
_Avoid_: selected files, scoping (for the concept), narrowing

**Split episode**:
An episode a release holds in several files, each a piece of it: named "Part 1" and "Part 2" directly after the episode number (WSE's Kare Kano "15 Part 1" and "15 Part 2"), or lettered "09a" and "09b", or numbered on like episodes where Sonarr's titles count the parts (Monogatari's Season 4 opens with "Ougi Formula - Parts 1 & 2", which MTBB files as 01 and 02). The season scope takes every piece and counts them as one episode of their combined size. Sonarr keeps one file per episode, the largest, so a library holding that piece holds the episode. Two lettered files that are each a whole episode are cuts of it instead (see **alternate cut**).
_Avoid_: split season (several seasons of one entry), part (alone, since it is a piece of a season)

**Alternate cut**:
Another edit of an episode that a release holds beside the file the season scope takes for it, named as one: extended, director's cut, uncut, an edition, a TV or BD version (sam's Violet Evergarden release holds episode 13 and "13 (Extended)"), or told by a letter where each file is a whole episode (MD's Arpeggio of Blue Steel "09a" and "09b"). Holding its latest version counts as holding the release's file of that episode, and it is never among the season scope's files; the user can have a torrent download fetch it in place of that file (the **chosen cut**). An earlier version of the same cut is superseded, not an alternate cut. Known for Sonarr's regular seasons only.
_Avoid_: variant, edition, version (a v2 replaces the v1 of one cut)

**File summary**:
The whole byte total and file count of one torrent or private source a release lists, worked out from its complete file list as the library results are projected for the browser, which carry it in place of that list, and never saved. The total is unknown when a file has no valid size; a file without a name leaves the total known but the torrent unestimated, as a download estimate sizes a torrent's files by name. Every download estimate, the whole release's size and a send's file count read these, and file names and sizes only for the season scope's files, so the browser needs no other file of the release.
_Avoid_: manifest (the complete file lists), torrent size (SeaDex's release size)

**Title file manifest**:
Every season of one library title with the complete file lists of its listed releases (torrents, private sources and selected files), read from the results of one results revision, each release named by its identity. Release details read what they inspect from it (the file list, per-file sizes, episode ranges, bundled specials and transfer names), as the library results carry only file summaries and season scopes. A result saved before results named their library title has none; the library results name every file of its releases instead.
_Avoid_: file listing (a replay listing is something else), file summary (one list's total and count)

**Bundled special**:
A special that a listed release labels as one of Sonarr's (`S00E01`), taken along with the season's or part's own episodes. Of the seasons and parts that list the release, the one whose stretch of Sonarr's absolute numbering holds the special takes it (Eris the Goblin Slayer, absolute 17, goes with Mushoku Tensei Season 1's second part); a special without an absolute number, or one no stretch of theirs holds, goes with the last of them. It shows in the size of what is downloaded, but nothing is judged by it: not the download target, ownership, missing episodes, the per-episode size limit or whether an upgrade is available.
_Avoid_: extra (that is a file in an extras folder), leading episode (one AniList counts), bonus episode

**Target**:
The release chosen by the release preferences, tracker mode and episode order. Each stretch has its own target. Under default preferences, only marked best releases compete where one covers the episode. Where none does, the highest-ranked eligible release stands in. When dual audio is preferred and no best release has it, a dual-audio alternative is the target. Black Clover's targets are CloverKnights for 1–51 and iAHD for 52–170. When alternatives are accepted, a complete alternative can lead a partial best release and iAHD leads for all 170; when the smallest release is also preferred, a smaller alternative holding as many episodes leads the best release. A stretch with every release excluded has no target. Bulk review shows one row per wanted target (see ADRs 0002 and 0003).
_Avoid_: best release (SeaDex's mark, which the target need not carry), pick (alone)

**Excluded release**:
A listed release that the release preferences, a private tracker Prowlarr cannot reach, or episode numbering that does not fit the series' episode order rule out as a download target. It stays listed and can still be downloaded on its own, unless it was excluded for its episode numbering: Sonarr would import those files onto the wrong episodes.
_Avoid_: ignored release

**Ignored**:
A season or part the user has set aside: the upgrade plan leaves it out, no notification or upgrade tag is made for it, an Ignored movie or season, or a season with any Ignored part, is never unmonitored in Sonarr or Radarr (see ADR 0004), and it no longer puts its title among the upgrades, although release details still show that a better release exists, and a single review can still send one of its releases. It is ignored either until the user restores it, or until its targets change: a scan that finds a different target for it than when it was ignored (a new best release, a replaced torrent, release preferences that now pick another release, or an episode Sonarr added that only another release has) ends the ignore, and the season or part comes back as an upgrade and is announced again.
_Avoid_: excluded (that is a release ruled out as a download target), hidden (a removed feature), dismissed, snoozed

**Covered episodes**:
The episodes of a part that a listed release has: those its season scope holds. A release of a long series often covers only a stretch of the part (Black Clover's CloverKnights release covers episodes 1–51 of 170), and its covered episodes grow when a newer release replaces it on SeaDex.
_Avoid_: coverage (alone), release range, episode range (a release detail's reading of file names)

**Stretch**:
Consecutive episodes of a part covered by the same set of listed releases. The app can rank those releases once for the stretch while checking the library's files for each episode separately.

**Ownership**:
Whether the library holds a listed release, and why, judged on the release's covered episodes, not every episode of the part. Its files of those episodes match the release byte for byte, in the cut it takes or an alternate cut; they match the group's other release listed for the part instead; the group's files of them differ in size from it; the group holds every covered episode by name, which counts as holding it when no sizes say otherwise; the group holds only some of the covered episodes; or the group holds none of them. Only a byte-for-byte match or a hold by name counts towards settling a part. Where Sonarr does not name a release group per episode, ownership is judged on the whole part, as each group then holds the season as a whole.
_Avoid_: owned (alone, when the reason matters), verified (for the whole concept)

**Settled part**:
A part whose every episode the library holds from a release that settles it, by bytes or by name (see **Ownership**); episodes no listed release covers are not judged. An episode is settled by a release that covers it and that the release preferences accept: SeaDex's best release among those covering it (or, when none of those is marked best, the one the preferences rank first), any listed release when alternatives are accepted, the episode's target even when it is an alternative, or in strict mode only that target. Episodes whose covering releases the preferences all rule out are not held against the part, unless they are all the covered episodes: the part is then settled only when the library holds every one of them from SeaDex's best release (or any listed release when alternatives are accepted). Several releases can settle one part between them (CloverKnights for Black Clover's episodes 1–51, iAHD, the only release past them, for 52–170). Settling is judged per release, never per group: holding a group's other release does not settle the episodes its target is wanted for. A settled part is never a wanted part.
_Avoid_: owned part, satisfied part

**Upgrade available**:
SeaDex lists a better release for some episode of a season than the library holds it from. It is a fact about the catalog and the library, whatever the user has ignored.
_Avoid_: upgradable (when wanted parts are meant)

**Episode selection**:
The episodes a release covers, the ones held in the library, the ones it leads and the ones a download would fetch. A release that already settles its own stretch may still be a choice for other wanted episodes. A selection is inseparable when its files cannot be isolated without including other episodes.

**Wanted part**:
A part of a season with an upgrade available where neither the season nor the part is ignored, the part is unsettled and at least one offered release is still unowned. The upgrade plan, notifications and upgrade tags use wanted parts; a notification also reports a season that lost its best release where none is offered in its place. Each target contributes only its unsettled episodes. A partial selection requires a torrent with files that can be selected separately.
_Avoid_: upgrade part, upgradable part

**Season status**:
How the library describes one season: Best owned, Upgrade available, Partially on SeaDex (SeaDex lists releases for only some of its parts, or its releases cover only some of a part's episodes), Not on SeaDex (none of its parts is listed; told apart as Outside your preferences or No public release where SeaDex does list releases the settings rule out), Match needs review (its AniList match is not confirmed, so nothing else is said of it), or Ignored (it would read Upgrade available, but the user ignored it; an ignored season without an upgrade reads as it otherwise would; a season whose only upgrades are in ignored parts reads as its other parts do, and Ignored when it has no other parts). Whether an upgrade is available is told beside it, as a season Partially on SeaDex can have one; scan history counts such a season as Upgrade available. A part has a status of its own in the same words, and can also read Alternative owned: the library holds one of its alternatives, which does not settle it. Release details read each one more precisely, as Ownership unconfirmed or Episodes missing where the short reading says less.
_Avoid_: verdict, quality, standing, status (alone, when the scan's stored value is meant)

**Title status**:
How the library describes a title, from the statuses of its seasons: Match needs review when any season's match is unconfirmed, Partially on SeaDex when any season is, or when some seasons are on SeaDex and others are not, otherwise the status its seasons share, with Upgrade available when any of them has one. Ignored seasons do not count: a title reads as its other seasons do, and Ignored when every season is.
_Avoid_: card status, title state

**Baseline scan**:
A scan whose results are not compared with the previous ones for changes: the first scan, a scan after the results were cleared, or a scan whose assessment settings differ from those the previous results were judged under, the version of the season scope among them. Where an earlier scan could not reach an instance, that instance's results may have been judged under older settings than the others, and a scan can be a baseline for them alone. It records no release changes or regressions; scan history still shows how statuses moved.
_Avoid_: reset scan, fresh scan

## Downloads

**Send route**:
Which download client can take a send of a release, and by which protocol, or why neither can. It follows from the download mode, the clients and indexers set up, the release, and the season it is sent for; a Usenet route also needs a Usenet copy.
_Avoid_: route (alone, since it also names a server address), download path

**Review**:
The server's check of releases chosen for download before they are sent, which the user then confirms. It is one of two kinds, named by whoever asks for it and kept until the confirmation:
- **Single review**: one release chosen in its release details. An explicit choice: an excluded release, one the library already holds, or one of an ignored season or part can still be sent, and its Usenet copy may be searched for and checked.
- **Bulk review**: the wanted options the upgrade plan offers, one release per target, however many rows are checked. A release that is no longer a wanted option when it is checked or confirmed is blocked, and Usenet copies are only read as stored.

_Avoid_: preflight (for the concept), batch

**Tracked download**:
A download the app asked a client for and still follows, whether or not the client confirmed it. It **covers** a new send when it fetches every file that send asks for, the library instance that asks imports it, and it did not fail in its client.
_Avoid_: owned download (ownership is what the library holds), acquisition

**Untracked torrent**:
A torrent present in qBittorrent that is not a **tracked download**. The app never changes or starts it, and it **covers** a new send only when every file that send asks for is switched on in qBittorrent and the torrent has not failed there.
_Avoid_: external torrent, unowned torrent

## Usenet acquisition

**Source**:
What a release is acquired by: a BitTorrent v1 info hash, or, for a private-tracker release without a public hash, its file-list identity `files:<sha1>`.
_Avoid_: torrent (for a file-list source), hash (for a file-list source)

**Hash indexer**:
A Usenet indexer that is asked for an NZB by info hash (AnimeTosho, AmeNZB).
_Avoid_: provider (when Prowlarr's indexers are meant too)

**Usenet copy**:
An NZB that carries the files of a source, from a hash indexer or found through Prowlarr.
_Avoid_: Usenet release, NZB match

**Prowlarr fallback**:
Searching Prowlarr by file list for a public source that every enabled hash indexer answered "no NZB" for. With no hash indexer enabled there is no fallback: a public source then has no Usenet copy to find.
_Avoid_: private search (for a public source)

**Grab**:
One NZB fetched through Prowlarr; the indexer counts it against its download limit.
_Avoid_: download (for the NZB fetch itself)

**Intent**:
Why a Usenet copy is being looked for (looking, searching, checking, reviewing, accepting, sweeping), which decides what may be waited for and spent.
_Avoid_: mode, resolve option
