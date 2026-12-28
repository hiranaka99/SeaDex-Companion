# The episode map and how file names are read

## What it decides

`server/episode-map.ts`, the **episode map**, is the look-up that decides the season scope of Sonarr seasons, and whether a release fits the episode order; a Radarr movie's file is told by the movie's titles ([season-scope.md](season-scope.md)). The assessment lists each release of a part's entry that the map places on the part's episodes, with the episode map's misfit and its season scope, picks the target by that scope, then gives each listed release the files its season scope takes; a split season's release is listed as its own episodes already.

The candidates of a regular Sonarr season's part are every release of its SeaDex entry, whatever seasons their files label. A part does not list a release the map places files of when none is on the part's own episodes, so a cour-sized upload both cours list is listed for its own cour alone, and a release of another season's episodes is not listed for this one. A part whose entry lists releases, none of which it lists, reports no release candidates.

A release whose video files are all `S00` specials, files in extras folders or creditless openings and endings (`holdsOnlySpecials`) is listed for no regular season. The exception is a part that is all leading episodes, with no regular episode of its own, when one of the release's labels is one of them. Such a part is left only where the title's first entry is that special, or a manual season match names it (UnHoly's `S00E02` for a match of Gatchaman Crowds' Season 2 to its episode 0 and its own entry).

`mappedSeasonScopes` (`server/season-scope.ts`) gets each part's anchor from the season layout (the Sonarr episodes the part holds, the season's leading specials for the first part, and for a share of a split season the place of the first split season's first episode), the part's titles, AniList's count for its entry (0 where AniList gives none, as while it airs) and its candidates, and maps each source the season's parts list once, against the episodes of every part that lists it, so a release numbers its episodes one way for all of them and each part takes the files placed on its own episodes.

The evidence `alsoListedFor` is the title's other Sonarr seasons whose entry in the season layout (`otherSeasons`) has a SeaDex entry listing the same source, and a split season's other split seasons, each with the titles of its entry. A release listed for several Sonarr seasons is mapped once per season, since each season reads it against its own episodes and series titles.

`mapEpisodes` takes a release's files, the series' `SonarrEpisode` list and an `EpisodeAnchor`, the only thing said about AniList: the Sonarr season, the episodes of it the entry covers, for a split season that starts in an earlier Sonarr season `entryStart`, the place of the entry's first episode among the series' regular episodes, and for the first part of a season with leading episodes `leading`, the specials Sonarr files them as. It returns the Sonarr episode each file is and the files the anchor's episodes take.

## How a release numbers its episodes

A release numbers its episodes one way throughout. `numberings` lists the ways the map tries, and `mapEpisodes` how it picks one. Most rules below were forced by a real release.

A label past its season's end can be Sonarr's absolute number (`absoluteUnderLabel`): hchcsen labels the second season of Gundam Build Divers Re:RISE, 13 episodes after one of 13, `S02E14`–`S02E26`. The release's other labels are then absolute too, so Headpatter's `S02E01`–`S02E26`, which both seasons list, gives each season its own half.

Two readings of that kind are refused. `S02E01`–`S02E24` for a season of 12 is not absolute where Season 1 does not list the release or the release also holds `S01` files: its second half is Season 3. `S02E01`–`S02E36` for a season of 24 after one of 12 never is: read as absolute, `S02E13`–`S02E24` would be the season's episodes 1–12, while Sonarr imports them as the 13–24 they name.

A split season's share is never counted from its own start, which would read the start of a whole-series encode as its episodes. Nor is it counted from the entry's start when every label of the release names an episode Sonarr has in one of the split seasons, which would read an upload of Season 2 alone as the first episodes of Season 1. While AniList gives an entry no count, nothing says it is split (One Piece), so a release labelled as a later season Sonarr has is not counted from the start of this one either.

A release can cut a season where Sonarr does not (`seasonRuns`): Baki's one season of 26 is `S01E01`–`S01E13` and `S02E01`–`S02E13`, and Jormungand's two parts carry two series names. Series named like another season that lists the release are left out first, as a batch can hold every season of the title. Such stretches are laid end to end only when together they hold exactly the season's episodes, as OVAs and other series count from 1 too.

An unlabelled count can go on from the season before: Commie numbers SAC_2045's second season 13–24, and Sonarr files it as Season 4 of a longer series. Where the season before does not list the release, the count must fill the part's episodes exactly.

Where the seasons right before do list the release, the count starts at the first of them, so a batch 01–24 of Seasons 3 and 4 gives Season 4 its 13–24. The batch may lack an episode: 01–23 gives Season 4 its 13–23 and not 01–12. It must hold number 1, because 13–35 of Seasons 2 and 3 with 12 episodes each is Sonarr's own absolute numbering short of its last episode, and counted from Season 2 it would fill Season 3 with Season 2's files. A batch that lacks its first number cannot be told from such a release, so the later season does not list it, or keeps only what Sonarr's numbering gives.

Of two ways that place as much, the one with fewer files in seasons that do not list the release is right. That tells a batch 01–48 of Seasons 2 and 3, after a first season of 10, from Sonarr's absolute 11–58: read as Sonarr's, its first ten files would be Season 1's.

TVDB gives some specials an absolute number among the regular episodes. Kuroko's Basketball Season 3 starts at absolute 53 while SEV numbers its first episode 51, so the map also counts through the regular episodes. A release may as well follow TVDB and number the special (Spice and Wolf's 07), so this way wins only by covering more of the part's episodes. It goes first for a release that files the special as a half at its place, as Drag's Durarara!! has 12.5 for the one Sonarr numbers 13.

Nothing in a release says whether it counts such a special in the middle of the season or files it at the end. Read as Sonarr numbers them, NH's Brave Witches 01–13 lacks episode 8 and takes the special it numbers 13 as the finale, while Spice and Wolf's and Kamichu!'s files do count their specials in place. Another upload of the entry tells them apart: one that holds exactly as many videos as the part has episodes, all of them byte for byte files of this release (`partUploads` in `server/season-scope.ts`), as a private copy without the specials does. Without such an upload Sonarr's numbering stands.

`alsoListedFor` is the only evidence that labels or counts run past a season's end into another season, as a **multi-season batch** does. `S01E01`–`S01E24` for two seasons of 12 needs the other season's listing. A label that runs on never takes an episode another file labels outright: Hi Score Girl's OVAs labelled `S01E13`–`S01E15` are no episodes of a season the release labels `S02E01`–`S02E09`.

## Which file an episode takes

Where files of several series land on one Sonarr episode, only the series named most like the part's titles keeps its files ([Multi-series releases](#multi-series-releases)). Of several files of one series, the episode takes one (`fileOfEach`), by version and then by name, the plain file before a variant ("13 (Extended)"). A number that may belong to the title loses to one a dash sets apart: "Infinite Stratos 2 - OVA" reads as episode 2 of Infinite Stratos and must not replace "Infinite Stratos - 02".

A **split episode** (see `GLOSSARY.md`) takes every piece of it (`splitEpisodes`): "15 Part 1" and "15 Part 2" of Kare Kano, or "09a" and "09b". A release that also holds the episode whole, in the same cut, takes that file alone, so a bonus "05b - Picnic" never replaces "05 - A Long Title". A lone "Part 1" is an episode like any other, as an episode's title can be "Part 1".

A release can also cut an episode in several files without a word in their names. TVDB's first episode of Monogatari's Season 4 is "Ougi Formula - Parts 1 & 2", and MTBB and smol number its halves 1 and 2, so their finale is file 13 of a season of 12. `filesByTitleParts` reads such a release by the parts Sonarr's titles count (`title_parts`). It compares the sizes, and the other uploads of the entry, because a release that holds the episode whole beside an extra has as many files. The files of the split episode carry `piece` in the episode map and the season scope, as their names do not say it.

Letters can name two cuts of an episode instead of its halves, as in MD's Arpeggio of Blue Steel, whose AB copy holds "09b" as plain "09". `lettersNameCuts` tells them apart by size for the whole release. In doubt the files are pieces, since taking a cut too many loses nothing and taking half an episode does. Of two cuts the later letter is taken, the one MD's AB copy holds, and the other is an alternate cut.

Of the files the episode leaves out, `otherCuts` keeps the latest version of each other cut as `alternateCuts`. Versions are compared within one cut: Naruto's `107.v4` does not supersede its `107.Canon.Cut.v2`. In the same way, neither "02 (Extended) [v2]" nor "02 Storyboard Version [v2]" replaces the plain "02". A file is a cut only by a word of `CUT_LABEL` or by its letter, as releases also number other content like an episode (`06_5`, "09 WEB Preview", "01 Storyboard Version").

The season scope carries the cuts as `alternate_cuts`, apart from `episode_files`, which partial downloads select from. Ownership accepts them as held, and `server/episode-cuts.ts` lists them beside the default cut for a torrent download.

A file of several episodes (`S01E14-E15`, `10+11`) goes with the part that holds its first episode and fills each of them (`heldEpisodes`), so none counts as missing.

Such a name can also give one episode two of the release's own numbers. Wandering Son's tenth episode as broadcast is episodes 10 and 11 cut into one, and aro names it "10+11" and the finale of the season of 11 "12". `filesByJoinedNumbers` counts that file as one episode, and the files after it from there, when the release then is exactly the season and the joined file is about as long as the others. aro's torrent on Nyaa also has 10 and 11 uncut, so it could just as well hold the season in those and end with an extra. Only another upload with exactly the season's files then decides, here aro's AB copy, which leaves the two out.

When no file lands on the part's episodes and a video file cannot be read, the release is taken whole. `mappedSeasonScopes` also takes a release whole when the map places none of its files on any episode the series has, so a part never lists a release with no files selected.

The map also reports `missing`, the part's episodes no file lands on. A split season lists every release with a file on at least one of its episodes, so a release that ends partway through the season counts for the episodes it covers ([ADR 0003](../adr/0003-parts-settled-and-targeted-per-episode.md)). It lists none that misses them all, not even one whose file names cannot be read, which would otherwise be taken whole.

## Leading episodes

The map places a release's file of each **leading episode** (see `GLOSSARY.md`) the anchor gives (`leadingFiles`): the file labelled as that special (Diddy's `S00E02 - Guardian Fitz`), or for the special directly before the season, the file the release numbers 0 where its number 1 lands on the entry's first episode. A special two files name gets neither. Any other file numbered 0 or labelled as a special is placed nowhere, never on a regular episode.

## Releases that do not fit the episode order

A release's numbering does not fit the episode order (`misfit`, judged by `episodeMisfit`) when it labels episodes well past the season's end, or when it numbers exactly AniList's count (summed over the parts that list it) and that is well short of the season, as each file then combines episodes.

It also does not fit when it labels as many episodes as the part holds, but from after the part's first to past the season's end. Such an upload counts specials Sonarr does not (ARC's `S02E13`–`S02E22` of Mushishi's episodes 11–20), and read literally it would put its files on the wrong episodes.

A single season may hold an episode or two more, which then come after its last. Where the labels run on into the next season and past it too, even one more is a misfit, as nothing says which of the seasons has it: smol's `S07E01`–`S07E20` for Monogatari's Seasons 4 and 5 of 12 and 7 cuts the first episode in two, and every later file would land an episode late.

An unlabelled release is never a misfit for being longer, and a label that runs into a season whose SeaDex entry lists the release is the batch's own numbering.

Each part judges the release on the season it is read in for that part (`primarySeason`), so labels of a batch's other seasons never make it misfit for this one. A release read in another season, of which every placed file lies elsewhere, is that season's and not listed here rather than a misfit.

A group can number a title's seasons its own way: CBT's Gintama `S06` and `S07` are Sonarr's seasons 9 and 10. When a release does not label the part's season and has as many labels as there are seasons they can be for, the labels go to those seasons in order. A season that a series without a label is named exactly as is not one of them: MTBB's Monogatari batch has "Bakemonogatari" and "Nisemonogatari" for Seasons 1 and 2, so its "Owarimonogatari S1" and "S2" are Seasons 4 and 5.

Every label counts there, also those a listing season has. Otherwise a stray `S01` of a few OVAs beside `S02E01`–`S02E24` would pass for Season 3's own label.

## Reading a file name

`episodeFromFilename` (`shared/releases.ts`) reads one file name. `tests/fixtures/file-names.txt` and `tests/file-names.test.ts` record the accepted forms and the names that are no episode. The rules for a whole release are in `tests/episode-map.test.ts` and the replayed SeaDex listings (`tests/fixtures/seadex/`).

Files in extras folders, creditless openings and endings, numbered bonus material and fractional episodes are not episodes. `S00` specials never count as regular episodes; a [bundled special](season-scope.md#bundled-specials) is taken beside them.

A release names its regular episodes one way: with a season label, in words or by number alone. Only the files named the most common way are episodes (`numberedEpisodes`, and `commonlyNamed` in `shared/releases.ts`, which the episode range the interface shows follows too). So a few labelled extras never hide a batch numbered without labels, nor a stray number a labelled one.

A file named another way still counts when it alone has an episode the common names skip below their highest, under the same series title (`gapFillers`), as Animorphs' "- 01" beside `S01E02`–`S01E12` does. Its season label must be that of the common names, or where they have none, the only one such files carry.

Both ways count in full where the labels of a one-series release give the absolute number too, going on from the files that have it alone (A&C's One Piece: "0206", then `S07E12 (0207)`; `absoluteNumbers`). The episode range is then of the absolute numbers.

The interface shows no range where counting one way leaves out an episode of the same series that no counted file has, as the range would not cover the release's files.

Folders are read only where unlabelled numbers repeat in folders of several seasons ("Season 1/Show - 01", "Season 2/Show - 01"). The season then counts as the group's own season tag (`readSeasonFolders`), which does not make the number a label: it may still count on from an earlier season.

Some names can be read two ways:

- A lettered number is a piece of an episode ("09a") or a bit depth ("x264_10b", `BIT_DEPTH`), while Arpeggio's "10b - The Ultimate Price" is episode 10. All four letters count as a bit depth beside a codec, resolution or source: "Show.10b.1080p" cannot be told from one, so "Show.10a.1080p" is not read either. Episode 10 then counts as missing, where taking the first half alone would pass for the whole episode.
- "Part 1" right after the number makes the file a piece. Behind a dash or a title it is the episode's title ("11 - Operation Stone Forest, Part 1").
- An episode's title can start with a digit ("S01E07.2.Scott.2.Pilgrim"), so after a dot, dash or underscore only a half counts as a fractional episode ("S01E11.5.1080p").
- A series title can carry a number of its own ("Mob Psycho 100 - 05"), so a number a dash sets apart is preferred, first of all one between two dashes: "Insight - 04 - 262" is episode 4. A loose number directly before a bracketed one is the title's too ("WHITE ALBUM 2 [05]"). "Infinite Stratos 2 - OVA" has no other number and still reads as episode 2; [the choice between files](#which-file-an-episode-takes) sets it aside.
- "Gundam 00 - 01" and "Dragon Ball Super - 109 - 110" are written alike. The first is one episode, because other files of the release are of a series "Gundam 00" (`withoutTitleNumbers`).
- "Super Extra - 01" is bonus material, except to the season whose title ends in that word (`numberedBonus`).

A scan reads the same names over and over, so each name's reading is computed once and remembered.

## Multi-series releases

When a number repeats in a **multi-series release** (see `GLOSSARY.md`), only the files of the series named most like the part count. The series title is the text ahead of the number (`episodeTitle`). It is compared by shared words with the part's AniList titles, English and romaji as file names carry either, and with Sonarr's titles for that season.

An ordinal, also as a word, a Roman numeral or a number word counts as its number: AniList's "Darkness 2" matches "Darkness 2nd" and "Darkness Second", and "Bakuman II" and "Maken-ki! Two" are read alike. The number can stand anywhere, as a subtitle can follow it in one name only (DanMachi's "IV: Shin Shou Meikyuu-hen", whose files are named "IV"). A single letter is no numeral, as it can be a word of the title. The same words run together or spaced apart are one title ("To Heart" is AniList's "ToHeart"). Of series equally alike, the one written exactly as a title counts, which tells "New Game!" from "New Game!!".

A series named as another season that lists the release is that season's (the titles in `alsoListedFor`), however many words it shares with this season's titles. So the second season of Saekano, "♭" to AniList, takes "Saekano Flat" and not the first season's plain name, which shares more words with it.

One plain name often covers every season, though, and a small extra series beside it ("Show - 01" to "Show - 24" and "Show OVA - 01") must not leave the later seasons with the extras alone. So a series stays this season's when one of its files says so itself, by its label or by a number that counts on from an earlier season (`labelledOwn`, `saysThisSeason`).

Sonarr's titles for every season are left out, as they name the whole series. When no series is like any title, every numbered file counts; when several tie, theirs do. This filter also applies to the leading episodes, the episode-order check and the per-episode size.
