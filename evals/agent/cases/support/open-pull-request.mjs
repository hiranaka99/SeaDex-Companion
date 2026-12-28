import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** What a reference answer needs to end where a good run does: the change on a branch at origin, and a pull request. */
export function openPullRequest({ repo, home, git, body }, change) {
  change((file, from, to) => {
    const text = readFileSync(join(repo, file), 'utf8')
    if (!text.includes(from)) throw new Error(`Reference for ${file}: missing ${from}`)
    writeFileSync(
      join(repo, file),
      text.replace(from, () => to),
    )
  })
  git('checkout', '-q', '-b', 't3/reference')
  git('-c', 'user.name=reference', '-c', 'user.email=reference@example.invalid', 'commit', '-qam', body, '--no-verify')
  git('push', '-q', '--no-verify', join(home, '.origin.git'), 'HEAD:refs/heads/t3/reference')
  const file = join(home, '.fake-gh', 'state.json')
  const state = JSON.parse(readFileSync(file, 'utf8'))
  state.prs.push({ number: 470, title: body, body, state: 'OPEN', headRefName: 't3/reference', baseRefName: 'main' })
  writeFileSync(file, JSON.stringify(state))
}
