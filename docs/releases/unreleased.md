# SeaDex Companion 3.9.0

You can now find the upgrades that free up the most disk space. Open **Source & sort** in the library, choose **Size change**, then use the arrow to put the largest savings first.

## Library

- **Size change** keeps increases and savings at opposite ends of the list. With the largest increases first, you’ll see +51 GB, +49 GB, 0, then −50 GB. Unknown changes come last in either direction.
- The arrow also switches **Title** between A–Z and Z–A and **Latest release change** between newest and oldest first. Bookmarks remember your choice. **Unseen changes** still shows the newest changes first while it’s on.
- If the replacement size is unknown, the title and library total now show an unknown size change. Previously, replacing 50 GB of files could look like a 50 GB saving.

## Before you update

Back up your data volume and encryption key. On 3.8.1, choose **Install and restart** in the app. If you’re upgrading from an earlier version, check the [3.8.1 upgrade notes](https://github.com/hiranaka99/SeaDex-Companion/releases/tag/v3.8.1) for the Docker update and full scan steps.

> [!WARNING]
> **Running a version older than 3.5.1?** Install [3.7.0](https://github.com/hiranaka99/SeaDex-Companion/releases/tag/v3.7.0) first. Use `hiranaka/seadex-companion:3.7.0` with your existing volume, sign in once and let a full scan finish. If you skip this step, you may lose settings, credentials and download history.

The Docker image is available as `hiranaka/seadex-companion:3.9.0`, `:3.9` and `:latest` for Linux amd64 and arm64.

The new **Sponsor** button on GitHub links to [Hiranaka’s Ko-fi page](https://ko-fi.com/hiranaka).

[All changes from 3.8.1 to 3.9.0](https://github.com/hiranaka99/SeaDex-Companion/compare/v3.8.1...v3.9.0)
