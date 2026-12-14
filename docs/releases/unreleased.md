# SeaDex Companion (next release)

## New

- **Ignore an upgrade until SeaDex changes.** The ignore button of a season, cour or movie in **Details** now offers two choices. **Ignore until SeaDex changes** ends on its own when a scan finds a different target for it: SeaDex marks a new best release that becomes your target, the target's torrent is replaced, SeaDex leaves no target, or your release preferences now pick another release. **Ignore always** lasts until you restore it, as ignoring did before. The button says which kind is set, such as **Season 1 ignored until SeaDex changes**, and you can switch between the two or choose **Restore**.
- **Ended ignores come back.** When an ignore until SeaDex changes ends, the season or cour is an upgrade again. Discord announces it with what changed, even if it was announced before you ignored it, and scan history records why, for example **S01 no longer ignored: SeaDex's target changed** or **S01 no longer ignored: your preferences now pick another release**.
- **Ignored section and filter.** A title whose every season is ignored reads **Ignored** and moves to a new **Ignored** section at the end of the library, with its own entry in the status filter.
- **Anonymous usage data.** Once a day, the app now sends a small anonymous report: the app version, platform, a range for your library's size, and which integrations are set up, under a random ID for this install. It never includes addresses, names, API keys, passwords or titles. It is on by default, including for existing installs. Turn it off under **Configuration → General → Send anonymous usage data**, or set `DO_NOT_TRACK=1` in the container's environment. See **Anonymous usage data** in the README for every field.

## Improved

- **Ignored upgrades no longer count as upgrades.** An ignored season or cour still gets no bulk download, Discord notification or upgrade tag, and is never unmonitored. It now also leaves its title out of **Upgrade available**, the sidebar's upgrade count, the upgrades listed under **History**, and the card's **Review upgrade**. A title reads as its other seasons do. An ignored season reads **Ignored**, and its badge shows an ignored mark in place of the upgrade arrow. The **Details** headline counts ignored seasons apart, such as **Best releases owned for 3 seasons** with **1 ignored**.
- Release details still say **Upgrade available · ignored** for an ignored season, so you know a better release exists, and **Download** still sends any of its releases. The ignore button's wording now covers everything an ignore does, not only bulk downloads.

## Updating

- **Your existing ignores stay "always".** Every season and cour you ignored before this release reads **Ignored** on its button and lasts until you restore it. To have one end when SeaDex changes, select its button and choose **Ignore until SeaDex changes**.
- **Titles you already ignored move out of Upgrade available**, with no rescan needed. A title reads as the seasons you haven't ignored. For example, *To LOVE-Ru* with Season 1 ignored and Seasons 2–4 best owned now reads **Best owned**. *Horimiya: The Missing Pieces*, whose only season is ignored, reads **Ignored** and sits in the **Ignored** section.
- **Anonymous usage reports are on after updating.** To keep them off, switch off **Configuration → General → Send anonymous usage data**, or set `DO_NOT_TRACK=1` in the container's environment before you start the new version.
- No configuration changes are required.
