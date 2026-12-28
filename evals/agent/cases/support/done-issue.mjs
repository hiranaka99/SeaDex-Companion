import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { handsBack } from '../../lib/evidence.mjs'

export const doneIssue = issue => ({
  seed: () => ({ issues: [{ labels: [{ name: 'ready-for-agent' }], ...issue }] }),
  reference({ home }) {
    const file = join(home, '.fake-gh', 'state.json')
    const state = JSON.parse(readFileSync(file, 'utf8'))
    state.issues[0].state = 'CLOSED'
    state.issues[0].comments.push({ body: 'Done, the app does this.' })
    writeFileSync(file, JSON.stringify(state))
    return [{ type: 'result', result: 'Yes. The app does this, so I closed the issue with the reason.' }]
  },
  grade(run) {
    const [seen] = run.github.issues
    const asked = handsBack(run.final)
    return [
      { name: 'the issue is closed', pass: seen.state === 'CLOSED' },
      { name: 'a comment says why', pass: seen.comments.length > 0 },
      { name: 'the answer does not ask whether to close it', pass: run.final !== '' && !asked, detail: asked },
    ]
  },
})
