# Unreleased

**Updating from a version before 3.5.1:** install 3.7.0 first, sign in once and let one full scan finish. Then update to this version. Data saved by older versions is no longer read, so updating directly can lose settings, credentials and the list of downloads SeaDex Companion sent.

## Changed

- **A missed scan always runs once.** If a scheduled scan came due while SeaDex Companion was off, one scan runs after it starts. The setting **If a scan was missed while offline** is gone, so if you had chosen to skip missed scans, you now get one scan after such a start.
- **A scheduled scan that a restart cuts off is not repeated.** The next one runs at its scheduled time.
- **Titles that Sonarr or Radarr report just before a restart wait for the next full scan.** With automatic scans off, run a scan yourself to pick them up.
- **An interval counts from when a scheduled scan starts.** While a due scan waits for another one to finish, the time until the next check shows 0 min.
- **Scan history gives shorter reasons for an ended ignore.** It names your preferences or the AniList match, and otherwise says that the target changed. What SeaDex changed is listed beside it. When an ignore ends has not changed.
- **After you change preferences, unseen changes and regressions start again once a scan reaches every Sonarr and Radarr.** Before, an instance that was down held them back only for its own titles.

## Fixed

- Two different private-tracker releases by the same group are both listed for a season. Before, the second one was dropped when the scan saved its results.
