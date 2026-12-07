# SeaDex Companion (next release)

Draft notes for the next release. Rename this file to `v<version>.md` when the version is chosen.

## Changes

- **Live scan status.** Scan progress, Usenet search progress, queued webhook scans and bulk download progress now appear the moment they change, instead of on the next status check. A bulk download started in another tab or browser shows its progress and outcome as it runs. Where a browser or reverse proxy cannot keep the live connection open, the app checks the status on its own schedule as before. Several open tabs of the app share one live connection, so they never crowd out the browser's other requests, and closing one tab leaves the others updating. While every tab of the app is in the background, the browser asks the app for nothing; bringing a tab back shows what changed meanwhile at once.
- **Live download progress.** A download's progress and phase changes now reach every open tab over the same live connection, and the server asks your download clients once for all of them, only while a download is on its way.
- **Live server log.** With the **Log** page open, new server log lines appear as they are written instead of every 3 seconds, and the page keeps your search, filters and scroll position. After a brief disconnect it fills in the lines it missed. Where the live connection is unavailable, the page refreshes every 3 seconds as before, and its footer says which it is doing.
- **Match corrections rescan one title.** Saving an AniList match on a card, or restoring automatic matching, now rescans only that title instead of the whole library, so the fix shows within seconds.
- **`seadex-unlisted` status tag.** With **Status tags in Sonarr and Radarr** on, a title now gets `seadex-unlisted` when every season reads **Not on SeaDex** in the library. That now includes seasons whose SeaDex entry lists no releases, so some titles gain the tag at the next scan. Titles whose releases are only on private trackers, or all outside your release preferences, still don't get it.
- **Scans unlock sooner.** Once a scan saves its results, the app is ready for the next action while status tags are written and Discord notifications are sent, now at the same time and without a pause after the last message. A scan started right away waits for them before writing its own tags or sending its own notifications.
