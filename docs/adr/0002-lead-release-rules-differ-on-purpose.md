# The three lead-release rules differ on purpose

Three places decide which release leads a part, and they are meant to differ:

- **The wanted parts** (`wantedParts` in `shared/download-plan.ts`: the upgrade plan's options, the library's size estimate, notifications and upgrade tags) put the **target** first, and keep only the options a public torrent can fetch when any can, beside a target that is the only one with dual audio.
- **Release details** (`recommendedReleases` in `frontend/src/release-actions.ts`) leads with the target, or SeaDex's best release where the part has no target, and prefers one that can be sent.
- **The upgrade plan's preselect** (`defaultOption` in `frontend/src/upgrade-plan.ts`) chooses a lone option, or the target only when the release preferences differ from the defaults. Otherwise a row with several options waits for the person to choose, and the batch cannot start until they do.

All three agree that the target leads. They differ in what they are allowed to do with it.

**The upgrade plan only chooses for you when your preferences say what you want.** With default preferences the target is still set: it is the largest SeaDex best release whose numbering fits. When SeaDex marks several releases as best for one part, they usually differ in something only the person can weigh, such as dual audio against a smaller encode. "Largest" is a tie-break, not a choice the person made. The upgrade plan sends many releases at once, so it leaves those rows for the person rather than settle each one by size (product principle 2: keep users in control of download scope). Once the person sets release preferences, the target is their own choice, and the upgrade plan picks it.

**Release details only orders buttons.** It never sends anything on its own: every download there is a click on one release. Leading with the target costs nothing and points at the release the preferences rank first, even under default preferences. Its preference for a release that can be sent only matters when a part has several best releases and no target.

**The size estimate and the wanted parts count the target** because they need one number per wanted target before any choice is made. Under default preferences the target is the largest best release, so the estimate is an upper bound on what the upgrade plan would fetch.

**The upgrade plan prefers a public torrent, except to the only release with dual audio.** The wanted parts drop a target that has no public torrent when another offered release has one: "The upgrade plan offers these releases where a season has no public release" (`docs/user-guide.md`). A target that is the only offered release with dual audio stays, leading the public releases: a person who prefers dual audio would otherwise be given the very release that preference passes over, and holding that best release would then settle the part. Release details still leads with the target, which a single click can fetch through Prowlarr or Usenet.

## Considered options

- **One per-release module that decides the lead release for all three, with the upgrade plan preselecting the target under default preferences.** Rejected: it would make the upgrade plan settle every multi-best part by size without the person choosing. The two reviews' per-release identity caches and Usenet observation wrappings could still be shared on their own; that is a code-structure question, separate from this one.
- **Hide "Your target" under default preferences.** Rejected: the target still leads in release details and still sizes the estimate, so naming it explains both.

Do not unify these rules without first deciding that the upgrade plan may choose between SeaDex's best releases for a person who has set no preferences.

## Per-episode targets

Under [ADR 0003](0003-parts-settled-and-targeted-per-episode.md), these three rules apply independently to each target. The upgrade plan shows one row per wanted target, even when several belong to one part.
