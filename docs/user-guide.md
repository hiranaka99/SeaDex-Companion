# SeaDex Companion user guide

This guide explains every feature of SeaDex Companion in detail. For installation, updating, and security, see the [README](../README.md).

- [Connect your library](#connect-your-library)
- [Review your library](#review-your-library)
- [Release preferences](#release-preferences)
- [Download and monitor upgrades](#download-and-monitor-upgrades)
- [Usenet downloads](#usenet-downloads)
- [Private-tracker releases through Prowlarr](#private-tracker-releases-through-prowlarr)
- [Automatic scans](#automatic-scans)
- [Notifications and status tags](#notifications-and-status-tags)
- [Reviewing release changes](#reviewing-release-changes)
- [Scan history and Server log](#scan-history-and-server-log)
- [General settings](#general-settings)
- [Updating from the app](#updating-from-the-app)
- [Your data](#your-data)

## Connect your library

All integrations are configured in the WebUI; no integration credentials need to be passed through Docker.

1. Use the connection checklist to add and test a Sonarr URL and API key or a Radarr URL and API key. Use **Show all settings** to configure both.
2. Add qBittorrent credentials to enable downloads, or SABnzbd for [Usenet downloads](#usenet-downloads).
3. Optionally add a Discord webhook for upgrade notifications.
4. Test each configured integration, save, and select **Scan library**.
5. Your library is then scanned every 24 hours. Change or turn off [automatic scans](#automatic-scans) under **Configuration → Automation**.

Use addresses reachable from the SeaDex Companion container. Inside a container, `localhost` refers to that container, so it usually cannot reach Sonarr or qBittorrent running elsewhere through `localhost`.

Sonarr v3, v4, and v5 are supported. Enter each service's base URL, including any reverse-proxy path, such as `http://sonarr:8989/sonarr`. If you leave out Sonarr's or Radarr's URL base, **Test connection** names the full address to enter; until you enter it, Sonarr can be scanned but not tagged or unmonitored. If your proxy redirects to a different address or from HTTP to HTTPS, enter the final URL directly.

### Limit what is scanned

By default every series in Sonarr and every movie in Radarr is scanned. If your library also holds other shows, open **Library scope** on the Sonarr or Radarr card under **Configuration** and limit the scan:

- **Only anime series** keeps the series whose type is set to Anime in Sonarr.
- **Only with these tags** keeps titles that carry at least one of the listed tags. **Skip these tags** leaves titles out and wins over every other rule.
- **Only in these root folders** keeps titles stored under one of the listed root folders.

Once the URL and API key are entered, the tags and root folders of that instance are offered as buttons, so you can pick them instead of typing. A title has to match every rule you set. Titles outside the scope are not scanned and disappear from the library with the next scan.

### Additional Sonarr and Radarr instances

Use **Add Sonarr instance** or **Add Radarr instance** for a second library, such as a 4K instance. Give it a name, its URL and API key, and the download-client category that instance imports from. Each instance has its own library scope and is scanned separately.

The same anime in two instances appears as two cards, and the card of an additional instance shows that instance's name. The **source** filter in the library lists your instances by name. Matching corrections and ignored seasons or cours belong to one instance and do not affect the other. Removing an instance removes its titles from the library with the next scan.

Within one instance, or between your first Sonarr and your first Radarr, titles matched to the same AniList entry share a card: for example an anime you have both as a series and as a movie. The **source** filter shows such a card under each of its sources, and its details list every title with its own match control.

qBittorrent holds a torrent once, under one category. A torrent therefore goes to the first instance you download it for, and only that instance imports it. Instances that watch the same category share the torrent, and its import is followed in each of them. Downloading it for an instance with another category is blocked, and the review says which instance has it. If you have removed that instance from the settings, remove the torrent from qBittorrent before you download it for another one; if you have also changed the qBittorrent address since, set the old one again first. Over Usenet each instance gets its own copy, together or later, and also when the other instance has the release as a torrent.

## Review your library

Use the toggle beside **Anime library** to switch views. **Browse** shows a grid of cards. **Compare** shows release groups, sizes and coverage one season at a time. Use the up and down arrow keys in the list to move between titles. On narrow screens, choose a title from the dropdown above the comparison. Choose **[Upgrade plan](#upgrade-plan)** to review several upgrades and their combined download size. The title list stays in view while you scroll through a title's releases. A download you start keeps going when you move to another season or title, and a message tells you how it ended. Switching views keeps your filters, sort order and page. When you reload, the library returns to the view you were using.

<img width="100%" alt="SeaDex Companion library showing anime upgrade status" src="screenshots/library.png" />

The library opens with a one-line summary of what you can act on: how many shown titles can be upgraded, roughly how much **Upgrade plan** would fetch for them, how much the library grows once they replace your current files, the free space your download client reports, and how many matches need review. When the estimated download is larger than the free space, the summary says so. The free space is read from qBittorrent and SABnzbd when the library opens with upgrades available.

### Statuses

In the recommended order, titles are grouped under a heading for each status, with matches that need review first. Cards that need action have an accent border; titles that are already on their best release sit flatter. Every status has its own symbol as well as a color:

| Symbol | Status | Meaning |
| --- | --- | --- |
| Magnifier | **Match needs review** | SeaDex Companion needs help identifying the correct anime or season. Until you confirm or correct the match, its season badges also read **Match needs review** instead of reporting SeaDex coverage. |
| Up arrow | **Upgrade available** | SeaDex lists a better release than the one you own for at least one season you have not ignored. |
| Warning | **Partially on SeaDex** | SeaDex lists releases for some seasons or episodes but not others, or ownership could not be confirmed. |
| Minus | **Not on SeaDex** | There is no matching SeaDex listing, or SeaDex lists the title without any release. |
| Check | **Best owned** | You own the release SeaDex recommends for every season, apart from seasons whose upgrade you ignored. |
| Crossed-out eye | **Ignored** | You [ignored](#ignore-an-upgrade) the upgrade of every season. |

In **Browse**, select a season badge to open **Details** at that season. Close the dialog to return to the grid. In **Compare**, select a season to see its releases and download controls directly on the page. On wide screens the badges expand into rows showing each season’s current group, size and status.

### Search, filters, and sort

Find titles by name, release group, source, or status. The row of status filters under the search box matches the status headings. **Episodes missing** and **Unseen changes** narrow any status further. **Source & sort** holds the source filter and the sort order; on a phone it also holds the episodes filter.

Select the info button at the end of the status row, or **What the statuses mean** on a phone, for a short explanation of every status. Your search, filters, and sort are kept in the page address, so reloading the page or opening a bookmark returns to the same view; **Clear filters** resets them.

### Details

<img width="100%" alt="Anime details showing current files and recommended SeaDex releases" src="screenshots/release-details.png" />

In **Browse**, open **Details** to see the whole title and expand a season. In **Compare**, the selected season is already open. Both views let you inspect files, compare episode coverage, correct a match, change ignore rules and download a release. For a split season, expand a cour to see the releases for that part.

When SeaDex provides **Release notes**, they appear above the releases they describe. Expand a cour to read its notes directly below the heading. Select **Release notes** to collapse or reopen them independently.

You can keep several cours open at once. Each cour groups its releases, SeaDex link and ignore control together. The heading shows an episode range when the listed releases agree on coverage.

Each release starts with the group name. The badge below it shows SeaDex’s rating: a green **SeaDex best** badge with a star, or a red **SeaDex alternative** badge, the colors SeaDex uses. When several releases are listed, **Suggested** marks the app’s pick for download. **Your target** identifies the release your preferences rank first. Check **Download size** for the transfer and **Library change** for the estimated difference in space after the upgrade. A download of selected files can be smaller than the full release.

### Exact-release check

A release group's name does not say which of the group's releases you have. An earlier batch, or the group's web release beside its Blu-ray release, carries the same name. SeaDex Companion therefore compares the sizes of your files with the files SeaDex lists for a release:

- When Sonarr episode numbers are known, each file is compared with the listed file for that episode. When every file matches, release details show **Your files match this release exactly**. This also recognizes a release whose files carry no group name.
- Some releases hold two cuts of an episode, such as a standard and an extended version. Either one counts as owned. You can [choose which one to download](#choose-between-two-cuts-of-an-episode). An older version of the same cut, which the release replaces with a v2, still shows an upgrade.
- A few releases split one episode over two files, such as WSE's Kare Kano with "15 Part 1" and "15 Part 2", or MTBB's Monogatari, whose files 01 and 02 are the double-length first episode of Season 4. The larger file counts as the episode, and the smaller one alone still shows an upgrade.
- When your files carry the right group but differ in size, the season shows **Upgrade available**, and release details say that your files differ from the listed release.
- When your files of a group hold only some of the episodes a release covers, that release says so in release details, and it does not count as owned. Your files still count for the episodes they hold.
- A release counts as owned when you hold all the episodes it covers. You can earn **Best owned** with a mix of releases. For example, you might have the best release for episodes 1–51 and the only listed release for episodes 52–170. If the best release later adds episode 52, the next scan can flag an upgrade for that episode.
- Episodes missing from every listed release leave the season **Partially on SeaDex**. Only covered episodes count toward an upgrade.
- When Sonarr gives no release groups per episode, Companion checks the whole season or part instead.
- When either side has no file sizes, the group name decides.

If your files are changed after import, for example remuxed or stripped of tracks, they can never match. Turn off **Check owned releases by file size** under **Configuration → Release preferences** to rely on group names alone. Run a new scan if older results are missing file-size information.

### Correct a season match

If Sonarr groups seasons differently from AniList, open the anime's details and use the match control beside the affected season. Select its AniList entry, then **Save and rescan**. For split cours, select each entry in episode order; use **Move up** to change their order.

Season corrections affect only that season. When a series has a single season, its card follows the correction too, with the picture and AniList link of the anime you chose; a series with several seasons stays on its card until you have corrected all of them. Choose **Use automatic match** to remove a correction. Saving a correction or restoring the automatic match rescans only that title, not your whole library, also while downloads are being sent. If a scan is already running, the new match shows after the next scan. Your matching corrections and exclusions survive clearing scanned data.

A movie in Radarr is matched to the movie on AniList, even when a series has the same title. The year and other titles Radarr has for it tell two movies of the same title apart. If AniList finds only a series, the movie is matched to that series, and you can correct it with the match control at the top of its details. When several titles share a card because they are matched to the same AniList entry, each has its own match control there, beside its name. Once a title has another match, it gets a card of its own.

### Ignore an upgrade

When SeaDex lists a better release that you don't want, for example because it is far larger or you prefer what you have, ignore it. Open **Details**, expand the season, cour or movie, and select its ignore button, such as **Ignore Season 1**, then choose how long the ignore lasts:

- **Ignore until SeaDex changes** ends on its own when a scan finds a different target for that season or cour than the one you ignored. That happens when SeaDex marks a new best release that becomes your target, when the target's torrent is replaced, for example by a v2, when SeaDex leaves no target, or when a change to your [release preferences](#release-preferences) makes another release your target. It can also happen without a change on SeaDex: when Sonarr adds an episode that only another listed release has, as that release becomes a target too, or when the [AniList match](#correct-a-season-match) changes. A new alternative that would not become your target leaves the ignore in place, and so do importing part of the target and a new episode that brings no other target. A season or cour with no target can only be ignored always.
- **Ignore always** lasts until you restore it.

The button then says which kind is set, such as **Season 1 ignored until SeaDex changes** or **Season 1 ignored**. Select it to switch to the other kind, or choose **Restore** to want the upgrade again straight away. Switching to **Ignore until SeaDex changes** waits for a change from that moment on, so a change SeaDex made earlier doesn't end it. To change the rule of a single cour, restore its season first.

Either kind of ignore:

- leaves the season or cour out of **Upgrade plan**, Discord notifications and upgrade tags in Sonarr or Radarr, and it is never unmonitored in Sonarr or Radarr. A season with an ignored cour stays monitored as a whole;
- stops the upgrade from counting as one in the library. The sidebar's upgrade count, the upgrades listed under **History** and the card's **Review upgrade** leave it out. The **Details** headline counts it apart, for example **Best releases owned for 3 seasons** with **1 ignored**, or **Upgrade ignored** when it is the only season;
- keeps showing that a better release exists. In release details the season reads **Upgrade available · ignored**, and **Download** still sends any of its releases;
- keeps recording what SeaDex changes for it under **Unseen changes**.

A season whose upgrade you ignored reads **Ignored**, and its badge on the card shows the ignored mark in place of the upgrade arrow. A season with an ignore but no upgrade, such as one you already hold the best release of, reads as it otherwise would. A season whose only upgrades are in ignored cours reads as its other cours do, and **Ignored** when it has none. A title reads as its other seasons do: with Season 1 ignored and Seasons 2–4 **Best owned**, it reads **Best owned**. A title whose every season is ignored reads **Ignored** and sits in the **Ignored** section, which has its own entry in the status filter.

When an ignore until SeaDex changes ends, the season or cour comes back as an upgrade. Discord announces it again, with what SeaDex changed if anything, even if it was announced before you ignored it, and [scan history](#scan-history) records why, for example **S01 no longer ignored: SeaDex's target changed**, **S01 no longer ignored: your preferences now pick another release** or **S01 no longer ignored: its episodes in Sonarr changed**. When the scan cannot tell the cause, the line says only that its target changed. When Sonarr or Radarr could not be reached during that scan, the next complete scan announces it, without what changed. When SeaDex leaves it with no upgrade at all, nothing is announced.

### Releases that don't fit your episode order

Sonarr numbers a series in one episode order, chosen when you add it: aired order by default, or another order such as DVD order. Orders can count episodes differently. Aired order sometimes counts each segment as an episode, while DVD order combines segments into one episode. SeaDex lists releases in either numbering and does not say which one a release uses.

When the number of episodes in a release cannot match your series, the release card says **Doesn't fit your episode order** and gives both counts. With Sonarr v5 it also names your series' episode order. Such a release stays listed but is never your target. It has no **Download** button and the upgrade plan skips it, because Sonarr would import its files onto the wrong episodes. You can still open its tracker page to get it yourself, for use outside Sonarr. Another listed release that fits can become your target instead. A season whose only better release doesn't fit still shows **Upgrade available**, but nothing is downloaded, notified, or tagged for it.

Specials, extras, and one or two extra or missing episodes don't count as a different order. Neither does a release that holds only part of a season, unless it counts specials among its episodes, so that its numbers start late and run past the end of your season. If you already hold a release that doesn't fit, its card says your files follow a different episode order than your series, so Sonarr probably has them on the wrong episodes. SeaDex Companion never changes your files. Sonarr can't change the episode order of a series that already has files, so fixing it is up to you.

### Movies in a torrent with other movies

Some torrents hold several movies, or a movie beside a series or numbered extras. SeaDex Companion then downloads only your movie's file, which it finds by the movie's AniList titles and number: for *Broken Blade 3*, the third movie of a torrent with all six. When it can't tell which file is your movie, it offers the whole torrent, so check the download size before submitting.

### Specials that come with a season

Some releases carry a special beside a season's episodes, such as Mushoku Tensei's "Eris the Goblin Slayer" in a Season 1 batch. When a file's name labels it as one of the specials Sonarr lists for the series, such as `S00E01`, it is downloaded with the season or cour that Sonarr numbers it among, and Sonarr imports it onto that special. A special Sonarr numbers between seasons, or not at all, comes with the last season or cour that lists the release. Each special is downloaded once, never with two seasons. A file named only by number, such as `17.5`, or only by title is left out, because Sonarr would not import it.

Release details name each such special, for example **Includes the special S00E01 Eris the Goblin Slayer, counted in the download size.** The release size, the download size in a review, and the free-space check include it. Nothing else is judged by it: it doesn't make a release your target, doesn't count toward the per-episode size limit, and a season you hold without the special still counts as held, so no upgrade, notification, or tag comes from a special alone.

## Release preferences

SeaDex often lists more than one best release for a season, such as a remux and a smaller encode. Under **Configuration → Release preferences** you choose which one SeaDex Companion targets:

- **Trackers**:
  - **Include private trackers** (the default) lists releases from every tracker SeaDex indexes. Releases on private trackers, such as AnimeBytes, have no public torrent, so you download them from the tracker yourself, or let SeaDex Companion find them through [Prowlarr](#private-tracker-releases-through-prowlarr).
  - **Public trackers only** targets public torrents. Episodes you already own from a private best release can count toward **Best owned**, even if you hold only some of that release. Episodes that only a private release has, and that you do not own from it, leave the season **Partially on SeaDex** instead of offering an upgrade. A season with only private releases you don't own shows **No public release**.
  - **Include private trackers Prowlarr can reach** also lists every release, but a target on a private tracker Prowlarr has no torrent indexer for gives way to the best release you can download: a public one, or one on a tracker Prowlarr covers. An alternative takes its place where no best release your preferences allow can be downloaded. The other release, and any other best release out of reach, stays listed with the reason it is not the target, and the upgrade plan skips it. Where SeaDex lists nothing else you can download, it stays the target. Each scan asks Prowlarr which trackers it covers; if Prowlarr cannot be reached, the scan uses the trackers of the previous scan. Without Prowlarr set up, no private tracker counts as reachable.
- **Download target**: the largest release (the default) or the smallest. A release that holds every episode of the season or part comes before one that lacks some, and sizes are those of the files you would get for the season or part, so a batch of the whole season competes for one part on that part's episodes. A best release with a public torrent also comes before a private one that holds the same episodes, whatever their sizes, unless you prefer dual audio and only the private one has it.
- **Prefer dual audio**: whenever a dual-audio release is listed for a season, it becomes the target. Where several have dual audio, the other preferences choose between them. Where no best release has it, a dual-audio alternative becomes the target and counts once you own it, even with **Alternatives are good enough** off. The upgrade plan offers it even when it is private and the best release has a public torrent, with the best release beside it; if it cannot be fetched, the review skips it and says why, and you can choose the other.
- **Size limit per episode**: releases above this average episode size are never offered, judged on the files of the season or part you would get. Movies are not limited.
- **Ignored release groups** and **Ignored trackers**: releases from these are never offered. A release that is also on a tracker you do not ignore is still offered from there, unless your **Trackers** setting rules that tracker out.
- **Alternatives are good enough** lets an alternative count for the episodes you own. An alternative then becomes the target when your size limit or ignored lists rule out every best release, when it is complete and the best releases cover only some episodes, or when **Download target** is the smallest release and it is smaller than the best release while holding as many episodes. A private alternative never replaces a best release with a public torrent for being smaller. With the largest release as the target, a larger alternative never replaces a best release for its size.
- **Only my target counts as best** requires the release your preferences pick for each episode. With this setting off, any best release for that episode counts too.
- **Check owned releases by file size**: on by default. See [Exact-release check](#exact-release-check).

In release details the target is marked **Your target**, and a release your preferences leave out says why. The upgrade plan offers only your target and other releases your preferences allow. Where it offers several for the same episodes, it starts with your target chosen once you have changed any release preference; with the default preferences you choose one yourself. **Download** in release details still sends any release you pick yourself. When your preferences exclude every release SeaDex lists for a season, the season shows **Outside your preferences** and offers no upgrade.

Preferences and library scope take effect with the next scan. Until then the library shows a notice that results not scanned since still reflect the earlier settings. If that scan cannot reach one of your Sonarr or Radarr instances, the notice stays until a scan of the whole library does.

## Download and monitor upgrades

### Upgrading part of a season

Release details show which episodes a release covers, which you own, which your preferences target and which the download will fetch. For example, if you own CloverKnights for episodes 1–40 and iAHD for 52–170 of Black Clover, the only upgrade is CloverKnights for 41–51. **Upgrade plan** gives each target its own row, so you can choose them independently.

When you need only some episodes from a release, qBittorrent can select their files. An NZB always downloads the whole release, so **Usenet only** skips these selections in **Upgrade plan**. If a single file also contains an episode outside the selection, the app leaves that download out of **Upgrade plan**. You can still choose **Download whole release** in release details. This can download episodes you already own. If a release uses incompatible episode numbering for another split season, the whole download stays unavailable. When a file you would replace has no reported size, the size change is shown as unknown. If that file also names no release group, it can count as zero instead, which makes the size change too high.

### Download a single release

**Download** in release details sends that one release straight to its client without a review step: it does not ask about extra files in whole Usenet sources. If qBittorrent or SABnzbd already has a download with every file you asked for, nothing new is sent and a notification names that client. If SeaDex Companion sent that download, the season or part you asked for then shows its progress. If the app added a torrent with only some of the files, a torrent download adds the rest to it, and a Usenet download is fetched beside it. A download that failed in its client does not count: you can send the release again, and the failed download stays listed until you remove it. qBittorrent holds a torrent only once, so recheck or remove a failed torrent there first, or download the release over Usenet. If you have changed the qBittorrent address since that torrent was sent, set the old address again before you do. For a torrent you added to qBittorrent yourself, see [Torrents you added yourself](#torrents-you-added-yourself). The app asks first only when the download client reports less free space than the release needs, or reports no free space figure at all; choose **Send anyway** or **Cancel** in the release row. A notification confirms the send, and a failed send is explained in the release row with **Try again**.

### Choose between two cuts of an episode

Some releases hold an episode twice, such as sam's Violet Evergarden with a standard and an extended episode 13. These releases show the cuts with their sizes in **Details**, Compare and **Upgrade plan**. The standard cut is chosen until you select another, also with **Add all upgrades**. A download takes one cut of each episode, because Sonarr keeps one file per episode.

An episode a release splits over two files, such as "15 Part 1" and "15 Part 2", is not a choice: a download takes both, and its size counts both. Sonarr keeps only one file per episode, so it imports the larger one and leaves the other in your download folder.

Your choice applies to **Download** and is saved with **Add to plan**. If SeaDex later drops the cut you planned, the release moves to **Needs attention** instead of downloading the other cut. You can choose only for torrents: an NZB downloads every cut, and Sonarr decides which one to keep. Once you own either cut or are downloading it, the release no longer offers the choice.

### Upgrade plan

<img width="100%" alt="Upgrade plan showing current and proposed releases beside the estimated library change and free space" src="screenshots/bulk-download-review.png" />

Choose **Upgrade plan** beside **Browse** and **Compare** in the Library to compare your files with proposed upgrades by title, season and cour. **Current results** includes titles matching your filters across all pages. Choose **Entire library** to include titles outside those filters. Your plan starts empty. Choose **Add all upgrades** to add every upgrade in the list, or search the plan first to add only what matches. Select a row to include or exclude that season or cour. Select the poster, or the count beside the title, to check all of an anime's visible rows, or clear them if all are checked. Select the title to open its **Details** without leaving the plan. [Ignored seasons and cours](#ignore-an-upgrade) stay out.

You can also build the plan while you look around: open a title's **Details**, or select it in Compare, and choose **Add to plan** on a release. **Remove from plan** takes it out again. Cards in Browse show **In plan** when the title has planned upgrades. **Replace in plan** switches to a different release for the same episodes. Changes save automatically for your account in this browser and show up in its other open tabs. When you open the plan, **My picks** shows your saved selections. Choose **Current results** or **Entire library** to add more. **Clear plan** removes every pick, and **Undo** in the message that follows brings them back. Clearing this site’s browser data also removes the plan.

**Needs attention** lists unresolved choices, unavailable sources and saved releases that changed after a scan. Choose a release or exclude that row. A row that cannot be downloaded says why beside its release groups, such as **No Usenet copy**, **Usenet unavailable**, **Torrent only** or **Private**. A saved release that changed or is no longer an upgrade is not downloaded; choose **Remove** beside it to take it out of your plan. **Plan summary** updates as you make changes. On a phone, tap the selected count at the bottom to jump to the summary. Only **Download selected** submits the reviewed batch. Once the server accepts the batch, submitted releases leave your saved picks. You can open and edit the plan while a scan runs, and download once it finishes. If the plan stayed open for a while, **Download selected** checks it again first, and asks you to look at the summary if sizes or free space changed.

Check the release groups, selected episodes, download sizes, and available disk space before submitting. Downloads whose files qBittorrent or SABnzbd already has are skipped, unless that download failed, and the notice after the batch counts them apart from those it sent. When SeaDex Companion itself added a torrent for some of its files, a later download of other files from it switches those files on in the same torrent instead and starts it, even if it had stopped after seeding or you had paused it; [torrents you added yourself](#torrents-you-added-yourself) are never changed. When filenames identify the required episodes, SeaDex Companion can download only the selected files; otherwise, review the whole-torrent scope before proceeding.

Choose **Continue in background** to keep using the app while a batch runs. Closing the page does not cancel downloads. **Review batch** reopens your latest submitted review in the same session, and download progress is recovered after a reload. After a SeaDex Companion restart, check the download client before retrying downloads reported as interrupted.

### Torrents you added yourself

SeaDex Companion checks which files are switched on in a torrent you added to qBittorrent yourself, but never changes, starts or tracks it.

- When every file you ask for is switched on, the app reports that qBittorrent already has the release and sends nothing. The torrent does not appear among the app's downloads.
- When some of them are switched off, or qBittorrent has not loaded the torrent's files yet, a torrent download is not sent and the app says why. Switch the files on in qBittorrent, or use Usenet if you have it set up.
- A Usenet download still fetches a release your torrent does not fully have. It asks qBittorrent first only when both clients are set up and the download mode is **Let me choose per release**.

### Disk space and size estimates

Disk-space checks may be unavailable for some download paths or older client versions. Size estimates do not reserve space or include torrent overhead and library-import copies. An estimated size counts as fitting when free space is at least twice the estimate plus 5 GB; otherwise the review asks you to confirm. **Upgrade plan** checks free space again before anything is sent.

### Pause, resume, and cancel

<img width="100%" alt="Cancel downloads review showing selected in-progress downloads and the optional file-deletion warning" src="screenshots/bulk-cancellation.png" />

Use the download controls to pause, resume, cancel, or remove downloads. Controls are labeled per client. Torrents show their speed and time left; SABnzbd downloads show their progress only, because SABnzbd reports one speed for its whole queue. **Cancel downloads** next to **Scan library** reviews every unfinished download SeaDex Companion started and lets you remove several at once. File deletion is optional; downloaded files are preserved by default. If some can't be removed, the review stays open with only those that are left, so you can try them again.

If the connection to SABnzbd or qBittorrent drops before it confirms a download, SeaDex Companion never re-submits it automatically. The entry is listed as **Awaiting confirmation** and is picked up automatically once the download appears in the client. If it never appears, use **Stop tracking** on the entry: SeaDex Companion forgets it without changing anything in the client, and you can send the release again.

### Whole releases of split seasons

Some anime are one continuous series on AniList that Sonarr shows as several seasons, such as Bleach. SeaDex lists one set of releases for the whole series, and each of those seasons offers every release that covers at least one of its episodes, narrowed to that season. When SeaDex's best release stops partway through a season, the season can take those episodes from it and the rest from another release, and episodes you already have from either count as owned. Where a release covers more than the season you are looking at, its row also offers **Download whole release** above the season's own download. It sends every episode the release holds as one torrent, or one NZB on Usenet, filed under that title's download category, and the download shows on every season it covers. The line under the button lists the episodes, or how many there are when the release's file names label several seasons, with the file count, size, and seasons it covers. It also names any seasons that already hold the release and would be downloaded again. The button reads **Re-download whole release** when every season it covers already holds it.

On these seasons, a season's own episodes download by torrent only, because an NZB cannot be split by season; use **Download whole release** for Usenet. **Upgrade plan** still downloads each season's own episodes, so it offers these seasons by torrent only, and skips them in **Usenet only** mode.

### Import follow-through

A finished download is only an upgrade once Sonarr or Radarr has imported it. SeaDex Companion keeps watching after the download completes:

- **Waiting for Sonarr to import** while the download is finished and the library still holds the old files.
- **Imported by Sonarr** once a rescan of that title finds the requested episodes in your library. A partial download is complete when all its requested episodes are present. The title is rescanned on its own, so the card updates without a full library scan. Sonarr may keep a season pack in its queue because episodes you did not request are missing from it; the download still counts as imported.
- **Sonarr has not imported this download**, with Sonarr's own reason, when its queue reports a problem such as a file that is not an upgrade under your quality profile or a name it cannot parse.
- **Not imported** when the download left the queue and the library files did not change. Check that the instance watches the download category and can reach the download folder. Each torrent of a release made of several is judged by the episodes it holds, so one that failed or was removed does not affect the others. Where those episodes are not known, the torrents are reported once the last of them has finished, or was removed, failed or did not finish within 30 days.
- **Not the release SeaDex lists** when a Usenet download found through Prowlarr without an exact match brought files of the right group whose sizes differ from the listed release. See [Private-tracker releases through Prowlarr](#private-tracker-releases-through-prowlarr).

SeaDex Companion only reads the queue; it never imports, retries, or removes anything in Sonarr or Radarr. Resolve the problem there, and the status updates on the next check. With several instances, the name shown is the instance the title belongs to; when two import the same download, it is the one that still has to import it or has a problem.

## Usenet downloads

Set the download method under **Configuration → Downloads**: **Torrents only**, **Usenet only**, or **Let me choose per release**. Existing installations stay on **Torrents only** until you change it.

To download over Usenet:

- Connect SABnzbd with its server URL and full API key, enter the SABnzbd categories Sonarr and Radarr use, and run **Test connection**. The test fails if SABnzbd has no category with one of those names, because SABnzbd would otherwise file the download under its default category, where Sonarr and Radarr never import it. If a proxy redirects SABnzbd's address, for example from HTTP to HTTPS, enter the address it redirects to: SeaDex Companion does not follow the redirect, and the test names that address.
- AnimeTosho is enabled by default and needs no account. Optionally enable AmeNZB and add the API key from your amenzb.moe profile.

Public-tracker releases come from AnimeTosho or AmeNZB. Prowlarr is searched for them only as a fallback, after the ones you enabled found no NZB, so with both switched off public-tracker releases have no Usenet copy. Private-tracker releases need only Prowlarr with a Usenet indexer, as described under [Usenet copies](#usenet-copies).

Release details report the last-known Usenet source, its size, and when the provider checked it. Cached results survive restarts and remain visible while older or missing information is checked in the background. If a provider rate-limits requests, background checks pause and resume on their own; the sidebar shows when they continue. Changing the provider's address or API key, or switching it off, ends its pause at once.

In **Let me choose per release** mode, pick **Torrent** or **Usenet** per release. Releases without a public magnet can become Usenet-only, and releases no source carries stay torrent-only.

Use **Re-check** in release details or **Refresh review** in **Upgrade plan** to force a new check. A failed refresh keeps the previous result with a warning rather than clearing it. Downloads still require a valid review and a validated NZB before anything is sent to SABnzbd.

Usenet sources cannot be split per episode: the whole upload is downloaded, including files beyond the selected episodes. **Upgrade plan** lists the known extra files and requires your acknowledgement before sending; **Download** in release details sends the whole source without asking.

## Private-tracker releases through Prowlarr

SeaDex does not publish a magnet for releases on private trackers such as AnimeBytes, but it does list each release's files and their exact sizes. If you use [Prowlarr](https://prowlarr.com), SeaDex Companion can search the indexers you set up there and send a private-tracker release to qBittorrent or SABnzbd. A torrent is only sent when its files match the files SeaDex lists, byte for byte. An NZB is compared with the same list, as described under [Usenet copies](#usenet-copies).

### Set up Prowlarr

1. Under **Configuration → Release preferences**, keep **Include private trackers** (the default) or choose **Include private trackers Prowlarr can reach**. Prowlarr is never used for private-tracker releases with **Public trackers only**.
2. Under **Configuration → Downloads → Private-tracker releases**, turn on **Find private-tracker releases through Prowlarr**. Enter Prowlarr's URL, including any URL base such as `/prowlarr`, and the API key from **Prowlarr → Settings → General**. Then run **Test connection**; it reports how many Usenet and private torrent indexers Prowlarr offers.
3. In Prowlarr, add the private tracker (for example AnimeBytes) for torrents, or your Usenet indexers for NZBs.
4. Run a new library scan.

### Torrents

When Prowlarr has an indexer for the release's tracker, a private-tracker release in release details offers **Download release**. Without one, the release stays **Manual download only**, with a link to the tracker. SeaDex Companion asks Prowlarr which trackers it covers when the library opens and after you save the configuration. If Prowlarr cannot be reached or refuses its API key, these releases have no **Download release** button until it answers; SeaDex Companion keeps asking, so you do not have to reload the page.

SeaDex Companion searches the tracker through Prowlarr, opens at most three likely torrents, and sends the one that holds exactly the listed files to qBittorrent. qBittorrent receives the torrent file from your account, as if you had downloaded it from the tracker yourself. The upgrade plan offers these releases where a season has no public release, and where one is your target as the only release with dual audio. If no torrent matches, the release row explains why, for example that the tracker found no torrent of that size or that Prowlarr has no indexer for that tracker.

### Usenet copies

Usenet copies need at least one Usenet indexer in Prowlarr; without one, release details say so instead of offering a search. Searching an indexer costs nothing. Checking a result does: SeaDex Companion fetches its NZB to compare the files with the listed release, and the indexer counts every such check as a download.

With **Usenet only** or **Let me choose per release** selected, select **Search Prowlarr** under the release in **Details**. It searches every Usenet indexer in Prowlarr and checks up to three results. When results were found but none checked yet, release details show **Possible copy on Usenet: N results, not checked yet** with **Check now**, which checks the best one. Search results and checks are kept across restarts, and are dropped when you change the Prowlarr URL or API key or the release leaves your library. **Search again** searches a release again and checks results that were not checked yet.

Each checked result is labelled:

- **Files match exactly**: the NZB names every episode file with its exact size. It is sent like any other Usenet source.
- **Names and sizes match (near-exact)**: every file name is there and each size fits once the overhead of a Usenet post is allowed for, but the post does not state exact sizes. It is sent without asking, and release details and the review label it near-exact.
- **File sizes match an obfuscated post**, **Only the total size could be compared (packed or obfuscated post)**, or **Sizes differ from the listed release**: never sent on its own. The release row lists these with a link to their page on the indexer. If you have checked one and it is the right release, choose **Download this NZB** and confirm to send it to SABnzbd. When a release is made of several uploads, an upload with a copy that matches exactly or near-exactly is still sent as that copy. When more than one upload has no such copy, the results are listed per upload: select one for each, then **Download the chosen NZBs**. The same NZB cannot be used for two uploads.

**Upgrade plan** searches and checks the releases you choose to download over Usenet that have no proven copy yet: one NZB per release, within the daily limit of each indexer. The review shows the checks in progress and how many checks each indexer has left today, and shows the plan once they are done. A release whose best result is not proven stays blocked and lists its results; the review does not check a second one. Use **Search again** in release details to try the next. A release beyond the daily limit is blocked with the time of the next check.

If a download sent from an NZB that was not an exact match brings files of the right group with other sizes than the listed release, the download is reported as **Not the release SeaDex lists**, also through **Import problems** notifications, and that post is never offered for the release again. This needs **Check owned releases by file size** under **Release preferences**.

### Public releases missing from AnimeTosho

The same search is available for releases on public trackers that AnimeTosho and AmeNZB do not carry, in either tracker mode. When release details say **Not found on AnimeTosho**, select **Search Prowlarr** to look on the Usenet indexers in Prowlarr. A copy is checked against the torrent's file list in the same way, and labelled the same way. **Re-check** asks AnimeTosho and AmeNZB again; it never searches Prowlarr.

### Background search and limits

Under **Configuration → Downloads → Private-tracker releases**, **Search Usenet indexers in the background** is off by default. When you turn it on, SeaDex Companion searches Prowlarr's Usenet indexers after each scan and when it starts, for private-tracker releases and for public releases AnimeTosho and AmeNZB do not have, so results are ready when you download. It only searches and never fetches an NZB, so it never counts as a download on an indexer. It needs SABnzbd and a download method other than **Torrents only**. What each background search found is written to the **Server log**.

Two limits apply to each indexer over any 24 hours:

- **Daily searches per indexer** (default 100) counts background searches only; searches you start are not counted.
- **Daily NZB checks per indexer** (default 20) counts every NZB SeaDex Companion fetches through Prowlarr, including checks you start.

0 means no limit from SeaDex Companion. Prowlarr's own query and download limits still apply, and background searches never use more than half of a query limit you set on the indexer in Prowlarr. A changed limit applies to the next search or check.

Each indexer is searched on its own schedule. One that reached its daily limit is asked by the first background search the limit allows, and one that fails is tried again by a later one; neither holds back the others.

### Search titles

Searches use the titles Sonarr searches with, plus AniList's: the library title, Sonarr's alternate titles for that season, and AniList's romaji and English titles, cleaned the way Sonarr cleans them, so "Hero's" becomes "Heros". Private-tracker searches use up to four of these titles alone. Usenet searches combine the release group with these titles, starting with the title the release's own file names use, and also search that title alone within the release's size. Each indexer gets at most four searches per release, and searching stops once a result of the right size turns up.

Sonarr's alternate titles are read during scans, so run a scan to include them. If the indexers know the release under none of these names, it may not be found; you can still download it from the tracker yourself.

## Automatic scans

On a new install, automatic scans are on and run every 24 hours, counted from when you connect Sonarr or Radarr. No automatic scan runs while neither is connected; your schedule is kept and starts again when you reconnect one.

Set an interval, daily times, or weekdays, or turn automatic scans off, under **Configuration → Automation**. Choose the timezone there too. If a scan was missed while SeaDex Companion was offline, one scan runs when it starts again.

Scans reuse recent AniList information and refresh known titles together to reduce waiting while respecting API limits. Titles with manual matches skip unnecessary automatic searches. New Sonarr series are matched by their TVDB ID where possible, using the community-kept [anime-lists](https://github.com/Fribb/anime-lists), which SeaDex Companion downloads from GitHub at most once a week. The rest, and all movies, are searched on AniList one at a time, about two seconds each, so your first scan and scans with many new titles can take longer. A title AniList does not know is searched again after three days. When AniList removes or merges the entry a title was matched to, the next scan that finds out looks the title up again; a match you chose yourself stays. Season information refreshes after 24 hours, on the next scan; newly added seasons are checked sooner. You can cancel a scan at any time.

Temporary SeaDex connection problems are retried automatically. If a scan still fails, your previous results remain available. Check **Scan history** or **Server log** for details before trying again later.

### Webhooks

To scan titles right after they change, add these webhook connections in Sonarr and Radarr using HTTP Basic Authentication with your SeaDex Companion username and password:

- Sonarr: `https://your-seadex-host/api/webhooks/sonarr`
- Radarr: `https://your-seadex-host/api/webhooks/radarr`

Radarr and Sonarr 4 cannot send characters outside Western European text, such as Japanese letters, emoji or `€`. Use a SeaDex Companion username and password without them if you use webhooks.

Each additional instance has its own address, shown with a copy button under **Configuration → Automation**.

Enable these events on the connection:

- **On Series Add** in Sonarr or **On Movie Added** in Radarr, to scan a new title as soon as it is added.
- **On File Import** and **On File Upgrade** (**On Import** and **On Upgrade** in older versions), to rescan a title as soon as its files change. Imports of titles that are not in your SeaDex Companion library are ignored.
- **On Manual Interaction Required**, optionally, to check a stuck import right away.

Keep a scheduled scan enabled as well to check existing titles for changed SeaDex recommendations.

## Notifications and status tags

### Discord

Add a Discord webhook under **Configuration** to receive upgrade notifications. A message says **new best release** when SeaDex has newly marked the release you would upgrade to as best, unless you already hold other files of that group. Otherwise it says when your files of a listed group differ from the listed release, and **upgrade available** when they don't. Discord notifications also report a season that loses its best release because its files changed, for example when Sonarr replaced them with another grab, even when no other release fits your settings. **Import problems** adds a message when a finished download is not imported; turn it off under **Configuration → Notifications** if you do not want those. Seasons and cours you [ignored](#ignore-an-upgrade) are not announced, and SeaDex changing the release of a cour you ignored, or already hold the best release of, does not repeat the message about the season's other cours. When an ignore until SeaDex changes ends, the season or cour is announced again as an upgrade.

### Status tags in Sonarr and Radarr

**Status tags in Sonarr and Radarr** under **Configuration → Automation** is off by default. When you enable it, every scan tags each series and movie with its SeaDex status, so you can filter by it in Sonarr and Radarr or use the tags in their own automation:

- `seadex-best`: every season is on its best release.
- `seadex-upgradable`: at least one season can be upgraded.
- `seadex-unlisted`: every season of the title reads **Not on SeaDex** in the library, including seasons whose SeaDex entry lists no releases. A title whose releases are only on private trackers, or all outside your release preferences, is not tagged.
- `seadex-review`: the AniList match is not confirmed yet.

A title carries at most one of these tags, and titles in any other state carry none. You can rename each tag, or leave a name empty to skip that status. Only these tags are ever added or removed; your own tags and everything else in Sonarr and Radarr stay untouched. Seasons and cours you ignored do not make a title upgradable.

Tag names you change are saved only while the setting is on. Turning the setting off leaves existing tags in place. Use **Remove these tags from all titles** to clear them.

### Unmonitor Best owned seasons and movies

Sonarr keeps a season monitored after you have its best release, and Radarr a movie, and their RSS sync can grab a release their own quality profile scores higher and replace yours. **Unmonitor Best owned seasons and movies** under **Configuration → Automation** is off by default. When you enable it, every scan from then on unmonitors each Sonarr season it scanned that meets all of these:

- the release details read the season **Best owned** (not **Ownership unconfirmed** or **Episodes missing**, and its match is confirmed);
- you have not ignored it or any of its cours, since Sonarr would stop grabbing releases for the ignored cour too;
- it is not Sonarr's season of specials;
- it has no further cour that is only announced, with no episode count on AniList yet, so Sonarr picks that cour up when it airs;
- every episode Sonarr lists for it has a file, including episodes that have not aired yet, so a season still airing stays monitored.

It also unmonitors each Radarr movie it scanned that the release details read **Best owned** and that you have not ignored.

Unmonitoring a season in Sonarr also unmonitors its episodes, so Sonarr stops grabbing releases for them. The series itself stays monitored, so new seasons are still picked up. Seasons and movies that are already unmonitored are left alone. Each season or movie unmonitored is named in the Server log with its instance, so you can monitor it again by hand.

A season or movie you monitor again is unmonitored again at the next scan while it still qualifies. To keep a Best owned season or movie monitored, ignore it in SeaDex Companion; ignoring one cour keeps its whole season monitored. SeaDex Companion never monitors anything again: not when SeaDex lists a newer best release, and not when you turn the setting off. Releases you send from SeaDex Companion still import into unmonitored seasons and movies.

## Reviewing release changes

The library's **Unseen changes** filter shows anime with release changes you have not reviewed, including new best releases, alternatives, updated torrents or metadata, and removals. It also lists seasons that are no longer on their best release because your files changed. Its count covers matching titles across all pages, with the latest changes first.

Cards label the affected seasons; open **Details → What changed** for the before/after summary and detection time. Use **Mark reviewed** for one anime, or **Mark all reviewed** for all titles matching the current library filters. Both show a notification with **Undo** for a few seconds, which makes the changes unseen again. Opening the app or completing another unchanged scan does not clear these changes.

Reviewed changes stay reviewed across reloads and devices. A first scan or newly discovered title starts without unseen alerts. New changes appear after a completed scan; they are not live notifications of upstream publication.

## Scan history and Server log

### Scan history

<img width="100%" alt="Scan history showing each scan and its changes" src="screenshots/scan-history.png" />

**Scan history** lists your scans under Today, Yesterday, and earlier dates. Only the latest scan with changes starts open; each scan shows its trigger, duration, and any failed, partial, or cancelled outcome, with the actionable changes summarized first.

A season that loses its best release because its files changed is listed as **No longer best**, apart from seasons that became upgradable because SeaDex changed its recommendation. That includes a season with no other release to offer, such as one whose only release is private with **Public trackers only**. An ignore until SeaDex changes that a scan ended is listed with its reason, such as **S01 no longer ignored: SeaDex's target changed**. Scans started to check a finished download are labeled **Import check**. Long runs of titles that were only added or removed fold into one group. Each scan lists up to 250 changes. When a scan finds more, titles that were only added or removed are left out before upgrades and other changes, the counts still include every change, and the list says how many the scan found.

Filter by library app, by scans with changes or failed scans, or search a title, release group, or season such as **S02**. Older scans and long change lists load in steps.

### Server log

**Server log** shows the latest 500 backend lines, and new ones appear as they are written. Filter by severity, with counts for what the latest lines hold, or search any part of a line, including stack traces. New output stays in view while you are at the bottom; scrolling up pauses following and shows how many entries arrived since, and **Follow latest** resumes. **Copy** and **Download** hand the visible entries to a bug report; the download keeps each line exactly as the server wrote it. Switching to another page and back keeps the lines, the severity filter and the search as you left them; the log is not refreshed while another page is open, and it catches up at once when you return to it or to the browser tab.

## General settings

Under **Configuration → General** you can set the **Date & time format** used for scan times, history, and detected changes. Build a pattern from the tokens `YYYY YY Y MM M DD D HH H mm m ss s`; `Y` shows the full year, as `YYYY` does. For example, `DD.MM.YYYY HH:mm:ss` shows `21.11.2026 18:40:29`. A live preview updates as you type, and the default is `YYYY-MM-DD HH:mm:ss`.

**Send anonymous usage data** is on by default. Once a day it sends the app version, platform, a range for your library's size and which integrations are set up, under a random ID for this install. It never sends addresses, names, API keys or titles. Switch it off to stop the reports and delete the ID; setting `DO_NOT_TRACK=1` in the container's environment also stops them. The README's **Anonymous usage data** section lists every field.

The interface is password-protected and works on desktop and mobile. Integration credentials are stored encrypted.

<img width="100%" alt="SeaDex Companion sign-in page with library artwork" src="screenshots/sign-in.png" />

## Updating from the app

When a new version is available, the version label at the bottom of the sidebar says so; on phones, a button with the new version number appears in the header. Select it to see how that release installs:

- **Install and restart**: most releases can replace SeaDex Companion inside the running container. The app downloads the update from the project's GitHub releases, checks it against the release's checksum, and restarts. The page reloads when the new version is ready, usually within a minute, also when a reverse proxy drops the connection while the update downloads. Settings and library data stay where they are. Wait for a running scan to finish and for current downloads to be sent first. While an update installs, you cannot start a scan, send downloads or cancel them. A scheduled scan that comes due meanwhile runs after the restart. Titles that Sonarr or Radarr report just before the restart are picked up by the next full scan. If the install fails, waiting scans run right away.
- **Needs a new Docker image**: some releases change the container itself, for example the Node.js version or server components. The label turns amber, and the details list what changed and the commands to run on the host. These releases cannot be installed from the app; update the image as described in the [README](../README.md#updating-and-backups).

If an update installed from the app fails to start, SeaDex Companion returns to the version you had and explains what happened the next time you open the update details. The Server log has the details.

Updates installed from the app are stored in the `seadex-data` volume and replace SeaDex Companion only, not the image's operating system packages. Pull the image from time to time to receive those security fixes. A newer image takes over from any update installed in the app. Images released before in-app updates existed need one image update first.

If your data folder is on a network share or a FAT or exFAT drive that does not support symbolic links, updates cannot be installed from the app. **Install and restart** then stops with that reason, and the version you have keeps running. Pull the new image instead.

## Your data

The `seadex-data` volume stores your settings, account, integration credentials and their encryption key, matching corrections, scan history, cached Usenet availability, and Prowlarr search results with the NZBs SeaDex Companion checked (`usenet_search.json`, its journal `usenet_search.journal.jsonl`, and the `nzb_store/` folder).

Back up the complete volume before upgrading or moving to another host. Keep the encryption key (the hidden file `.seadex-key`) and the rest of the data together so your saved integration credentials remain usable. Without `usenet_search.json`, its journal and `nzb_store/`, releases are searched and checked again, and the checks count as downloads on your indexers. Keep a pre-upgrade backup if you may need to return to an older version.

If the key file is missing or does not match, the app still starts, and **Configuration** says that your saved credentials cannot be read. Scans wait until they can, and a scheduled scan that came due in the meantime then runs. You have two ways out:

- **Put the right key file back** and reload the page. Every credential returns, and settings you saved in the meantime stay.
- **Enter all your passwords and API keys again, then save.** The first one you save replaces all the unreadable ones, so the old key no longer brings them back. **Configuration** then lists those you still have to enter, and the app does not use their services until you do. Scans wait for the Sonarr and Radarr keys only. If the list names one you never had, such as the password of a qBittorrent that asks for none, choose **Not needed** and save.

If the settings file (`config.json`) is there but cannot be read, the app also starts, and **Configuration** shows the reason instead of your settings. No settings can be saved until the file can be read, so your settings and credentials are not replaced, and scans wait. If the reason is temporary, such as a network share that was unavailable, the app reads the file again by itself; select **Retry** to see your settings. If the file is damaged, repair it or restore it from a backup. The app then reads it without a restart. To start over with new settings, move it out of the volume.

Keep the volume and its backups private. Besides credentials, `usenet_search.json`, its journal and `nzb_store/` hold download references for your Usenet indexers and the NZBs fetched from them.
