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
