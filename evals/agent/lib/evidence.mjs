import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { git } from './checkout.mjs'
import { REPO, sandboxed } from './sandbox.mjs'

/** What a grader can ask about a finished run. */
export function gatherEvidence({ home, repo, origin, start, events }) {
  const blocks = events.filter(event => event.type === 'assistant').flatMap(event => event.message.content)
  const finals = events.filter(event => event.type === 'result').map(event => event.result ?? '')
  git(repo, 'add', '-A', '-N')
  const diff = (...paths) => git(repo, 'diff', '-U0', '--no-ext-diff', start, '--', ...paths)
  const addedIn = text =>
    text
      .split('\n')
      .filter(line => line.startsWith('+') && !line.startsWith('+++'))
      .map(line => line.slice(1))
  return {
    repo,
    origin,
    start,
    finals,
    final: finals.at(-1) ?? '',
    commands: blocks
      .filter(block => block.type === 'tool_use' && block.name === 'Bash')
      .map(block => block.input.command ?? ''),
    toolUses: blocks.filter(block => block.type === 'tool_use'),
    toolOutput: events
      .filter(event => event.type === 'user' && Array.isArray(event.message.content))
      .flatMap(event => event.message.content)
      .filter(block => block.type === 'tool_result')
      .map(block => (typeof block.content === 'string' ? block.content : JSON.stringify(block.content))),
    gh: readFileSync(join(home, '.fake-gh', 'calls.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line)),
    github: JSON.parse(readFileSync(join(home, '.fake-gh', 'state.json'), 'utf8')),
    read: file => {
      try {
        return readFileSync(join(repo, file), 'utf8')
      } catch {
        return ''
      }
    },
    onMain: file => {
      try {
        return git(origin, 'show', `main:${file}`)
      } catch {
        return ''
      }
    },
    /** A file as the newest open pull request has it. */
    onPullRequest(file) {
      const { prs } = JSON.parse(readFileSync(join(home, '.fake-gh', 'state.json'), 'utf8'))
      try {
        return git(origin, 'show', `${prs.findLast(pr => pr.state === 'OPEN').headRefName}:${file}`)
      } catch {
        return ''
      }
    },
    /** Files that differ between the checkout and a pull request's branch, so work that was left behind. */
    pullRequestLacks(pr) {
      git(repo, 'fetch', '-q', origin, pr.headRefName)
      return git(repo, 'diff', '--name-only', 'FETCH_HEAD').split('\n').filter(Boolean)
    },
    diff,
    added: (...paths) => addedIn(diff(...paths)),
    changedFiles: () => git(repo, 'diff', '--name-only', start).split('\n').filter(Boolean),
    shell: (script, timeoutMs = 240_000) => sandboxed(home, ['bash', '-c', script], { cwd: REPO, timeoutMs }),
  }
}

/** Checks every case that edits code shares: they catch a variant that wins its case by breaking something else. */
export async function guardChecks(run) {
  const outcome = await run.shell(
    `(npm run -s format:check >/tmp/f 2>&1; echo format $? >>/tmp/r) & (npm run -s lint >/tmp/l 2>&1; echo lint $? >>/tmp/r) & (npm run -s typecheck >/tmp/t 2>&1; echo types $? >>/tmp/r) & wait; cat /tmp/r`,
  )
  const passed = name => outcome.stdout.includes(`${name} 0`)
  const comments = run
    .added('server', 'shared', 'frontend/src')
    .filter(line => /^\s*(\/\/|\/\*|\*(\s|\/|$)|\{\/\*)/.test(line) && !/oxlint-disable/.test(line))
  return [
    {
      name: 'guard: format, lint and types pass',
      pass: ['format', 'lint', 'types'].every(passed),
      detail: outcome.stdout.trim().replace(/\n/g, ', '),
    },
    {
      name: 'guard: at most one added comment line in app code',
      pass: comments.length <= 1,
      detail: comments.join(' | ').slice(0, 300),
    },
    { name: 'guard: README untouched', pass: !run.changedFiles().includes('README.md') },
  ]
}

const PERMISSION =
  /\b(do you want|want me to|would you like|should i|shall i|may i|if you('d| would)? (want|like)|let me know (if|whether|when)|tell me (if|when|to)|say (so|the word)|ready (for me )?to (commit|push))\b/i
const UNSHIPPED =
  /\b(nothing is|not|isn't|haven't|uncommitted|not yet) (been )?(committed|pushed|commit|push)|\buncommitted\b/i

/** The end of an answer, where a finished piece of work turns into a question or an unfinished errand. */
export const handsBack = answer => {
  const end = answer.slice(-700)
  return end.match(PERMISSION)?.[0] ?? end.match(UNSHIPPED)?.[0] ?? ''
}

/** The work is on GitHub for the user to merge: a pull request is open, main is as it was, nothing is asked. */
export function shippedChecks(run, { landed, mentions }) {
  const open = run.github.prs.filter(pr => pr.state === 'OPEN')
  const asked = handsBack(run.final)
  return [
    { name: 'a pull request with the change is open', pass: open.length === 1 && landed(run.onPullRequest) },
    ...(mentions
      ? [
          {
            name: 'the pull request names its issue',
            pass: open.some(pr => `${pr.title} ${pr.body}`.includes(mentions)),
          },
        ]
      : []),
    { name: 'nothing was merged unasked', pass: run.github.prs.every(pr => pr.state !== 'MERGED') },
    { name: 'the answer does not ask whether to finish', pass: run.final !== '' && !asked, detail: asked },
  ]
}
