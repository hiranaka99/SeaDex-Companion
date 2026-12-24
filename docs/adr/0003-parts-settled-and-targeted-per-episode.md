# Parts are settled and targeted per episode

A part is settled episode by episode, and it can have several targets, each for its own stretch of episodes. A release's ownership is judged on its covered episodes (the part's episodes its season scope holds), not every episode of the part. The reason is long series where SeaDex's best release covers only a stretch of the part. Black Clover (issue #318) is one part of 170 episodes: CloverKnights is best for episodes 1–51 and iAHD, an alternative, covers all 170. Before this change, a library holding CloverKnights for 1–51 and iAHD for 52–170 had neither release owned, since each held only some of the part's episodes. The part stayed wanted, with CloverKnights as its target, so it downloaded what the library already held.

## Ownership and settlement

- **An episode's target** is chosen among releases covering that episode. Under the default preferences, a marked best release makes alternatives ineligible for the episodes it covers. Black Clover's targets are CloverKnights for 1–51 and iAHD for 52–170. When alternatives are accepted, a complete release takes priority over an incomplete one among otherwise eligible releases, so iAHD leads for all 170.
- **An episode is settled** by the releases that would settle a part today, judged among the releases covering it. In strict mode only the episode's own target settles it. Episodes no listed release covers are not judged, and they make the season Partially on SeaDex. Episodes whose covering releases are all excluded are judged as a part outside preferences is: they do not hold back a part other episodes settle, and a part with only such episodes is settled when all of them are held.
- **Ignored** stays per season and per part. To skip a stretch, ignore its group in the release preferences.
- **Where Sonarr names no release group per episode**, ownership is judged on the whole part, as before.

The first scan after the change is a baseline scan, so the statuses that move because of it are not recorded as release changes.

## Downloads and review

- A wanted download takes only the unsettled episodes of each target. Ranges assigned to the same release share a file selection, so gaps stay out of the download. Saved results without episode selections keep their original part choices until the next scan.
- The upgrade plan shows one row per wanted target. Each row follows [ADR 0002](0002-lead-release-rules-differ-on-purpose.md). Size estimates, notifications and upgrade tags use those same wanted targets.
- Selecting some episodes from a release requires a torrent. An NZB would bring the other episodes too and Sonarr could import them over better files. If the file list cannot isolate the episodes, the upgrade plan omits that selection. Release details still offer **Download whole release** as an explicit choice.

## Considered options

- **Settle per episode but keep one target per part.** Rejected: a library holding CloverKnights for 1–51 and another group for 52–170 would still have CloverKnights as its wanted target, and would download it again.
- **Let only SeaDex's best releases settle, per episode.** Rejected: episodes no best release covers could then never be settled under the default preferences.
- **Rank releases per episode, such as by average episode size over each stretch.** Rejected: it would split a part between releases more often for no gain the person asked for.
- **An ignore per target.** Rejected: stretches move whenever SeaDex replaces a release, and ignoring the group in the preferences already skips one.
