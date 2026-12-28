# SeaDex Companion 3.8.1

This release fixes about 100 bugs found in a review of the whole app. The main ones affected downloads, season matching, imports, scans and Discord messages.

## Before you update

**This release needs a new Docker image.** It can't be installed with **Install and restart**. Back up your data volume and encryption key, then pull the image and recreate the container with the same volume:

```bash
docker compose pull
docker compose up -d
```

> [!WARNING]
> **Running a version older than 3.5.1?** Install [3.7.0](https://github.com/hiranaka99/SeaDex-Companion/releases/tag/v3.7.0) first. Use `hiranaka/seadex-companion:3.7.0` with your existing volume, sign in once and let a full scan finish. If you skip this step, you may lose settings, credentials and download history.

- **Run a full scan after updating.** Seasons and movies are matched to files more precisely, so the library says its settings changed until then. That first scan adds nothing to **Unseen changes**.
- **Scripts that call the API** must now send `Content-Type: application/json` with every change. Sonarr and Radarr webhooks work as before.

## Downloads

- A restart while a torrent is being sent no longer makes qBittorrent download every file. The app finishes choosing your episodes when it is back.
- A movie release downloads only the movie, without the subtitles, fonts and commentary files beside it. An NZB is always fetched whole, so Usenet asks you to confirm the extra files.
- With a full disk, download progress keeps showing, and you can still cancel or remove downloads to free space.
- A send that SABnzbd refused now fails with the reason and can be repeated at once.
- **Upgrade plan** asks you to confirm when TV and movie downloads together don't fit on one disk.
- A download sent to a qBittorrent or SABnzbd address you no longer use offers **Stop tracking**. The release can then be sent again.
- You can send an NZB you chose yourself for a private release that covers several seasons, with **Download this NZB as the whole release**.
- **All torrents** in **Upgrade plan** leaves releases that only Usenet can fetch on Usenet instead of skipping them.

## Usenet searches

- A release reads **not checked yet** instead of not found when an indexer was left out, for example because of its daily limit. One paused indexer no longer holds up the others.
- For a release made of several torrents, **Upgrade plan** also searches for the ones still missing an NZB.
- A send during an indexer's pause is refused at once, with the time to try again. An NZB the indexer has removed is no longer offered.
- Pressing **Re-check** no longer makes the app wait longer before its own next check.

## Seasons and file names

- A season still airing is matched to its own AniList entry from the first episode. The Seven Deadly Sins Season 2 was matched to the 2016 special until more episodes were out.
- .hack Seasons 2 and 3 show the right series. They were swapped.
- Two titles on one AniList entry, such as the two *Date A Bullet* movies, no longer mix up their status, downloads and Discord messages.
- More file names are read correctly: `S01E01-02` as two episodes, `WHITE ALBUM 2 [05]` as episode 5, and `S01 E01`, `05V2` and "Second Season".
- Quality is read from names with `1920x1080` or `1280x720`.

## Imports

- The app says **Not imported** only after a scan has really read the title. An import that worked is no longer reported as failed because SeaDex or Sonarr was down.
- An older release you already had from the same group no longer counts as the import of a new one.
- Sonarr 3 is recognized again. **Test connection** also fails when you enter Radarr's address for Sonarr, or the reverse.

## Scans and Discord

- When a scan started by Sonarr or Radarr fails, its titles stay queued and are tried again every 5 minutes.
- Large batches of Discord messages arrive in full, and a restart no longer repeats the ones already sent. A lost best release is announced later if Discord could not be reached.
- Correcting a match by hand is no longer reported as a SeaDex change.
- An **Ignore until SeaDex changes** ends when a private release gets a new version.
- Scan times are right on servers without a `TZ` setting, and Scan history counts titles instead of seasons.

## Library and Configuration

- Clicking a title in Scan history always opens it, and **Details** stay open until you close them.
- Saving Configuration sends only what you changed, so a page left open on another device no longer restores old addresses or removes an instance.
- Buttons, menus and filters have a more consistent look, work better with the keyboard, and stay readable with enlarged text on phones.
- Renaming a status tag now explains that titles keep the old tag, and how to remove it first.

## Running the app

- The container starts on storage that refuses a change of file owner, such as some network shares, and says so in its log. User ID 1000 must be able to read and write the data folder.
- An unusable value in `config.json` no longer stops the app. **Configuration** names the setting instead.
- You can sign in over HTTP after using HTTPS at the same host name.
- Webhooks that still send an old password no longer block you from signing in. After you change your password, enter the new one in Sonarr and Radarr too.
- Addresses that contain a secret are no longer repeated in the Server log or in error messages.

The image is available as `hiranaka/seadex-companion:3.8.1`, `:3.8` and `:latest` for Linux amd64 and arm64.

**All changes:** https://github.com/hiranaka99/SeaDex-Companion/compare/v3.8.0...v3.8.1
