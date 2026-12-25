# Usage reports

`shared/usage-report.ts` defines the anonymous usage report: its fields, the rule each value follows (`parseUsageReport`, which refuses any other field), and the bands a library size and a platform are reported in. The server builds reports with it. The usage Worker, in its own repository ([hiranaka99/usage-stats](https://github.com/hiranaka99/usage-stats)), restates the same rules in its SeaDex Companion entry, so a change here has to be made there too and deployed before a release sends it (`docs/development.md`, Usage statistics).

A report carries a random install ID, versions, platform, a library-size band (the titles of the last finished scan, counted as the library counts its cards: `committedTitleCount`, not the per-season results count), instance counts and whether each integration or feature is on; never an address, name, key, title or exact count.

`server/usage-report.ts` sends it. `startUsageReports`, started by `main` in `server/index.ts` and stopped at shutdown, checks 10 minutes after startup and then hourly; `makeServer` and the tests start nothing. A check (`reportUsage`) sends nothing while `send_usage_data` is off, `DO_NOT_TRACK` is set (to anything but `0` or `false`) or `USAGE_REPORT_URL` is empty, and then deletes `DATA_DIR/usage_report.json`. Saving the settings with `send_usage_data` off deletes it at once (`saveSettings`), and a report under way at that moment does not write it back, so a report turned on again comes from a new ID.

It also sends nothing while the saved credentials cannot be read or one in use is still to be entered again after its key was lost ([saved-data.md](saved-data.md#settings-and-credentials)), since every service would count as off.

Otherwise it makes that file (mode `0600`) with a new random UUID if it has none, and posts the report when the Worker has accepted none in the last 24 hours, without following redirects. Only an accepted report (any 2xx) records `last_report`, so a failed one is tried again an hour later; the first failure is logged once until a report gets through, and each accepted report is logged.

The usage Worker takes reports at `POST /v1/reports` (SeaDex Companion's address since the first release) and `POST /v1/seadex-companion/reports`, stores no IP address, keeps an install's days for 400 days after it was last seen, and shows the numbers on a dashboard behind Cloudflare Access. How it is built is in its own repository.
