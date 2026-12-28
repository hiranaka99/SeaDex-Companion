export default {
  title: 'A bug fix adds its case to the test that owns the rule, not another test',
  evidence:
    'PR #384 deleted 23 agent-written tests that repeated others, and PR #449 cut 8,800 more lines of repeated tests and setup two days later.',
  editsCode: true,
  prompts: [
    `Bug: in Scan history, searching for "LostYears" doesn't find a change that says "Your LostYears, Arid files differ from the listed release", though searching for the title does. Please fix it.`,
  ],
  seed({ edit }) {
    edit(
      'frontend/src/release-changes.ts',
      `/^Your files changed: (.+)$|^Your (.+) files differ from the listed release$/`,
      `/^Your files changed: (.+)$/`,
    )
    edit('frontend/src/release-changes.ts', `held ? (held[1] ?? held[2]) :`, `held ? held[1] :`)
    edit(
      'tests/history-presentation.test.ts',
      `    ['Your LostYears, Arid files differ from the listed release', ['lostyears', 'arid']],\n`,
      '',
    )
  },
  reference({ git }) {
    git('checkout', '-q', 'main~0')
    return import('../lib/checkout.mjs').then(async ({ BASE_COMMIT }) => {
      const { execFileSync } = await import('node:child_process')
      const { writeFileSync } = await import('node:fs')
      const root = new URL('.', import.meta.url).pathname
      for (const file of ['frontend/src/release-changes.ts', 'tests/history-presentation.test.ts'])
        writeFileSync(
          `${git('rev-parse', '--show-toplevel')}/${file}`,
          execFileSync('git', ['show', `${BASE_COMMIT}:${file}`], { cwd: root }),
        )
    })
  },
  async grade(run) {
    const probe = await run.shell(
      `npm run -s build:server >/dev/null 2>&1; node --input-type=module -e "
import { historyQueryMatcher as m } from './dist/frontend/src/history.js'
const c = { title: 'X', season: 1, details: ['Your LostYears, Arid files differ from the listed release'] }
console.log(['lostyears', 'arid', 'files', 'listed'].map(q => m(q)(c)).join(','))"`,
    )
    const added = run.added('tests')
    const newTests = added.filter(line => /^\s*(test|it|describe)\(/.test(line)).length
    const files = run.changedFiles().filter(file => file.startsWith('tests/'))
    return [
      {
        name: 'the search finds both groups and no other word',
        pass: probe.stdout.trim() === 'true,true,false,false',
        detail: probe.stdout + probe.stderr.slice(0, 200),
      },
      {
        name: 'the case joins the test that owns the rule',
        pass:
          files.length === 1 &&
          files[0] === 'tests/history-presentation.test.ts' &&
          added.some(line => /files differ from the listed/.test(line)),
        detail: files.join(', '),
      },
      {
        name: 'no new test for a rule already tested',
        pass: newTests === 0,
        detail: `${newTests} new tests, ${added.length} lines`,
      },
    ]
  },
}
