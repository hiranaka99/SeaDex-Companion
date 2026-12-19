# Scan, server, and delivery performance

Measured on 2026-11-26 on Windows with Node.js 26.13, comparing the build before and after the changes
below with the same script. The fixture is a library of 1,000 series (1,500 seasons, 60% listed on SeaDex),
sized from a live SeaDex catalog page: about 3 torrents per entry, 17 files per torrent, and 72-character
file names. These are single-run local measurements, not field data.

| Measurement | Before | After |
| --- | ---: | ---: |
| Daily scan, the app's own work (AniList answered instantly) | 18.7 s | 0.76 s |
| AniList cache writes during that scan | 1,060 | 1 |
| Bytes written to `anilist_cache.json` during that scan | 3.50 GB | 2.3 MB |
| AniList metadata requests during that scan | 60 | 30 |
| Waiting between those requests at the 2.1-second pacing | 124 s | 61 s |
| Rescan with all metadata cached | 1.37 s | 0.36 s |
| Loading 300 series from Sonarr at 25 ms per request | 9.5 s | 2.5 s |
| `GET /api/results`, bytes sent | 9.57 MB | 475 kB |
| `GET /api/results`, time on the same machine | 30 ms | 69 ms |
| First page load, bytes sent | 1,048 kB | 377 kB |
| Script needed before the library shows, bytes sent | 603 kB | 119 kB |
| Script needed before the library shows, uncompressed | 603 kB | 497 kB |
| Reload with a warm browser cache, bytes sent | 349 kB | 0 (three 304 answers) |
| `loadConfig()` | 2.2 ms | 0.08 ms |
| `loadResultSettings()` on an unchanged results file | 16 ms | 0.02 ms |

The daily scan is the first scan after the 24-hour metadata lifetime has passed. Its figures exclude network
time: AniList requests are answered at once, and the pacing wait is derived from the request count. The Sonarr
figure uses a local stand-in that answers every request after 25 ms; a real Sonarr answers at its own speed.

Compressing the results costs about 40 ms on the server, off the main thread, which is why the request is
slower when the browser and the server share a machine. The smaller body is faster on any connection below
roughly 1.9 Gbit/s. The first page load still contains the 184 kB favicon, which is sent as it is.

Changes:

- A scan matches results to the previous scan through one index instead of rebuilding it for every result.
- The AniList cache is written at most every 30 seconds and when a scan ends, without pretty-printing.
- AniList metadata is requested 50 entries at a time, the most AniList returns per page.
- Sonarr episodes and episode files are requested for four series at a time.
- JSON answers of 1 KiB or more and text assets, including the TTF font, are sent with Brotli or gzip.
- Files that keep their name across versions carry an `ETag` and `Cache-Control: no-cache`.
- The History, Configuration, and Log pages are separate chunks, fetched right after the app starts.
- While a scan runs, the browser reloads the results at most every 10 seconds instead of after every title.
- Status, download-progress, and log polling stop while the tab is hidden.
- The download store keeps its snapshot when an answer repeats, so cards render only when a download changed.
- The configuration and the result settings are read once per file version.

Not measured: the effect of the polling changes in a browser. Removed download records stay in the ledger
as an audit trail, so they were not pruned.

Verification: `npm test` (552 tests) and `npm run test:browser` pass. `npm run test:docker` was not run.

## Slim library results

Measured on 2026-12-07 on Windows with Node.js 26.14 and headless Microsoft Edge 158.0.4370.61, comparing the
library results before and after `GET /api/results` began sending the slim view (`LibraryResult`) with the same
script. The fixture follows the one above: 1,000 series, 1,500 seasons (500 series with two seasons), 60% of seasons
listed on SeaDex with three releases each (2,700 releases), 17 files per torrent with 72-character names, one in ten
releases on a private tracker, and three search titles per season. Each two-season series lists one batch of both
seasons, which each season scopes to its own eight episodes; every other release is taken whole. "Before" is the
view the browser read until then: every release with its complete torrent and private-source file lists and their
file summaries. These are single-run local measurements, not field data.

| Measurement | Before | After |
| --- | ---: | ---: |
| `GET /api/results`, raw JSON | 7,348 kB | 2,920 kB |
| `GET /api/results`, Brotli at the fast setting (quality 2) | 700 kB | 209 kB |
| Parsing the body in Edge (`JSON.parse`, median of 15 after 3 warm-ups, three page loads) | 5.7–8.2 ms | 2.5–2.7 ms |
| Parsing the body in Node.js (`JSON.parse`, median of 15) | 6.9 ms | 3.2 ms |
| Serializing the results on the server (`JSON.stringify`, median of 9) | 5.6 ms | 2.3 ms |
| Compressing the body (Brotli quality 2, median of 9) | 15.3 ms | 4.5 ms |

The server serializes and compresses the results once per results revision, so the last two rows are paid once
after each scan or library change, not per request. What remains is mostly the torrent summaries with the scoped batches'
season-scope files (806 kB) and those batches' selected files (376 kB), then each season's part records (236 kB) and
the releases' and seasons' own fields. A library whose releases are mostly
taken whole sends correspondingly less.

This "before" is not the 9.57 MB measured above, and the two tables should not be compared with each other. The
script behind the first table is not in the repository, so this fixture was rebuilt from that table's description,
which leaves open how many torrents each release lists, how many files a batch has, and how large the other fields
are, and its choices there give a smaller body. The
compressed figures differ further because the server's fast Brotli setting was quality 4 when the first table was
measured and is quality 2 now. Within this table both columns come from the same fixture and the same script.

The raw body shrinks by 60%, below the 70–85% the spec estimated. That estimate counted every per-torrent file list
as removable, as for a library whose releases are taken whole. Here the 1,000 seasons of the two-season series each
scope a shared batch, and the library results keep those season-scope files (806 kB) and the selected files that
release identity needs (376 kB). Without those 1,182 kB the body would be about 1,740 kB, 76% smaller than before,
within the estimate. The file summaries that replace the lists add a little, and the smaller baseline leaves the
fields that stay (part records, the releases' and seasons' own fields) a larger share of what remains. Release details now fetch the complete file lists of one title from
`GET /api/titles/:libraryKey/files` when they open; that answer is a few kilobytes per title.

Changes:

- `GET /api/results` leaves out `search_titles` and every complete file list. Each listed torrent and private source
  keeps its hash or identity, its tracker page, its whole byte total and its file count, and only the names and sizes
  of the files of the release's season scope; a release taken whole names none of its files. A release of a result
  saved before results named their library title, or one whose file lists share a path, keeps every file named.
- The server keeps the full results in memory and on disk for download review, acceptance, Usenet checks, Prowlarr
  searching and scan comparison.

Verification: `npm test` (1,542 tests), `npm run typecheck`, `npm run lint` and `npm run test:browser` pass.

## Large library rescans

Measured on 2026-12-19 on Windows with Node.js 26.15.1 against commit `36fecb8`. The two local scans below use
the scan service with instant replies for Sonarr, SeaDex and AniList. They include assessment, comparison, and
writing results and history to a temporary directory. They exclude external writes, notifications and Usenet
prefetch. Network waits will reduce the relative improvement in a live scan.

| Work measured | Before | After |
| --- | ---: | ---: |
| Rescan 1,000 titles, no ignores | 641 ms | 578 ms |
| Rescan 3,000 titles, 1,000 ignored until targets change | 2,255 ms | 1,720 ms |
| Check those 1,000 rules for changed targets alone | 136.51 ms | 4.60 ms |
| Read the 75,247 distinct file names in the catalog audit with `episodeFromFilename` | 776 ms | 186 ms |

The scans are medians of five rescans after one initial scan. Each title has one season of 17 episodes.
Three in five titles list three releases of 17 files each. The larger library keeps the targets of the
first 1,000 listed seasons ignored across rescans. Both builds returned identical results for each library.
The last two rows are separate measurements, each the median of seven runs. The file names were read in
catalog order after one warm-up, alternating which build ran first. Every reading matched.

The two file name caches keep the same 25,000-entry limit. Linking entries in order of last use lets them
evict the oldest directly. The rule check groups temporary ignores by library key once per scan, avoiding
a pass over all the rules for each title.

## Scans after the AniList cache expires

Measured on 2026-12-19 with Node.js 26.15.1 on Windows against commit `36fecb8`.
Each run used a fresh process and the same saved results. Timing started at scan admission and included
writing results and history. The synthetic library had 110 Sonarr titles,
27 Radarr titles, 228 season results, and saved title matches. External reads used simulated delays.
Notifications, writes to external services and Usenet prefetch were disabled.

| Scan | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| Expired metadata, 322 known IDs | 32.92 s | 3.26 s | 10.1× |
| Metadata expires while the catalog loads | 32.98 s | 3.91 s | 8.4× |
| Expired metadata, 4 s catalog load | 34.05 s | 4.20 s | 8.1× |
| Expired metadata, 3 s library load | 32.95 s | 3.92 s | 8.4× |
| Shorter chains, 275 known IDs | 13.98 s | 3.23 s | 4.3× |
| All metadata fresh | 3.25 s | 3.24 s | 1.0× |

The first row gives the median of three runs per build. Each other row is one run per build. Ratios
use unrounded times. The catalog took 3 seconds and the library took 0.5 seconds unless indicated.
AniList took 200 ms plus 75 ms for each additional page in a request. The transport used its real
clock and pacing. Local tests ran alongside some replays, so small timing differences may reflect
machine load. Every pair fetched the same IDs exactly once on refresh, fetched none with fresh
metadata, and produced identical result JSON.

The main fixture had 275 IDs from the saved seasons and manual matches, plus 47 intermediate entries
spread over nine levels of sequel links. Loading the first six pages and then following those links took
15 requests, with 14 intervals of 2.1 seconds between starts. The scan now uses the old links to request
all seven pages together while the catalog loads. It follows the refreshed links when resolving seasons.
The short-chain control omits the 47 intermediate entries.

In the second row, the library arrived after 0.5 seconds and the cached metadata expired one second
into the three-second catalog load. The scan checked again when the catalog arrived and fetched all
322 IDs in one request before resolving titles. The request took place after the catalog load, which
explains the extra time compared with the first row.

Eight separate checks with a simulated clock split the 322 IDs between those already expired
and those expiring during loading. Between 1 and 321 IDs were already expired. Each scan made two
requests, fetched each ID once and returned the same 228 results. The second request still waits
for any pacing time left from the first.

The grouped request still costs seven quota units. A subsequent paced request, such as a newly discovered
sequel, must wait until 14.7 seconds after the group started. More than 500 missing IDs need multiple
requests, and initial title searches still run individually. Live timing depends on the library, the
upstream services and the available quota.

## Repeat scans, library edits and background work

Measured locally on 2026-12-19 on Windows with Node.js 26.15.1 against `b857f46`. That build
already includes the AniList batching measured above. The times here are milliseconds. Each row
measures a separate operation and some operations overlap, so the savings cannot be added.

| Work measured | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| Rescan 1,000 titles, cached metadata | 732.87 | 486.78 | 1.51× |
| Resolve torrent hashes for 1,779 whole releases | 13.454 | 0.749 | 17.96× |
| Project the library response after a one-season edit | 12.164 | 0.082 | 148.34× |
| Regroup cards and compute title totals after one edit | 3.644 | 0.207 | 17.60× |
| Insert 600 failed observations into a full 20,000-record cache | 446.29 | 2.07 | 215.18× |
| Validate and read 24 NZB files with 72,000 segments in total | 362.23 | 186.99 | 1.94× |
| Unmonitor 12 distinct series against a simulated Sonarr | 402.98 | 94.32 | 4.27× |
| Warm Brotli and gzip copies of the same frontend build | 657.61 | 18.43 | 35.68× |
| Audit the cached catalog, including printing missing episodes | 6,792.52 | 3,752.40 | 1.81× |

The [runtime benchmark](development.md#measuring-runtime-performance) uses one season of 17 episodes
per title, 600 listed titles with three releases each and 30,600 file names. It includes local scan
comparison, results and history writes. SeaDex, Sonarr and AniList data are in memory. Speedups on
installations that spend most of a scan waiting for those services will be smaller.

The machine's load varied substantially. In three separate processes per build the medians of five
rescans ranged from 445 to 1,533 ms before and 258 to 1,015 ms after. For the scan row we therefore
loaded both builds in one process with separate temporary data directories and alternated which ran
first in each pair. After two warm-up pairs the table gives the median of 14 rescans per build.
The updated build took less time in all 14 pairs. Median process CPU time fell from 742 to 492 ms.
A second run with `--compare-scans` while the browser checks ran gave 578.40 ms before and
373.81 ms after, a 35% reduction. Both builds produced the same result JSON in each run.

For the other rows the table gives the median of the three process measurements. Each process
reported the median of five runs after a warm-up, except for the audit which ran once per process
in a separate Node invocation without build time. The scan, projected results, cards, upgrade totals
and hashes produced the same digest in all six runs. One edit kept 999 of 1,000 card objects, up
from zero. The library rows exclude network time, JSON serialization and browser painting.
The cache fixture excludes journal writes. The NZB uses plain segment lists, with the original XML
validation still enabled. Sonarr requests each wait on a 10 ms timer subject to Windows timer
resolution. All 12 series still received a fresh read and a write.

The 19 compressible assets used 204,407 bytes with Brotli quality 11 and 222,106 bytes with quality 6
(8.7% more). Every compressed file decompressed to its original bytes. Warm-up runs in the background,
so its duration does not measure time to first paint. The larger file name cache also trades memory
for fewer repeated reads. It holds up to 80,000 names and the second cache holds up to 25,000
distinct series titles.

The catalog audit covered 1,561 TVDB series, 2,304 seasons and 6,241 releases. Its listing and
`--show missing` output were byte-identical across builds, with zero listing-rule violations.
