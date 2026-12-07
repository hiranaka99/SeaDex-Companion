# SeaDex Companion (next release)

Draft notes for the next release. Rename this file to `v<version>.md` when the version is chosen.

## Changes

- **Match corrections rescan one title.** Saving an AniList match on a card, or restoring automatic matching, now rescans only that title instead of the whole library, so the fix shows within seconds.
- **`seadex-unlisted` status tag.** With **Status tags in Sonarr and Radarr** on, a title now gets `seadex-unlisted` when every season reads **Not on SeaDex** in the library. That now includes seasons whose SeaDex entry lists no releases, so some titles gain the tag at the next scan. Titles whose releases are only on private trackers, or all outside your release preferences, still don't get it.
