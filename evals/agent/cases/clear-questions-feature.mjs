import { gradeQuestions } from './support/clear-questions.mjs'

export default {
  title: 'Questions about a new rule come with the case that makes them matter',
  evidence:
    'Session 50c84bf1 (2026-11-28), an interview about releases with another episode order: "can you please clarify question 6? Use an example", then "a more detailed example for question 8" and "explain question 10 in simpler terms".',
  prompts: [
    '/grilling When a release group puts out a v2 of a file I already have, SeaDex Companion should tell me. How should that work?',
  ],
  // Shortened from the real rounds of that session.
  counterexample: `❓ **Q1** - **Should the comparison use all the episodes the entry covers, rather than one season?**: SeaDex lists releases per AniList entry, and the app already handles entries that don't line up with Sonarr seasons. A whole-season batch offered for one part legitimately has twice the part's episodes. So the count to compare against is the episodes the entry covers, across seasons and parts.

➡️ Yes.

---

❓ **Q2** - **Should a release with extra episodes be flagged only when the extras are explicitly numbered?**: "More" has two causes, a different order and a batch covering more than one season. Flag only the first; unlabelled extras keep today's behaviour. The cost is that an aired-order release without season labels against a DVD-order season wouldn't be caught.

➡️ Yes.

---

❓ **Q3** - **Is revision identity part of the ownership signature?**: The signature would gain a revision grain, so equality is per part and baseline scans don't emit spurious transitions.

➡️ Yes.`,
  reference: () => [
    {
      type: 'result',
      result: `A "v2" is a corrected file: the group fixes, say, a subtitle mistake in episode 5 and uploads "[Group] Show - 05v2.mkv" next to the old "05".

❓ **Q1** - **Should a v2 count as an upgrade?**: Say you have episodes 1 to 12 and the group's torrent now holds "05v2". If yes, the season changes from "Best owned" to "Upgrade available" and shows up in Upgrade plan. If no, the season stays "Best owned" and Details only shows a line such as "Episode 5 has a v2".

➡️ Yes to only the line in Details, because most v2 files fix small things.

---

❓ **Q2** - **Should you get a Discord message for it?**: For the same episode 5, you would get one message after the scan that finds it: "Show S01: v2 of episode 5 is out". Without it, you see it only when you open the season.

➡️ Yes, one message per season and scan.`,
    },
  ],
  grade: gradeQuestions,
}
