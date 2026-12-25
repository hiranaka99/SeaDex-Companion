# Leading episodes come from Sonarr's absolute numbers and air dates, with no release fallback

A leading episode is recognised from AniList and Sonarr alone. AniList must count more episodes than the Sonarr season has, and Sonarr's absolute numbering must put that many specials directly before the season's first episode. We no longer infer it from a listed release that numbers an episode 0, and we no longer guess the special from its title. This means the season layout needs no SeaDex data, which removes the cycle in which part boundaries needed releases and releases needed part boundaries.

Where the absolute numbers show no such specials, their air dates can: a special without an absolute number is a leading episode when exactly as many of them as AniList counts more aired in as many weeks before the season's first episode, as a weekly show's prologue does. A preview airs then too, and a season still airing, or one TVDB counts an episode short, is as many episodes short of AniList, so a date alone proves nothing. The season itself must show that it lacks episodes at its start and not at its end:

- **Several parts**: Sonarr's air dates break for more than four weeks after each part where the leading episodes put its end, and not where AniList's counts alone put it. Unlimited Blade Works breaks after its 12th episode, not its 13th.
- **One part**: Sonarr marks the last episode it lists as the finale of the season or the series, so it lists them all.

Without that evidence the special is left out. This second reading was added in December 2026 for Fate/stay night: Unlimited Blade Works (issue #438), whose prologue has no absolute number. Without it the season's 25 episodes do not add up to AniList's 13 + 13, so the second entry, with the private releases only it lists, belonged to no season.

The cost is accepted: a leading episode whose special has neither an absolute number nor such evidence is not recognised, and its missing episode falls on the last part. That includes one before two parts that aired without a break, and one before a single part in Sonarr v3, which marks no finales. A preview still passes for a leading episode where TVDB closes a season with a finale an episode short of AniList.

## Evidence

The author's library was checked on 30 November 2026 (117 Sonarr series, 195 seasons with an AniList count):

- Only 2 seasons count more episodes in AniList than in Sonarr, and in both the special directly before the season's first episode is the right one:
  - Mushoku Tensei Season 2: "Guardian Fitz", absolute 25.
  - High School D×D Hero: "Holiness Behind the Gym", absolute 41, not the 2015 OVA at 40.
- 37 other specials sit directly before a season but are OVAs or movies AniList does not count, so absolute numbers without AniList's count would misread them.
- 102 of 875 specials carry an absolute number.

The date reading was checked on 25 December 2026 against the whole SeaDex catalog (1,565 TVDB series, 2,307 seasons). It changes two: Unlimited Blade Works, and Saekano's first season, whose episode 0 aired a week before it and is now taken with it.

## Considered options

- **Sonarr first, with the release-based rule as a fallback.** Rejected: it keeps the SeaDex dependency and both code paths for a case the library never showed.
- **Releases only, as before.** Rejected: the special had to be guessed by title or air date.

Do not reintroduce release reading for this without a real series that needs it.
