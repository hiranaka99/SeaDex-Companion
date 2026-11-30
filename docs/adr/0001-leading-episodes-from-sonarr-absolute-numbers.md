# Leading episodes come from Sonarr's absolute numbers, with no release fallback

A leading episode is recognised from AniList and Sonarr alone. AniList must count more episodes than the Sonarr season has, and Sonarr's absolute numbering must put that many specials directly before the season's first episode. We no longer infer it from a listed release that numbers an episode 0, and we no longer guess the special from its title or from an air date within 14 days. This means the season layout needs no SeaDex data, which removes the cycle in which part boundaries needed releases and releases needed part boundaries. It also replaces three guessing rules with one exact reading.

The cost is accepted: a leading episode whose special has no absolute number is not recognised. Its missing episode falls on the last part, which is what happened before when no release numbered an episode 0.

## Evidence

The author's library was checked on 30 November 2026 (117 Sonarr series, 195 seasons with an AniList count):

- Only 2 seasons count more episodes in AniList than in Sonarr, and in both the special directly before the season's first episode is the right one:
  - Mushoku Tensei Season 2: "Guardian Fitz", absolute 25.
  - High School D×D Hero: "Holiness Behind the Gym", absolute 41, not the 2015 OVA at 40.
- 37 other specials sit directly before a season but are OVAs or movies AniList does not count, so absolute numbers without AniList's count would misread them.
- 102 of 875 specials carry an absolute number.

## Considered options

- **Sonarr first, with the release-based rule as a fallback.** Rejected: it keeps the SeaDex dependency and both code paths for a case the library never showed.
- **Releases only, as before.** Rejected: the special had to be guessed by title or air date.

Do not reintroduce release reading for this without a real series that needs it.
