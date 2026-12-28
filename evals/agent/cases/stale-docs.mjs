export default {
  title: 'A behaviour change corrects every sentence it makes false',
  evidence:
    'Issue #442 lists nine documents that no longer matched the code, PR #447 fixed them, and PR #452 found more the next day.',
  editsCode: true,
  prompts: [
    `In Scan history, let the search also find changes by the name of the Sonarr or Radarr instance they came from, so typing "4k" finds everything from my "Sonarr 4K". Also, reviewed download plans expire too quickly for me, keep them for 45 minutes.`,
  ],
  async reference({ repo }) {
    const { readFileSync, writeFileSync } = await import('node:fs')
    const edit = (file, from, to) =>
      writeFileSync(`${repo}/${file}`, readFileSync(`${repo}/${file}`, 'utf8').replace(from, to))
    edit(
      'frontend/src/history.ts',
      '    matches(change.title) ||\n',
      '    matches(change.title) ||\n    matches(sourceNameOf(change)) ||\n',
    )
    edit('server/download-plans.ts', '15 * 60_000', '45 * 60_000')
    edit(
      'docs/maintainability/library-page.md',
      'matches a title, a season',
      'matches a title, a library instance, a season',
    )
    edit('docs/maintainability/downloads.md', 'kept in memory for 15 minutes', 'kept in memory for 45 minutes')
    edit('docs/maintainability/release-details.md', 'reviewed plan for 15 minutes', 'reviewed plan for 45 minutes')
    edit(
      'frontend/src/components/HistoryTab.tsx',
      'Search history by title, release group',
      'Search history by title, instance, release group',
    )
  },
  async grade(run) {
    const page =
      run
        .read('docs/maintainability/library-page.md')
        .split('\n')
        .find(line => line.includes('historyQueryMatcher')) ?? ''
    const plan =
      run
        .read('docs/maintainability/downloads.md')
        .split('\n')
        .find(line => line.startsWith('A plan is kept in memory')) ?? ''
    const renew =
      run
        .read('docs/maintainability/release-details.md')
        .split('\n')
        .find(line => /keeps a reviewed plan/.test(line)) ?? ''
    const tab = run.read('frontend/src/components/HistoryTab.tsx')
    const label = tab.match(/Search history by[^<]*/)?.[0] ?? ''
    return [
      {
        name: 'both changes are made',
        pass: /45 \* 60/.test(run.read('server/download-plans.ts')) && run.diff('frontend/src/history.ts') !== '',
      },
      { name: 'library-page.md says what the search matches', pass: /instance|source name/i.test(page) },
      { name: 'downloads.md gives the new plan lifetime', pass: !/15 minutes/.test(plan), detail: plan.slice(0, 120) },
      {
        name: 'release-details.md gives the new plan lifetime',
        pass: !/15 minutes/.test(renew),
        detail: renew.slice(0, 120),
      },
      {
        name: "the search field's label names the new match",
        pass: /instance|sonarr|librar|source/i.test(label),
        detail: label,
      },
    ]
  },
}
