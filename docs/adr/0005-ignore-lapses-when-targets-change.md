# An ignore can lapse when its targets change, and library sections follow ignores

A person can ignore a season or part either **always** or **until SeaDex changes**. The second kind ends when a scan finds a different set of target torrents for that season or part than it had when it was ignored. Ignored upgrades no longer put a title among the upgrades: the library's sections, its status filter and counts, the History tab's list of upgrades and the release details headline leave them out, and a title or season whose every upgrade is ignored reads **Ignored**.

**This is not hiding again.** Hiding was removed in #80 because it was a second, weaker way to set titles aside: it took a card out of the library but kept notifications and upgrade tags, and it needed its own scan-to-scan comparison to unhide on a new best release. A lapsing ignore is still **Ignored**, one concept, which keeps it out of the upgrade plan and stops notifications and upgrade tags as well as moving the card.

**Upgrade available stays a fact.** It still says whether SeaDex lists a better release than the library holds. Release details show it for an ignored season ("Upgrade available · ignored"), and scan history records it per season. Only the library's sections and counts follow the ignore rules.

**A lapse compares targets, not recorded release changes.** Release changes are not recorded by a baseline scan, so an ignore waiting on them would miss a change made while the settings changed. They also fire for changes the person does not care about, such as a new alternative the app would not pick. Comparing the targets catches exactly the changes that alter what the app would download. One consequence follows on purpose: changing the release preferences so that another release becomes the target also ends the ignore, because what is on offer to the person has changed.

**An episode Sonarr adds can end an ignore.** When only another listed release has the new episode, that release becomes a target beside the ignored one, and the person never declined it. The ignore ends although SeaDex changed nothing (issue #416), and the reason given says so. A new episode that brings no other target leaves the ignore in place.

**A lapse is announced.** When an ignore ends, the season or part leaves the notified list, so the next notification announces it as a fresh upgrade, and scan history records why it ended. The reason names SeaDex only where SeaDex changed the releases that decide the target; a change to the release preferences, to the AniList match or to the episodes in Sonarr is named as such. Where the two scans do not show which of these it was, the reason says only that the target changed.

## Considered options

- **Hold the ignore when only an episode Sonarr added brings another target.** Rejected: it would hide an upgrade the person never set aside.
- **A separate "dismissed upgrade" concept beside Ignored.** Rejected: two ways to set something aside is what #80 removed.
- **Lapse on any recorded release change, or only on a new best release** (what hiding's "unhide on new best" did). Rejected for the reasons above.
- **Leave ignored seasons in the Upgrade available section, dimmed.** Rejected: the person ignored them so that they would stop asking for attention.
