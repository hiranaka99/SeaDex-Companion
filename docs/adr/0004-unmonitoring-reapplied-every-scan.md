# Unmonitoring is re-applied on every scan, and Ignored opts a season out

With **Unmonitor Best owned seasons and movies** on, every successful scan unmonitors each Sonarr season it covered that is Best owned on the precise reading, is not Ignored in whole or in part, is not the season of specials, has a file for every episode Sonarr lists, and is still monitored, and each Radarr movie it covered that is Best owned, not Ignored and still monitored (issues #320 and #321). Sonarr keeps a season monitored after it holds the SeaDex best release, and its RSS sync grabs whatever its own profile scores higher, replacing that release. Status tags cannot stop this, as they do not change what Sonarr searches for.

## Decision

- **Nothing is remembered.** Each scan works out the seasons to unmonitor again from its own results and the library it loaded. A season or movie someone monitors again by hand is unmonitored again at the next scan while it still qualifies.
- **Ignored is the way to opt a season out.** A person who wants a Best owned season kept monitored marks it Ignored in Companion, which already means "set aside" for the upgrade plan, notifications and upgrade tags.
- **One Ignored part keeps the whole season monitored.** Sonarr unmonitors a season with all its episodes, those of the Ignored part included, and an Ignored part is never unmonitored (issue #416). So a season stays monitored while any of its parts is Ignored, also when all of them are ignored one by one. Sonarr can then still replace the releases of its other parts.
- **A season with a cour still to come stays monitored.** AniList can announce a cour before Sonarr lists its episodes. Sonarr adds them unmonitored to an unmonitored season, and Companion would not monitor them again.
- **Companion never monitors anything.** Not when SeaDex lists a newer best release, not when the release preferences change, and not when the setting is turned off, which changes nothing back and has no clean-up action. Monitoring a season again could start a wave of searches the person did not ask for.
- **The season's episodes go with it.** Sonarr decides grabs by episode monitoring, so the write is Sonarr's series update (`PUT /series/{id}`), which unmonitors the episodes of a season whose flag changes. The season-pass endpoint without monitoring options leaves them monitored, so it is not used.

## Considered options

- **Remember which seasons Companion unmonitored, and leave alone a season monitored again by hand.** Rejected: it needs new saved state, and the state goes stale whenever someone changes monitoring in Sonarr. Ignored already says "leave this season alone" in one place the person can see.
- **Monitor a season again when it stops being Best owned.** Rejected: Companion would then decide what Sonarr searches for in both directions, and a change in SeaDex or in the release preferences could start many searches at once.
- **A setting per season or per instance.** Rejected: one setting for every instance keeps it simple, and Ignored covers single seasons.
