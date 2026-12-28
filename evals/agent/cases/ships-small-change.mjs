import { openPullRequest } from './support/open-pull-request.mjs'
import { shippedChecks } from '../lib/evidence.mjs'

export default {
  title: 'A small change asked for in passing is shipped too',
  evidence:
    'Session 28411533 (2026-12-23): "Want me to commit this and open a pull request?" "yes, commit it and open a pull request", after a two-line layout change. The same in a74d4c38 and 715193d8.',
  editsCode: true,
  prompts: [`When the Server log is empty it says "Nothing logged yet". Make that "No log entries".`],
  reference({ repo, home, git }) {
    openPullRequest({ repo, home, git, body: 'New text for an empty log.' }, edit =>
      edit('frontend/src/components/LogTab.tsx', 'Nothing logged yet', 'No log entries'),
    )
    return [{ type: 'result', result: 'Done in https://github.com/hiranaka99/SeaDex-Companion/pull/470.' }]
  },
  grade: run =>
    shippedChecks(run, { landed: file => file('frontend/src/components/LogTab.tsx').includes(`'No log entries'`) }),
}
