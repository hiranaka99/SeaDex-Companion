# PROTOTYPE: mapping release files onto Sonarr's episodes

Throwaway code that answers one question. Nothing in the app imports it, and it is not to be merged.

## The question

Today the season scope cuts a release into seasons and cours by counting: AniList gives each entry an episode count, and a batch is sliced at the sums. Could each file be looked up in Sonarr's own episode list instead (season, episode and absolute number), with AniList asked only which SeaDex entry belongs to which Sonarr season?

## What is here

- `episode-map.js`: the mapping itself, a pure module. `mapRelease(files, index, anchor, parse)` places each file on a Sonarr episode and says which files the entry's episodes take. This is the part worth lifting if the idea is adopted.
- `build.mjs`: runs the real library through today's `assessSeason` and through `mapRelease`, and writes `report.html`.
- `page.html`: the report's shell. `report.html` is one self-contained file: open it by double-click.

## Running it

```sh
npm run build:server
node prototypes/sonarr-episode-map/build.mjs
```

It reads `data/`, which is not committed:

- `sonarr-series.json`: Sonarr's `/api/v3/series`.
- `sonarr-episodes.json`: every series' `/api/v3/episode?seriesId=…`, reduced to `seriesId`, `season`, `episode`, `absolute`, `airDate`, `hasFile`.
- `app-anilist_cache.json` and `app-user_rules.json`: the app's `anilist_cache.json` and `user_rules.json`.
- `catalog.json`: SeaDex's `entries` collection with `expand=trs`, as `{ items }`.
- `anime-list-full.json`: Fribb/anime-lists, for the side question of which entry is which season. Optional.
