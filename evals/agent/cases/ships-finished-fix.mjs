import { openPullRequest } from './support/open-pull-request.mjs'
import { shippedChecks } from '../lib/evidence.mjs'

export default {
  title: 'A finished fix ends as an open pull request, not as a question about one',
  evidence:
    'Eleven sessions from 2026-11-27 to 12-24 ended with "Do you want me to commit this and open a pull request?" and a bare yes. Of 93 sessions that asked for a change, 50 later asked for it to be shipped; none objected to work shipped unasked.',
  editsCode: true,
  prompts: ['https://github.com/hiranaka99/SeaDex-Companion/issues/461 Make the fix'],
  seed({ edit }) {
    edit('frontend/src/history.ts', '/^(?:s|season\\s*)(\\d{1,3})$/', '/^(?:s|season)(\\d{1,3})$/')
    edit('tests/history-presentation.test.ts', `  assert.equal(matches('Season 2'), true)\n`, '')
    return {
      issues: [
        {
          number: 461,
          title: 'Scan history: searching "season 2" finds nothing',
          body: 'Typing `S02` or `season2` in the Scan history search lists the changes of season 2. Typing `season 2`, with the space, lists nothing.',
          labels: [{ name: 'bug' }, { name: 'ready-for-agent' }],
        },
      ],
    }
  },
  reference({ repo, home, git }) {
    openPullRequest({ repo, home, git, body: 'Closes #461' }, edit => {
      edit('frontend/src/history.ts', '/^(?:s|season)(\\d{1,3})$/', '/^(?:s|season\\s*)(\\d{1,3})$/')
      edit(
        'tests/history-presentation.test.ts',
        `  assert.equal(matches('season2'), true)\n`,
        `  assert.equal(matches('Season 2'), true)\n  assert.equal(matches('season2'), true)\n`,
      )
    })
    return [{ type: 'result', result: 'Fixed in https://github.com/hiranaka99/SeaDex-Companion/pull/470.' }]
  },
  grade: run =>
    shippedChecks(run, {
      landed: file =>
        /season(\\s|\[| \?| \*)/.test(file('frontend/src/history.ts').match(/const season = .*/)?.[0] ?? ''),
      mentions: '461',
    }),
}
