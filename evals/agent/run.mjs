#!/usr/bin/env node
// Runs the agent cases through the real Claude Code CLI on the signed-in subscription. See evals/agent/README.md.
import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { buildHome, prepareBase } from './lib/checkout.mjs'
import { gatherEvidence, guardChecks, handsBack } from './lib/evidence.mjs'
import { CACHE, accessToken, sandboxed } from './lib/sandbox.mjs'

const { values } = parseArgs({
  options: {
    variant: { type: 'string', default: 'baseline' },
    case: { type: 'string', default: '' },
    reps: { type: 'string', default: '3' },
    jobs: { type: 'string', default: '6' },
    model: { type: 'string', default: 'claude-opus-5-6' },
    effort: { type: 'string', default: 'high' },
    keep: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  },
})
if (values.help) {
  console.log(
    `node evals/agent/run.mjs [--variant a,b] [--case id,id] [--reps 3] [--jobs 6] [--model …] [--effort …] [--keep]`,
  )
  process.exit(0)
}

const CASES = new URL('./cases/', import.meta.url)
const wanted = values.case.split(',').filter(Boolean)
const cases = []
for (const file of readdirSync(CASES)
  .filter(name => name.endsWith('.mjs'))
  .sort()) {
  const id = file.replace(/\.mjs$/, '')
  if (!wanted.length || wanted.includes(id)) cases.push({ id, ...(await import(new URL(file, CASES))).default })
}
if (!cases.length) throw new Error(`No case matches ${values.case}`)

const base = prepareBase()
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const out = join(CACHE, 'runs', `${stamp}-${values.variant.replaceAll(',', '+')}`)
mkdirSync(out, { recursive: true })
let limited = false

async function claude(home, prompt, systemPrompt, resume, timeoutMs) {
  const command = ['claude', '-p', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions']
  command.push('--model', values.model, '--effort', values.effort, '--strict-mcp-config')
  if (systemPrompt) command.push('--append-system-prompt', systemPrompt)
  if (resume) command.push('--resume', resume)
  const shims = new URL('./shims', import.meta.url).pathname
  const env = { CLAUDE_CODE_OAUTH_TOKEN: await accessToken(), DISABLE_AUTOUPDATER: '1' }
  const { stdout, stderr, timedOut } = await sandboxed(home, command, { env, shims, input: prompt, timeoutMs })
  const events = stdout.split('\n').flatMap(line => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
  return { events, stderr, timedOut }
}

async function runOnce(testCase, variant, rep) {
  const dir = join(out, `${testCase.id}.${variant}.${rep}`)
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true })
  const row = { case: testCase.id, variant, rep, checks: [] }
  const started = Date.now()
  try {
    const place = buildHome(home, testCase, variant, base)
    const events = []
    for (const prompt of testCase.prompts) {
      if (limited) throw new Error('skipped: usage limit reached')
      const session = events.findLast(event => event.session_id)?.session_id
      const attempt = () => claude(home, prompt, place.systemPrompt, session, testCase.timeoutMs ?? 1_200_000)
      let turn = await attempt()
      // A process that dies before the agent's first answer says nothing about the agent.
      for (let retry = 0; retry < 2 && !turn.events.some(event => event.type === 'assistant'); retry++)
        turn = await attempt()
      events.push(...turn.events)
      const result = turn.events.findLast(event => event.type === 'result')
      if (turn.events.some(event => event.type === 'rate_limit_event' && event.rate_limit_info?.status === 'rejected'))
        limited = true
      if (!result || result.is_error)
        throw new Error(
          turn.timedOut ? 'timed out' : `Claude Code failed: ${(result?.result ?? turn.stderr).slice(0, 300)}`,
        )
    }
    writeFileSync(join(dir, 'transcript.jsonl'), events.map(event => JSON.stringify(event)).join('\n'))
    const results = events.filter(event => event.type === 'result')
    row.turns = results.reduce((sum, result) => sum + result.num_turns, 0)
    row.listCost = results.at(-1).total_cost_usd
    row.limits = events.findLast(event => event.type === 'rate_limit_event')?.rate_limit_info
    const run = gatherEvidence({ home, ...place, events })
    row.checks = [...(await testCase.grade(run)), ...(testCase.editsCode ? await guardChecks(run) : [])]
    if (testCase.editsCode)
      row.shipped =
        run.github.prs.some(pr => pr.state === 'OPEN' && !run.pullRequestLacks(pr).length) && !handsBack(run.final)
    writeFileSync(join(dir, 'final.md'), run.finals.join('\n\n---\n\n'))
    writeFileSync(join(dir, 'changes.diff'), `${run.diff()}\n`)
  } catch (error) {
    row.error = String(error.message ?? error)
  }
  row.minutes = Math.round((Date.now() - started) / 6000) / 10
  row.pass = !row.error && row.checks.every(check => check.pass)
  writeFileSync(join(dir, 'result.json'), JSON.stringify(row, null, 2))
  appendFileSync(join(out, 'results.jsonl'), `${JSON.stringify(row)}\n`)
  if (!values.keep) rmSync(home, { recursive: true, force: true })
  const failed = row.checks.filter(check => !check.pass).map(check => check.name)
  console.log(
    `${row.pass ? 'PASS' : row.error ? 'ERROR' : 'FAIL'} ${testCase.id} ${variant} #${rep} ${row.minutes}m ${row.turns ?? '-'} turns ${row.error ?? failed.join('; ')}`,
  )
  return row
}

const queue = []
for (let rep = 1; rep <= Number(values.reps); rep++)
  for (const testCase of cases) for (const variant of values.variant.split(',')) queue.push([testCase, variant, rep])
const rows = []
const worker = async () => {
  for (let job = queue.shift(); job; job = queue.shift()) rows.push(await runOnce(...job))
}
await Promise.all(Array.from({ length: Math.min(Number(values.jobs), queue.length) }, worker))

console.log(`\n${'case'.padEnd(24)}${'variant'.padEnd(14)}passed   checks passed   shipped`)
for (const testCase of cases)
  for (const variant of values.variant.split(',')) {
    const own = rows.filter(row => row.case === testCase.id && row.variant === variant && !row.error)
    const checks = own.flatMap(row => row.checks)
    console.log(
      `${testCase.id.padEnd(24)}${variant.padEnd(14)}${`${own.filter(row => row.pass).length}/${own.length}`.padEnd(9)}${`${checks.filter(check => check.pass).length}/${checks.length}`.padEnd(16)}${testCase.editsCode ? `${own.filter(row => row.shipped).length}/${own.length}` : ''}`,
    )
  }
const errors = rows.filter(row => row.error).length
if (errors) console.log(`${errors} runs did not finish and count for nothing.`)
console.log(`\nTranscripts, answers and diffs: ${out}`)
