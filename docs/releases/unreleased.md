# SeaDex Companion 3.9.1

This patch fixes missed Discord notifications, preserves separate ignores for Cour 1 and makes **Scan history** clearer about why an ignore ended.

## Ignored upgrades

- If **Ignore until SeaDex changes** ends because a season or its AniList match disappears, Discord announces the upgrade when it returns. If you ignored only Cour 1, Discord remembers that it already announced Cour 2.
- Changing or restoring a whole season’s ignore now keeps **Ignore always** for Cour 1, even when the season temporarily appears as a single part. If Cour 1 is still ignored after you restore the season, the app tells you. Choose **Restore** again to lift that separate ignore.

## Scan history

- If you change your download preferences and rescan one title, a later torrent replacement for that title is now reported as **its target changed**. This also applies when a partial scan reached the title.
- If your new preferences rule out every release, history says **your release preferences changed**. It no longer says another release was picked.
- If you correct a season’s AniList match and the original entry becomes Cour 2, history now says **its AniList match changed**.

## Before you update

Back up your data volume and encryption key. On 3.9.0 or 3.8.1, choose **Install and restart** in the app. If you’re upgrading from an earlier version, check the [3.8.1 upgrade notes](https://github.com/hiranaka99/SeaDex-Companion/releases/tag/v3.8.1) for the Docker update and full scan steps.

> [!WARNING]
> **Running a version older than 3.5.1?** Install [3.7.0](https://github.com/hiranaka99/SeaDex-Companion/releases/tag/v3.7.0) first. Use `hiranaka/seadex-companion:3.7.0` with your existing volume, sign in once and let a full scan finish. If you skip this step, you may lose settings, credentials and download history.

The Docker image is available as `hiranaka/seadex-companion:3.9.1`, `:3.9` and `:latest` for Linux amd64 and arm64.

[All changes from 3.9.0 to 3.9.1](https://github.com/hiranaka99/SeaDex-Companion/compare/v3.9.0...v3.9.1)
