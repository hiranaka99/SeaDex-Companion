# The season scope: which files a season takes

## The module

`server/season-scope.ts` owns the **season scope** (see `GLOSSARY.md`): which files of a listed release a season, part or split season takes. Its interface is two functions. `scopeTitle` takes a title's library item, the catalog, Sonarr's episodes and the season layout, and gives each part of every matched season its releases as `ScopedCandidate`s (`server/types.ts`), in the order of the part's SeaDex entry and null where the part does not list one: the release as the part lists it (`release`), what the pick compares it on (`facts`: the size and episode count of the part's files, whether it holds every episode of the part, and the size of one episode) and what the part takes of it (`scope`).

`listedRelease` turns a picked target or an alternative into the release the part lists, with its files and bundled specials, keeping what the assessment added to it. Everything else is private to the module: the episode map's input, the evidence of a multi-season batch, which file of a release is a movie's, the count-based scope of season 0 and the bundled specials given out across the title. So the title assessment and the catalog audit read the season scope one way, and the pick never falls back on fields of the release. The file-name reading the catalog needs (`labelledEpisodes`) lives in the episode map.

## Catalog entries

The catalog (`seadexBest`, `server/catalog.ts`) describes a SeaDex entry as SeaDex does, a list of releases (`SeaDexEntry.releases`) with no seasons: one release per torrent with every file SeaDex lists for it, at the whole release's size and file count, and the complementary uploads of one group on one tracker merged into one release once per entry (`mergeComplementaryCandidates`), when no episode, as their file names give it with its season label (`labelledEpisodes`, every episode of a file that holds several), is in two of them. Uploads whose episodes cannot be read stay separate. An entry is merged the first time its releases are read, once, so the entries no library title reads are never merged, and the file names of a group's only upload on a tracker are never read.

`releases` is an enumerable getter until that first read, which replaces it with the merged list: anything that reads every property of an entry (`JSON.stringify`, a spread, `structuredClone`) merges it as a read does. The scan finds the catalog's private trackers with `privateTrackers`, which reads an entry's uploads unmerged unless one group's uploads on one tracker are some public and some not, as a merged release is public when any of its uploads is. An entry SeaDex lists no torrent for keeps an empty list.

## What the pick compares

The candidates of every part are its entry's whole release list: the episode map narrows a regular Sonarr season's ([episode-map.md](episode-map.md)), and a Radarr movie and Sonarr's season 0 list them all. The season scope lists every candidate of a season, part or split season before exclusions and the pick, with the size of one episode (`facts.episode_bytes`), which the per-episode size limit reads, and for a Sonarr season the episode map's `episode_misfit`, judged on the season the release is read in. A split season's release is listed as its own episodes, and not at all when it holds none of them; a season's or part's release is listed as the whole release, and takes its season scope once the target is picked.

For a Sonarr season every candidate carries its season scope (`scope`) before the pick, which its facts are read from: the files the part takes, their size, and the part's episodes no file lands on (`missing_episodes`); its size of one episode is the size of the part's files over the episodes they are placed on, except for a release the part takes whole or a misfit, which, like season 0's releases, use the count-based `episodeBytes`.

`pickBest` compares candidates on those facts: after filtering for eligibility, it prefers dual audio when requested (an alternative's where no eligible best release has it), then a complete release, a best flag, a public torrent and finally the preferred size of the part's files, with a smaller accepted alternative competing with the best releases when the smallest is preferred, so a whole-season batch on a part competes with part-sized uploads on the part's own files, and a release with one numbered file more than the part competes equally with one holding exactly its episodes.

A leading episode's file is placed on a special, so it neither fills nor misses an episode of the part, and a download of some of the part's episodes takes it only with the season's first one ([ADR 0003](../adr/0003-parts-settled-and-targeted-per-episode.md)). A part's **bundled specials** (see `GLOSSARY.md`) ride beside its scope (`bundled_specials`), outside the size, files and missing episodes the pick and the per-episode size limit read. A release taken whole, whose episodes cannot be read or land on none the series has, has nothing to look up: it is compared by its video file count against the part's episodes and at its full size.

## What a listed release takes

The listed rows then take their season scope (`listedRelease`): for a Sonarr season the files the episode map places on the part's own Sonarr episodes, so two parts never select the same files, and no files at all for a misfit. `withBundledSpecials` then adds the part's bundled specials: their files to the selected files (a release whose selected files are then all its files is taken whole) and their sizes to the release's size, or, for a release taken whole, which holds them already, only their names, so the release size in release details, `best_size`, the review's download size, the free-space check, the size recorded at sending and the files a Usenet copy is checked against all include them. The size of the whole release stays beside that one as `listed_size`, for the SeaDex listing.

The part pick's release rows list them as `bundled_specials`, each Sonarr special's number and title and the file, which release details name (`bundledSpecialsNote`). Ownership and verification read the library's regular episodes and the release's listed files, and missing episodes, upgrade available and wanted parts follow from them and the pick, so none of them reads a bundled special.

## Season 0

Sonarr's season 0 has no season scope to compare before the pick. Its facts are those of the release's labelled season (`labelledSeason`): the size and count of its files labelled with the season `specialsScope` reads it in, else of the whole release, so a torrent labelling one season keeps its unlabelled extras out of the count against the part's episodes and out of the size. The release is still listed whole.

Sonarr's season 0 has no regular episodes to look files up in and takes its files by count (`specialsScope`): a part takes as many episodes as it has of the first the release numbers in its most-labelled season. A release holding more episodes than the part is read after the episodes of the season's earlier parts, and a part-sized upload is taken as uploaded. The release is taken whole when it numbers fewer episodes than the part or none can be read, or when the part's files are all its files.

## Movies

A Radarr movie's facts are the size of its own file, so a torrent of six movies competes on the one.

SeaDex lists one torrent for several movies, or a movie beside a series or numbered extras, so a Radarr movie takes one file of a release that holds several videos (`movieFile`), told by the movie's AniList titles. Of its videos, those in an extras folder and creditless ones aside, `bestNamed` keeps the files whose name carries the largest share of a title's telling words. Files that fit every such title come before those that fit one of them: *The Empire of Corpses* is also in the names of its menu and PVs, while its other title, *Shisha no Teikoku*, is in the film's alone. Where the titles point at different files, as those of AniList's one entry for both *Date A Bullet* movies do, it keeps them all. A file left alone is the movie's.

A file named as bonus material (`BONUS_NAME`: a menu, a PV, a preview, an omake) is never the movie's unless one of the movie's titles has such a word. The release is then taken whole, as when no file can be told apart: such a file is only refused and never set aside to pick from the rest, since what is left could be another extra.

Of several, the movie's number decides (`movieNumber`: "Part 2", "Chapter 3", "Movie 1", "#3", a bare "3" or a Roman numeral), as the episode number its file name reads as, never that of a special. A number a title writes after "Season", "Cour", "Volume", "Special" or "Episode" is not the movie's.

A number is in doubt when the titles give two different ones, or when it is a bare number above 1 that not every title has: *Big Windup! 2: Goals* belongs to a second season, while *Broken Blade*, whose other title is *Break Blade 1*, is a first movie. A movie whose number is in doubt takes the release whole, never the file without a number, which could be the first movie or an extra.

A number the files carry in their own series title or season label (`countsSeries`, "Spice and Wolf II - 02", "Tekkaman.Blade.II.S01E02") is the series'. A movie none of whose titles gives it a number takes the only file without an episode number, when at least two numbered files stand beside it. Otherwise the movie takes the release whole, as a wrong file would download unnoticed while the whole release holds the right one. A release of one video is taken whole too, with the subtitles beside it.

## Multi-season batches

A **multi-season batch** (see `GLOSSARY.md`) numbers several of a title's seasons in one run, as "01"–"24" or `S01E01`–`S01E24` does for two Sonarr seasons of 12. Nothing in its names says where a season starts, so the episode map reads it against Sonarr's episodes of the series: its labels or count run on past a season's end into the title's other seasons whose SeaDex entries list the same source, a torrent or a private tracker's file list (`sameSource`), which the season scope hands the map as `alsoListedFor`, looking up the SeaDex entries of the season layout's other seasons.

Each season then takes the files placed on its own episodes, so 24 episodes labelled `S01` give two seasons of 12 their own twelve when both list the batch. Without another season listing it, a batch labelled past its season's end does not fit the episode order, and an unlabelled one longer than the season keeps the season's own episodes.

## Bundled specials

Any other file labelled as a special Sonarr lists (`S00E01`, also inside Thighs's `17.5 (S00E01)`) is a **bundled special** (see `GLOSSARY.md`, `labelledSpecials` in `server/season-scope.ts`); a file named only by number or by title is none, nor is a special two files are labelled as, a file in an extras folder or a creditless video. The episode map places it nowhere.

`scopeTitle` scopes every Sonarr season of the title first (`mappedSeasonScopes`), and only then gives out the bundled specials across them (`withTitleBundledSpecials`), so every season reads the same takers: the parts, of any season, whose season scope takes the source (a misfit's left out) and whose copy of the release lists the special's file. Of those, in season and part order, the first whose stretch of Sonarr's absolute numbering (`absoluteStretch` in the season layout, the first part's leading episodes included) holds the special's absolute number takes it, else the last (`bundlingPart`). A leading episode of a season taking the release is that season's own episode, never a bundled special. So a special goes with one part of one season, and always with one that takes the release: Eris (absolute 17) with Mushoku Tensei Season 1's second part, a multi-season batch's Guardian Fitz (absolute 25, Season 2's leading episode) with Season 2, and To LOVE-Ru's OVAs, should a release label them, with the season taking it.

A season whose SeaDex entry lists the release but whose episode map takes none of its files never takes one, nor does a season the library does not show, as no season is assessed for it. A part taking the release whole takes its bundled specials too: its download holds them already, and release details name them.
