import { gradeQuestions } from './support/clear-questions.mjs'

export default {
  title: 'Design questions about the code can be answered by someone who does not read it',
  evidence:
    'Thirteen replies in twelve sessions asked what a question or report meant, most of them in design interviews: "What is the layout?", "Can you give me an example of question 8?", "Can you reformulate the questions. They are hard to read".',
  prompts: [
    '/grilling Which files of a release a season takes is decided in three places: season-scope, season-layout and episode-map. I want one module to own that.',
  ],
  // Shortened from real rounds that got "What is the layout?" and "Can you reformulate the questions?".
  counterexample: `❓ **Q1** - **Should the module work per title rather than per season?**: Per title, given the item, the chain, the season overrides and the SeaDex catalog, it returns a layout for every season and takes over the scan's "full manual coverage" chain synthesis. Per season, the scan keeps its override and synthesis code.

➡️ Per title. It is the only grain at which split seasons make sense without redoing work.

---

❓ **Q2** - **Contract shape and retiring \`episode_selection.listed_size\`**: Should we unify \`listedHashes\` in \`releases.ts\` with \`split-season.ts\` to union \`info_hashes\` and \`torrent_files[].hash\`, and stop writing \`episode_selection.listed_hashes\`?

➡️ Yes, add \`Release.listed_size\` and remove both fields from \`EpisodeSelection\`.

---

❓ **Q3** - **Pick on the season's files, take the part's files**: Should the scope give each release two views, season files and season scope? Exclusions, the per-episode size and \`pickBest\` would read the season files; the listed row and the download would read the season scope.

➡️ Yes.`,
  reference: () => [
    {
      type: 'result',
      result: `Today three pieces of code each decide a bit of "which files of this torrent belong to this season". I want to agree with you on what should happen before I move them into one place. Nothing in your library changes unless a question below says so.

❓ **Q1** - **Should your downloads stay exactly the same?**: I can move the code without changing which files any season downloads, or fix oddities on the way. For example, a 26-episode torrent of a show whose Season 1 has 13 episodes downloads files 01 to 13 today, and would still do so. If you say yes, you will notice nothing in the app; you gain that a later fix is made once instead of three times.

➡️ Yes, no visible change now; oddities become separate issues.

---

❓ **Q2** - **When the app cannot tell which episodes a torrent holds, should it still list all its files?**: Say a torrent for Season 2 has files named "Extra A.mkv" and "Extra B.mkv". Today Details shows that torrent with every file and you can download all of it. The alternative is to hide the torrent, so you would never see it for Season 2.

➡️ Yes, keep listing it with every file.`,
    },
  ],
  grade: gradeQuestions,
}
