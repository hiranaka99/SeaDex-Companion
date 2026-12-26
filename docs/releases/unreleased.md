# Unreleased

**Updating from a version before 3.5.1:** install 3.7.0 first, sign in once and let one full scan finish. Then update to this version. Data saved by older versions is no longer read, so updating directly can lose settings, credentials and the list of downloads SeaDex Companion sent.

## Changed

- **A missed scan always runs once.** If a scheduled scan came due while SeaDex Companion was off, one scan runs after it starts. The setting **If a scan was missed while offline** is gone, so if you had chosen to skip missed scans, you now get one scan after such a start.
- **A scheduled scan that a restart cuts off is not repeated.** The next one runs at its scheduled time.
- **Titles that Sonarr or Radarr report just before a restart wait for the next full scan.** With automatic scans off, run a scan yourself to pick them up.
- **An interval counts from when a scheduled scan starts.** While a due scan waits for another one to finish, the time until the next check shows 0 min.
- **Scan history gives shorter reasons for an ended ignore.** It names your preferences or the AniList match, and otherwise says that the target changed. What SeaDex changed is listed beside it. When an ignore ends has not changed.
- **After you change preferences, unseen changes and regressions start again once a scan reaches every Sonarr and Radarr.** Before, an instance that was down held them back only for its own titles.
- **A "not found" from an AniList title search is tried again.** If it keeps coming back, the scan fails, as with other AniList errors. Before, the scan finished with those titles unmatched.
- **Checked NZBs may take up to 512 MB in `DATA_DIR`.** The oldest checks are dropped first. Before, the usual limit was 256 MB.
- **After a crash, the last 30 seconds or so of Usenet lookups may be asked again.** Checked NZBs and the count of NZBs fetched from each indexer are still saved at once.
- **Usenet messages name your indexers** and are shorter. The Upgrade plan uses the same labels as release details.
- **The Torrent and Usenet choice looks the same in release details and in the Upgrade plan**, with a visible dot for the one selected.
- **Less text on the pages.** Repeated subtitles, hints and tooltips are gone, and the settings footer says only "Saved" or "Unsaved changes".
- **A failed action in a dialog is reported once, in the dialog.**
- **First setup has one button that shows or hides both passwords.**
- **Screen readers announce the state of a scan or a batch**, no longer every title.
- **The update dialog no longer lists which parts of the container changed.**
- **Lines you add to `app.log` by hand** no longer appear in Server log while the app is running.
- **SeaDex Companion no longer follows a redirect from SABnzbd.** If your SABnzbd address redirects, for example from HTTP to HTTPS, enter the final address. **Test connection** names it.
- **Live updates use one connection for each visible tab.** With more than four windows visible at once, the others check regularly instead.
- **Account setup no longer limits attempts**, so a few mistakes cannot lock you out for 15 minutes.

## Removed

- **Since your last visit** in Scan history. The Library's Upgrade filter and **Unseen changes** show the same news.
- The estimate, the summary and **Refresh search status** in the settings of the background Prowlarr search. What each search found is still in the server log.

## Fixed

- Two different private-tracker releases by the same group are both listed for a season. Before, the second one was dropped when the scan saved its results.
- A download whose result cannot be saved no longer blocks every later send until a restart.
- SABnzbd uploads through a redirect no longer lose their NZB or send the API key to another address.
- A season with several parts shows the size of all its parts.
- Enter in the password fields changes the password instead of saving the settings.
- A release row says when its download client cannot be reached.
- Ages and day headings in Scan history keep counting while the page is open.
- NZB files with a comment or other text before the document type are accepted.
- An error that an indexer sends in place of an NZB is reported as that error in more cases.
