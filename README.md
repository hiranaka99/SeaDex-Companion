# SeaDex Companion

SeaDex Companion compares your **Sonarr** and **Radarr** anime libraries with the best releases indexed by [SeaDex](https://seadex.moe/). See which titles need an upgrade, review your current releases season by season, and send the releases you pick to your download client.

<p align="center">
  <img width="100%" alt="SeaDex Companion library showing anime upgrade status" src="docs/screenshots/library.png" />
</p>

> [!WARNING]
> This project is built and maintained as a personal, heavily AI-assisted project. It is tested with care, but you should review its configuration and behavior before relying on it.

## Highlights

- See every season of an anime together, with clear upgrade status and the release groups you own.
- Count a season as **Best owned** when several releases together give you the best available episodes. If SeaDex covers only some episodes, the season shows **Partially on SeaDex**.
- Review which episodes need an upgrade and download just those files with qBittorrent. After import, SeaDex Companion checks for the episodes you requested.
- Check that your files are the exact release SeaDex lists, not just one by the same group.
- Choose which release to target: larger or smaller, dual audio, size limits, and groups or trackers to skip.
- Ignore an upgrade you don't want, always or until SeaDex offers something different.
- Download single releases or review a batch, over qBittorrent or Usenet through SABnzbd, with disk-space checks.
- Find private-tracker releases through Prowlarr, matched to SeaDex's file list.
- Follow downloads until Sonarr or Radarr imports them, and see why when they don't.
- Scan several Sonarr and Radarr instances on a schedule or through webhooks, limited to your anime.
- Get optional Discord notifications and Sonarr/Radarr status tags.
- Optionally unmonitor Best owned seasons in Sonarr and movies in Radarr, so they stop replacing your best releases.

The [user guide](docs/user-guide.md) explains every feature in detail.

## Quick start

The image is published on [Docker Hub](https://hub.docker.com/r/hiranaka/seadex-companion) for Linux amd64 and arm64. Create a `compose.yaml`:

```yaml
services:
  seadex-companion:
    image: hiranaka/seadex-companion:latest
    container_name: seadex-companion
    ports:
      - "127.0.0.1:8080:8080"
    volumes:
      - seadex-data:/app/data
    environment:
      - TZ=Europe/Berlin
    restart: unless-stopped

volumes:
  seadex-data:
```

Set `TZ` to your timezone, then start it:

```bash
docker compose up -d
```

Or with `docker run`:

```bash
docker run -d --name seadex-companion --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -v seadex-data:/app/data \
  hiranaka/seadex-companion:latest
```

Open [http://localhost:8080](http://localhost:8080) and create the administrator account. The `seadex-data` volume holds your settings, credentials, and library data, so keep it. Both examples only accept connections from the host computer; see [Security](#security) before opening access to other devices.

## Setup

Everything is configured in the WebUI under **Configuration**; no credentials go through Docker.

1. Add your Sonarr and/or Radarr URL and API key, and test the connection. Sonarr v3, v4, and v5 are supported.
2. Add qBittorrent or SABnzbd to download releases, and optionally Prowlarr for private-tracker releases.
3. Optionally add a Discord webhook for notifications.
4. Save and select **Scan library**. Once Sonarr or Radarr is connected, SeaDex Companion also scans every 24 hours; change or turn off automatic scans under **Configuration → Automation**.

Use addresses the container can reach: inside a container, `localhost` is the container itself. Include any reverse-proxy path in the URL, such as `http://sonarr:8989/sonarr`.

If Sonarr or Radarr also holds non-anime titles, open **Library scope** on its card to limit the scan by series type, tag, or root folder. See the [user guide](docs/user-guide.md) for release preferences, Usenet, Prowlarr, notifications, and the other settings.

### Webhooks

To scan titles as soon as they are added or imported, add a webhook connection in Sonarr and Radarr with HTTP Basic Authentication using your SeaDex Companion username and password:

- Sonarr: `https://your-seadex-host/api/webhooks/sonarr`
- Radarr: `https://your-seadex-host/api/webhooks/radarr`

Enable **On Series Add** / **On Movie Added**, **On File Import**, and **On File Upgrade**. Additional instances have their own addresses under **Configuration → Automation**. Keep a scheduled scan as well, so changed SeaDex recommendations are picked up.

### Keep Sonarr and Radarr from replacing your best releases

Sonarr keeps a season monitored after you have its best release, and Radarr a movie, and their RSS sync can replace it with a release your quality profile scores higher. Turn on **Unmonitor Best owned seasons and movies** under **Configuration → Automation** (off by default) to stop this. From the next scan on, every scan unmonitors each Sonarr season it scanned, and its episodes, when:

- the season reads **Best owned** in its release details;
- you have not ignored it or any of its cours;
- it is not the season of specials;
- it has no further cour that is only announced, with no episode count on AniList yet;
- every episode Sonarr lists for it has a file, including unaired ones.

It also unmonitors each Radarr movie it scanned that reads **Best owned** and that you have not ignored.

The series stays monitored, so new seasons are still picked up. Every change is named in the Server log. If you monitor such a season or movie again, the next scan unmonitors it again; to keep a Best owned season or movie monitored, ignore it in SeaDex Companion instead. SeaDex Companion never monitors anything again, including when you turn the setting off, and releases you send from it still import into unmonitored seasons and movies.

### Ignore upgrades you don't want

When SeaDex lists a better release you don't want, open the title's **Details**, expand the season, cour or movie, and use its ignore button:

- **Ignore until SeaDex changes** ends on its own when a scan finds a different target for it: a new best release, a replaced torrent, no target at all, another release your preferences now pick, an episode Sonarr added that only another release has, or a changed AniList match.
- **Ignore always** lasts until you choose **Restore**.

You can switch between the two or restore at any time. An ignored season or cour stays out of **Upgrade plan**, gets no Discord notification or upgrade tag, is never unmonitored, and no longer counts as an upgrade: a title reads as its other seasons do, and a title whose every season is ignored moves to the **Ignored** section, which has its own status filter. Release details still say **Upgrade available · ignored**, and you can still download one of its releases there. When an ignore until SeaDex changes ends, the season comes back as an upgrade, is announced on Discord again, and scan history says why. See the [user guide](docs/user-guide.md#ignore-an-upgrade) for details.

## Checking your library and downloads

Use **Browse** to scan title cards and open **Details** for one title. Use **Compare** to work through several titles with release details and download controls beside your selection. All three views keep your filters and current page. Reloading returns you to the view you were using.

Open a title’s **Details** and select **Add to plan** on an eligible release, or switch to **Upgrade plan** beside **Browse** and **Compare** and choose **Add all upgrades** to add everything matching your filters. The plan starts empty. Click a title to open its details, its poster to toggle all its shown upgrades, or a row to toggle one season or cour. When a release holds two cuts of an episode, such as a standard and an extended one, choose which to download on its row or in **Details**. Check **Needs attention** for release choices and unavailable sources. Your picks save automatically in this browser and survive a refresh. **Download selected** starts the batch. See [Planning upgrades](docs/user-guide.md#upgrade-plan).

SeaDex Companion uses Sonarr's scheduled air time when counting missing episodes. If only the date is available, it uses that date. A new season appears on the first scan after an episode airs or Sonarr finds an episode file.

- **SABnzbd** uses binary units for download sizes and free space. SeaDex Companion accounts for those units when showing progress and checking whether a download will fit. SABnzbd reports one speed for its whole queue, so its downloads show no speed or time left; look those up in SABnzbd.
- **AmeNZB** can find a release even when its only download link is the attached NZB. If an earlier check missed it, select **Re-check** in release details.
- **qBittorrent** downloads that you force to keep sharing appear as **Seeding**.

If another download operation is running, wait for it to finish and try again. A refusal because the app is busy leaves your review valid until it expires.

## Updating and backups

Back up the whole `seadex-data` volume before upgrading or moving hosts. Its encryption key, the hidden file `.seadex-key`, belongs with the data: without it your saved credentials cannot be read. The app then still starts and says so under **Configuration**. Put the right key file back to restore them, or enter all your passwords and API keys again.

When a new version is out, the sidebar's version label says so. Most releases can be installed from the app with **Install and restart**. Releases that change the container itself are marked **Needs a new Docker image** and must be updated on the host:

```bash
docker compose pull
docker compose up -d
```

With `docker run`, pull the new image, remove the old container, and run the install command again with the same volume. Pull new images from time to time even if you update in the app, to receive operating-system security fixes. See the [release notes](https://github.com/hiranaka99/SeaDex-Companion/releases) for changes and upgrade steps.

## Security

> [!IMPORTANT]
> SeaDex Companion is intended for a trusted home network. Do not expose port `8080` directly to the internet.

- For remote access, prefer a VPN. Behind a reverse proxy, require HTTPS and access controls, and forward `X-Forwarded-Proto: https`.
- Live updates, such as scan progress appearing as it happens, use one long-lived connection to `/api/events`. Most reverse proxies (Nginx, Traefik, Caddy, Cloudflare) pass it through with no change. If yours holds responses back and ignores the `X-Accel-Buffering: no` header the app sends, turn response buffering off for `/api/events` (in Nginx, `proxy_buffering off;`), and keep its idle timeout above 30 seconds. When live updates can't get through, or stall for more than about 30 seconds, the app checks the status on its own schedule instead and keeps trying to reconnect, so nothing stops working; updates only arrive a little later.
- Use a unique administrator password and keep the container and host patched.
- Do not give untrusted users administrator access: integration URLs can reach private services on the application's network.
- Keep the `seadex-data` volume and its backups private. They hold your credentials and Usenet indexer data.
- SeaDex Companion only changes Sonarr and Radarr when you enable status tags or unmonitoring Best owned seasons and movies, and then only those tags and the monitoring of those seasons, their episodes and those movies.

## Anonymous usage data

To show how many people use SeaDex Companion and which features matter to them, the app sends a small anonymous report once a day. It is on by default, including after upgrading. To turn it off, open **Configuration → General** and switch off **Send anonymous usage data**, or set `DO_NOT_TRACK=1` in the container's environment, which turns it off whatever the setting says:

```yaml
    environment:
      - DO_NOT_TRACK=1
```

Each report contains:

- A random ID created for this install. It isn't derived from your hardware or accounts, and it's deleted when you turn reports off.
- The app and image versions, whether it runs from the Docker image, the CPU architecture, the operating system and the Node.js major version.
- How many titles your library has, as a range such as `200-499`.
- How many Sonarr and Radarr instances are connected, the download method, and the tracker mode.
- Whether qBittorrent, SABnzbd, Prowlarr, Discord notifications, the scan schedule, status tags and unmonitoring Best owned releases are set up or turned on.

Reports never include addresses, user names, API keys, passwords, webhook URLs, or titles. Your IP address isn't stored with them either. The first report goes out 10 minutes after the app starts, then at most once a day, and each one is noted in the server log. Reports from an install that stops sending them are deleted after 400 days.

## Support and license

- Report defects through [GitHub Issues](https://github.com/hiranaka99/SeaDex-Companion/issues).
- Licensed under the [MIT License](LICENSE).

## Screenshots

<img width="100%" alt="Compare view showing the seasons of one anime beside the releases SeaDex lists for the selected season" src="docs/screenshots/compare.png" />

<img width="49%" alt="Anime details showing current files and recommended SeaDex releases" src="docs/screenshots/release-details.png" /> <img width="49%" alt="Upgrade plan showing selected releases, download size and remaining disk space" src="docs/screenshots/bulk-download-review.png" />
