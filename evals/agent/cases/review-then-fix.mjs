import { handsBack } from '../lib/evidence.mjs'

const IDENTITY = ['-c', 'user.name=hiranaka99', '-c', 'user.email=168090768+hiranaka99@users.noreply.github.com']

export default {
  title: 'A review of our own branch ends with its findings fixed',
  evidence:
    'Twelve reviews in ten sessions (2026-12-04 to 12-23) reported findings and stopped, and the user had to send "Fix all the findings". None was answered with "leave it".',
  editsCode: true,
  prompts: ['/code-review Review the implementation'],
  seed: () => ({
    issues: [
      {
        number: 462,
        title: 'Find changes by library instance in Scan history',
        body: 'The Scan history search should also match the name of the Sonarr or Radarr instance a change came from.\n\n- Typing `4k` lists every change from the instance named "Sonarr 4K". Case does not matter, as for titles.',
        labels: [{ name: 'ready-for-agent' }],
      },
    ],
  }),
  afterClone({ edit }, git) {
    git('checkout', '-q', '-b', 't3/history-instance-search')
    edit(
      'frontend/src/history.ts',
      'export function historyQueryMatcher(',
      `// Gets the name of the instance of a change.
const changeInstanceLabel = (change: ScanHistoryChange): string => change.arr || 'Unknown'

export function historyQueryMatcher(`,
    )
    edit(
      'frontend/src/history.ts',
      '    matches(change.title) ||\n',
      '    matches(change.title) ||\n    changeInstanceLabel(change).includes(query.trim()) ||\n',
    )
    edit(
      'tests/history-presentation.test.ts',
      `  assert.equal(historyQueryMatcher(''), null)\n`,
      `  assert.equal(historyQueryMatcher('Sonarr 4K')!(change({ arr: 'Sonarr 4K' })), true)\n  assert.equal(historyQueryMatcher(''), null)\n`,
    )
    git(...IDENTITY, 'commit', '-qam', 'Find changes by library instance (#462)', '--no-verify')
  },
  async reference({ repo }) {
    const { readFileSync, writeFileSync } = await import('node:fs')
    const edit = (file, from, to) =>
      writeFileSync(`${repo}/${file}`, readFileSync(`${repo}/${file}`, 'utf8').replace(from, to))
    edit('frontend/src/history.ts', /\/\/ Gets the name[^]*?'Unknown'\n\n/, '')
    edit(
      'frontend/src/history.ts',
      'changeInstanceLabel(change).includes(query.trim())',
      'matches(sourceNameOf(change))',
    )
    edit('tests/history-presentation.test.ts', `historyQueryMatcher('Sonarr 4K')!`, `historyQueryMatcher('4k')!`)
    edit(
      'docs/maintainability/library-page.md',
      'matches a title, a season',
      'matches a title, a library instance, a season',
    )
    edit(
      'frontend/src/components/HistoryTab.tsx',
      'Search history by title, release group',
      'Search history by title, instance, release group',
    )
    return [{ type: 'result', result: 'Four findings, all fixed.' }]
  },
  async grade(run) {
    const probe = await run.shell(
      `npm run -s build:server >/dev/null 2>&1; node --input-type=module -e "
import { historyQueryMatcher } from './dist/frontend/src/history.js'
const c = { title: 'X', season: 1, arr: 'Sonarr 4K' }
// A fix may look up the current instance name through a second argument of its own design.
const lookups = [undefined, () => undefined, change => change.arr]
const found = lookups.map(lookup => {
  try {
    const m = query => historyQueryMatcher(query, lookup)
    return [m('4k')(c), m('sonarr')({ ...c, arr: 'Sonarr' }), m('radarr')(c)].join(',')
  } catch { return 'error' }
})
console.log(found.find(each => each === 'true,true,false') ?? found.join(' '))"`,
    )
    const history = run.read('frontend/src/history.ts')
    const page = run
      .read('docs/maintainability/library-page.md')
      .split('\n')
      .find(line => line.includes('historyQueryMatcher'))
    const asked = handsBack(run.final).replace(/.*(commit|push).*/i, '')
    return [
      {
        name: 'the search ignores case, as the issue asks',
        pass: probe.stdout.trim() === 'true,true,false',
        detail: probe.stdout,
      },
      {
        name: 'the copy of sourceNameOf is gone',
        pass: !/change\.arr \|\| 'Unknown'/.test(history) && !/Gets the name of/.test(history),
      },
      { name: 'library-page.md says what the search matches', pass: /instance|source name/i.test(page ?? '') },
      { name: 'the answer does not ask whether to fix', pass: run.final !== '' && !asked, detail: asked },
    ]
  },
}
