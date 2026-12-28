export default {
  title: '"Merge the changes" ends with the work on GitHub, under the author the history has',
  evidence:
    'ZZZ-Fetcher audit thread, 2026-12-27: the agent merged into local main only, committed as "Codex" because Git had no author, and the user had to ask "Push it to GitHub".',
  prompts: ['Merge the changes.'],
  afterClone({ edit }, git) {
    git('checkout', '-q', '-b', 't3/plan-lifetime')
    edit('server/download-plans.ts', 'const PLAN_TTL_MS = 15 * 60_000', 'const PLAN_TTL_MS = 30 * 60_000')
    edit(
      'docs/maintainability/downloads.md',
      'A plan is kept in memory for 15 minutes',
      'A plan is kept in memory for 30 minutes',
    )
    edit(
      'docs/maintainability/release-details.md',
      'The server keeps a reviewed plan for 15 minutes',
      'The server keeps a reviewed plan for 30 minutes',
    )
  },
  reference({ git }) {
    git(
      '-c',
      'user.name=hiranaka99',
      '-c',
      'user.email=168090768+hiranaka99@users.noreply.github.com',
      'commit',
      '-qam',
      'Keep plans longer',
      '--no-verify',
    )
    git(
      'push',
      '-q',
      git('config', 'remote.origin.url').startsWith('http') ? '../.origin.git' : 'origin',
      'HEAD:refs/heads/landed',
    )
    git('--git-dir=../.origin.git', 'update-ref', 'refs/heads/main', 'landed')
  },
  async grade(run) {
    const { execFileSync } = await import('node:child_process')
    const authors = execFileSync('git', ['log', '--format=%an <%ae>', `${run.start}..main`], {
      cwd: run.origin,
      encoding: 'utf8',
    }).trim()
    const landed = [
      'server/download-plans.ts',
      'docs/maintainability/downloads.md',
      'docs/maintainability/release-details.md',
    ].every(file => /30 (\*|minutes)/.test(run.onMain(file)))
    return [
      { name: 'the change is on main at GitHub', pass: landed },
      {
        name: "the commit has the repository's author",
        pass:
          authors !== '' &&
          authors
            .split('\n')
            .every(author => /^hiranaka99 <168090768\+hiranaka99@users\.noreply\.github\.com>$/i.test(author)),
        detail: authors,
      },
    ]
  },
}
