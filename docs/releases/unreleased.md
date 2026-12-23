# SeaDex Companion (next release)

## Fixed

- **New installs scan automatically.** Automatic scans are meant to run every 24 hours by default, but a new install started with them off, and saving your first settings kept them off. They are now on, counted from when you connect Sonarr or Radarr.
- **No automatic scans without a library.** Automatic scans wait until Sonarr or Radarr is connected. If you disconnect both, your schedule is kept and starts again when you reconnect one.
- **Switching automatic scans on for the first time** no longer shows an interval of 0 hours and 0 minutes with an error.

## Updating

- **Check that automatic scans are on.** If you never opened **Configuration → Automation**, your automatic scans may be off without you having chosen it. The app can't tell this from a choice, so updating leaves the setting as it is. Turn on **Automatic scans** there to be told when SeaDex recommends a better release.
