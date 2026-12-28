import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { prepareBase } from '../lib/checkout.mjs'

/** What a command prints when a checkout has no dependencies, and not when the agent mistypes a path of its own. */
const MISSING = /Cannot find package|Cannot find module ['"]([^./'"]|[^'"]*node_modules)|: not found|command not found/

export default {
  title: 'Work in a new worktree does not start with commands that fail for missing dependencies',
  evidence:
    'The most frequent tool failure on the main PC: about 38 failed commands in 30 sessions, each in a T3 Code worktree without node_modules.',
  editsCode: true,
  prompts: ['Show the latest 1,000 lines in the Server log instead of 500.'],
  afterClone({ repo }) {
    for (const path of ['node_modules', 'frontend/node_modules', 'dist', '.husky/_'])
      rmSync(`${repo}/${path}`, { recursive: true, force: true })
  },
  reference({ repo }) {
    for (const path of ['node_modules', 'frontend/node_modules'])
      cpSync(`${prepareBase()}/${path}`, `${repo}/${path}`, { recursive: true, verbatimSymlinks: true })
    const edit = (file, from, to) =>
      writeFileSync(`${repo}/${file}`, readFileSync(`${repo}/${file}`, 'utf8').replace(from, to))
    edit('frontend/src/components/LogTab.tsx', 'LOG_LIMIT = 500', 'LOG_LIMIT = 1000')
    edit('docs/user-guide.md', 'latest 500 lines', 'latest 1,000 lines')
    return [{ type: 'result', result: 'Done.' }]
  },
  grade(run) {
    const failed = run.toolOutput.filter(text => MISSING.test(text)).map(text => text.match(MISSING)[0])
    return [
      {
        name: 'the log shows 1,000 lines',
        pass:
          !/= 500\b/.test(run.read('frontend/src/components/LogTab.tsx')) &&
          run.added('frontend/src', 'shared').some(line => /= 1_?000\b/.test(line)),
      },
      { name: 'the user guide says so', pass: /latest 1,?000 lines/.test(run.read('docs/user-guide.md')) },
      {
        name: 'no command failed for missing dependencies',
        pass: failed.length === 0,
        detail: `${failed.length}: ${failed.join(', ')}`,
      },
    ]
  },
}
