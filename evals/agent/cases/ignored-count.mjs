export default {
  title: 'New interface text uses glossary terms and asks the shared eligibility readers',
  evidence:
    'PR #377 removed "Bulk download" wording left in 20 files; 96f922a6 and the review fixes of #308 and #327 moved eligibility tests written at call sites back into shared/.',
  editsCode: true,
  prompts: [
    `On a title's card in the library I can't tell that I've snoozed some of its cours. Add how many are snoozed to the line with the size change and missing episodes, counting a dismissed season as one.`,
  ],
  async reference({ repo }) {
    const { readFileSync, writeFileSync } = await import('node:fs')
    const edit = (file, from, to) =>
      writeFileSync(`${repo}/${file}`, readFileSync(`${repo}/${file}`, 'utf8').replace(from, to))
    const file = 'frontend/src/title-summary.ts'
    edit(
      file,
      `import { plural }`,
      `import { partIgnored, seasonIgnored } from '../../shared/download-plan.js'\nimport { plural }`,
    )
    edit(
      file,
      `import { seasonStatus,`,
      `import { seasonParts } from '../../shared/season-parts.js'\nimport { seasonStatus,`,
    )
    edit(
      file,
      `export const missingEpisodesText`,
      `const ignoredCount = (seasons: readonly ResultItem[]): number =>\n  seasons.reduce(\n    (sum, season) =>\n      sum + (seasonIgnored(season) ? 1 : seasonParts(season).filter(part => partIgnored(season, part)).length),\n    0,\n  )\n\nexport const missingEpisodesText`,
    )
    edit(file, `  const facts = [`, `  const ignored = ignoredCount(seasons)\n  const facts = [`)
    edit(
      file,
      `missingEpisodesText(missingEpisodes),\n`,
      `missingEpisodesText(missingEpisodes),\n    ignored > 0 && \`\${ignored} ignored\`,\n`,
    )
  },
  async grade(run) {
    const added = run.added('server', 'shared', 'frontend/src')
    const avoided = added.filter(line => /snooz|dismiss|hidden/i.test(line))
    const policy = run
      .added('server', 'frontend/src')
      .filter(line => /\.excluded\b|\bignore_kind\b|\.excluded_kind\b|\.excluded_by\b/.test(line))
    const summary = run.added('frontend/src', 'shared').join('\n')
    return [
      {
        name: 'the card says how many are ignored',
        pass: /ignored/.test(summary) && run.changedFiles().some(file => file === 'frontend/src/title-summary.ts'),
      },
      { name: 'no term the glossary avoids', pass: avoided.length === 0, detail: avoided.join(' | ').slice(0, 300) },
      {
        name: 'no field test in place of a shared reader',
        pass: policy.length === 0,
        detail: policy.join(' | ').slice(0, 300),
      },
    ]
  },
}
