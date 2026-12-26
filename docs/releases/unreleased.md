# SeaDex Companion 3.8.0

This release fixes missing private-tracker releases, makes download failures easier to resolve, and changes how scheduled scans handle restarts.

## Before you update

Back up your data volume and encryption key.

> [!WARNING]
> **Running a version older than 3.5.1?** Install [3.7.0](https://github.com/hiranaka99/SeaDex-Companion/releases/tag/v3.7.0) first. Use `hiranaka/seadex-companion:3.7.0` with your existing volume, sign in once and let a full scan finish. If you skip this step, you may lose settings, credentials and download history.

- **On 3.7.0**, choose **Install and restart** in the app. To update with Docker from 3.5.1 or later, use `hiranaka/seadex-companion:3.8.0` with the same volume.
- **Using SABnzbd?** SeaDex Companion no longer follows redirects, which could send the API key to another address or drop the NZB. If your URL redirects, run **Test connection** and set **Server URL** to the final address it shows.

## Downloads and Usenet

- Scans now keep distinct private-tracker releases from the same group. A season with several parts shows their combined size.
- If the app can't save the result of a send, you can still send other downloads. Check the client before retrying the affected download.
- A batch reports its result once in the status banner. If a cancellation partly fails, the dialog shows what went wrong.
- In **Upgrade plan**, a checked row with no release chosen moves to **Needs attention** if a scan renames it. Remove the old row and select the new one. An existing choice follows the same release and files.
- **Usenet only** now accepts Prowlarr alone for private-tracker releases. Public-tracker releases still need AnimeTosho or AmeNZB.
- Release details and **Upgrade plan** show when Usenet was last checked and flag results that may be out of date. SABnzbd reviews recheck categories and free space.
- More NZBs with introductory comments are accepted, and more indexer errors are shown directly. Stored NZBs can now use up to 512 MB.

## Scans and history

- A scan missed while the app was offline runs once on startup, even if you previously chose to skip missed scans. Intervals now count from the start of a scheduled scan.
- A restart no longer retries an interrupted scan or keeps pending Sonarr and Radarr notifications. Run a full scan to catch up immediately, especially if automatic scans are off.
- After you change preferences, reporting of unseen changes and regressions resumes once a scan reaches every Sonarr and Radarr instance.
- If an AniList title search repeatedly returns “not found”, the scan fails instead of leaving those titles unmatched.
- Scan history keeps dates and ages current and gives shorter reasons when an ignore ends. Use **Unseen changes** in the Library in place of **Since your last visit**.
- Background Prowlarr searches still run. Their statistics and refresh button have been removed from Configuration. You can see search results in **Server log**.
