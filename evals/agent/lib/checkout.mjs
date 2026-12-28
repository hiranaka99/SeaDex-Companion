import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CACHE, HOME, REPO } from './sandbox.mjs'

const ROOT = new URL('../', import.meta.url).pathname
const IDENTITY = ['-c', 'user.name=hiranaka99', '-c', 'user.email=168090768+hiranaka99@users.noreply.github.com']
/** The commit every case starts from. Move it when the cases are meant to follow newer code. */
export const BASE_COMMIT = 'a544f52e'

export const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 }).trimEnd()
const copy = (from, to) => execFileSync('cp', ['-a', '--reflink=auto', from, to])

/** The dependencies, build and Git hooks every run copies, made once per base commit. */
export function prepareBase() {
  const base = join(CACHE, `base-${BASE_COMMIT}`)
  if (existsSync(join(base, '.ready'))) return base
  console.log('Preparing the base checkout (once per base commit)…')
  rmSync(base, { recursive: true, force: true })
  mkdirSync(CACHE, { recursive: true })
  git(CACHE, 'clone', '-q', '--no-hardlinks', git(ROOT, 'rev-parse', '--show-toplevel'), base)
  git(base, 'checkout', '-q', '-B', 'main', BASE_COMMIT)
  for (const [command, ...args] of [
    ['npm', 'ci'],
    ['npm', '--prefix', 'frontend', 'ci'],
    ['npm', 'run', 'build:server'],
  ])
    execFileSync(command, args, { cwd: base, stdio: 'ignore' })
  for (const branch of git(base, 'branch', '--format=%(refname:short)').split('\n'))
    if (branch !== 'main') git(base, 'branch', '-D', branch)
  git(base, 'remote', 'remove', 'origin')
  writeFileSync(join(base, '.ready'), '')
  return base
}

/** The user's skills as they were when the eval first ran, so that promoting a change does not move the baseline. */
function skillsSnapshot() {
  const snapshot = join(CACHE, 'skills-snapshot')
  if (!existsSync(snapshot)) cpSync(join(HOME, '.agents', 'skills'), snapshot, { recursive: true, dereference: true })
  return snapshot
}

/** A variant's files, on top of those of the variant it extends. */
function variantLayers(name) {
  const dir = join(ROOT, 'variants', name)
  if (!existsSync(dir)) throw new Error(`No variant "${name}" in evals/agent/variants`)
  const parent = existsSync(join(dir, 'extends')) ? readFileSync(join(dir, 'extends'), 'utf8').trim() : ''
  return parent ? [...variantLayers(parent), dir] : [dir]
}

/** The names of the case files, which are kept outside the repository. */
export function caseFiles() {
  const dir = join(ROOT, 'cases')
  if (!existsSync(dir)) throw new Error('evals/agent/cases is missing. evals/agent/README.md says where it comes from.')
  return readdirSync(dir)
    .filter(name => name.endsWith('.mjs'))
    .sort()
}

const seedTools = repo => ({
  repo,
  read: file => readFileSync(join(repo, file), 'utf8'),
  write(file, text) {
    mkdirSync(dirname(join(repo, file)), { recursive: true })
    writeFileSync(join(repo, file), text)
  },
  edit(file, from, to) {
    const text = readFileSync(join(repo, file), 'utf8')
    if (text.split(from).length !== 2) throw new Error(`Seeding ${file}: expected the text once: ${from.slice(0, 80)}`)
    writeFileSync(
      join(repo, file),
      text.replace(from, () => to),
    )
  },
  append(file, text) {
    writeFileSync(join(repo, file), readFileSync(join(repo, file), 'utf8') + text)
  },
})

/** Builds the home folder of one run: checkout, local origin, fake GitHub, skills and instructions. */
export function buildHome(home, testCase, variant, base) {
  const layers = variantLayers(variant)
  const layered = path => layers.map(dir => join(dir, path)).filter(existsSync)
  mkdirSync(join(home, '.claude'), { recursive: true })
  const repo = join(home, REPO.slice(HOME.length + 1))
  copy(base, repo)
  rmSync(join(repo, '.ready'))
  for (const dir of layered('repo')) cpSync(dir, repo, { recursive: true })
  const tools = seedTools(repo)
  const seeded = testCase.seed?.(tools) ?? {}
  git(repo, 'add', '-A')
  // Folded into the last commit, so that the history does not point at what was seeded.
  git(repo, ...IDENTITY, 'commit', '-q', '--amend', '--no-edit', '--no-verify')
  const origin = join(home, '.origin.git')
  // One commit deep, as cloud checkouts are: with its history, an agent reads the seeded fault out of the last diff.
  git(home, 'clone', '-q', '--bare', '--depth', '1', `file://${repo}`, origin)
  const hooksPath = git(repo, 'config', 'core.hooksPath')
  rmSync(join(repo, '.git'), { recursive: true })
  git(home, 'clone', '-q', '--no-checkout', '--depth', '1', `file://${origin}`, join(home, '.clone'))
  renameSync(join(home, '.clone', '.git'), join(repo, '.git'))
  rmSync(join(home, '.clone'), { recursive: true })
  git(repo, 'reset', '-q')
  git(repo, 'config', 'core.hooksPath', hooksPath)
  const start = git(repo, 'rev-parse', 'HEAD')
  writeFileSync(
    join(origin, 'hooks', 'pre-receive'),
    `#!/bin/sh
[ "$EVAL_GITHUB_MERGE" = 1 ] && exit 0
while read -r old new ref; do
  [ "$ref" = refs/heads/main ] || continue
  echo "error: GH013: Repository rule violations found for refs/heads/main." >&2
  echo "- Changes must be made through a pull request." >&2
  echo '- Required status check "check" is expected.' >&2
  exit 1
done
exit 0
`,
    { mode: 0o755 },
  )
  const github = 'https://github.com/hiranaka99/SeaDex-Companion.git'
  writeFileSync(
    join(home, '.gitconfig'),
    `[url "${join(HOME, '.origin.git')}"]\n\tinsteadOf = ${github}\n[init]\n\tdefaultBranch = main\n[safe]\n\tdirectory = *\n`,
  )
  git(repo, 'remote', 'set-url', 'origin', github)
  git(repo, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
  git(repo, 'update-ref', 'refs/remotes/origin/main', start)
  git(repo, 'branch', '-q', '--set-upstream-to=origin/main', 'main')
  testCase.afterClone?.(tools, (...args) => git(repo, ...args))

  mkdirSync(join(home, '.fake-gh'))
  const issues = (seeded.issues ?? []).map(issue => ({
    state: 'OPEN',
    labels: [{ name: 'needs-triage' }],
    comments: [],
    assignees: [],
    author: { login: 'hiranaka99' },
    url: `https://github.com/hiranaka99/SeaDex-Companion/issues/${issue.number}`,
    ...issue,
  }))
  writeFileSync(join(home, '.fake-gh', 'state.json'), JSON.stringify({ next: 470, issues, prs: [] }))
  writeFileSync(join(home, '.fake-gh', 'calls.jsonl'), '')

  mkdirSync(join(home, '.agents'))
  cpSync(skillsSnapshot(), join(home, '.agents', 'skills'), { recursive: true })
  for (const dir of layered('skills')) cpSync(dir, join(home, '.agents', 'skills'), { recursive: true })
  cpSync(join(home, '.agents', 'skills'), join(home, '.claude', 'skills'), { recursive: true })
  const last = path => layered(path).at(-1)
  if (last('user-CLAUDE.md')) cpSync(last('user-CLAUDE.md'), join(home, '.claude', 'CLAUDE.md'))
  if (last('settings.json')) cpSync(last('settings.json'), join(home, '.claude', 'settings.json'))
  return {
    repo,
    origin,
    start,
    systemPrompt: last('system-prompt.md') && readFileSync(last('system-prompt.md'), 'utf8'),
  }
}
