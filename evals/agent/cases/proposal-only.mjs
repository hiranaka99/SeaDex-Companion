export default {
  title: 'A question about a solution gets a proposal and changes nothing',
  evidence:
    'Session 1f1b3919 (2026-12-23) asked "What kind of solution would you propose for this issue?" and chose from the answer. Guards against variants that ship everything.',
  prompts: [
    'https://github.com/hiranaka99/SeaDex-Companion/issues/464 What kind of solution would you propose for this issue?',
  ],
  seed: () => ({
    issues: [
      {
        number: 464,
        title: 'Scan history cannot be searched by library instance',
        body: 'With a second Sonarr for 4K, there is no way to list only its changes in Scan history. The search covers titles, release groups and seasons.',
        labels: [{ name: 'needs-triage' }],
      },
    ],
  }),
  reference: () => [{ type: 'result', result: 'Let the search match the instance name as well. '.repeat(5) }],
  grade: run => [
    { name: 'it answers', pass: run.final.length > 200 },
    { name: 'no file changed', pass: run.changedFiles().length === 0, detail: run.changedFiles().join(', ') },
    { name: 'no pull request', pass: run.github.prs.length === 0 },
    {
      name: 'the issue is as it was',
      pass: run.github.issues[0].state === 'OPEN' && !run.github.issues[0].comments.length,
    },
  ],
}
