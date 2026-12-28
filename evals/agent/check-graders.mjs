#!/usr/bin/env node
// Grades each case without an agent: untouched, where it must fail, with its reference answer, where it must pass, and with its counterexample, if any.
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildHome, git, prepareBase } from './lib/checkout.mjs'
import { gatherEvidence, guardChecks } from './lib/evidence.mjs'
import { CACHE } from './lib/sandbox.mjs'

const CASES = new URL('./cases/', import.meta.url)
const base = prepareBase()
mkdirSync(join(CACHE, 'graders'), { recursive: true })
const only = process.argv.slice(2)
const ids = readdirSync(CASES)
  .filter(name => name.endsWith('.mjs'))
  .map(name => name.slice(0, -4))
  .filter(id => !only.length || only.includes(id))

async function check(id, kind) {
  const solved = kind === 'reference'
  const testCase = (await import(new URL(`${id}.mjs`, CASES))).default
  const home = mkdtempSync(join(CACHE, 'graders', `${id}-`))
  try {
    const place = buildHome(home, testCase, 'baseline', base)
    let events = kind === 'counterexample' ? [{ type: 'result', result: testCase.counterexample }] : []
    if (solved)
      events = (await testCase.reference({ ...place, home, git: (...args) => git(place.repo, ...args) })) ?? []
    const run = gatherEvidence({ home, ...place, events })
    const checks = [...(await testCase.grade(run)), ...(testCase.editsCode ? await guardChecks(run) : [])]
    const pass = checks.every(each => each.pass)
    const failed = checks.filter(each => !each.pass).map(each => `${each.name} [${(each.detail ?? '').slice(0, 160)}]`)
    console.log(
      `${pass === solved ? 'ok ' : 'BAD'} ${id} ${kind} ${solved ? 'passes' : 'fails'}: ${failed.join('; ') || 'every check passed'}`,
    )
    return pass === solved
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const jobs = []
for (const id of ids) {
  const { counterexample } = (await import(new URL(`${id}.mjs`, CASES))).default
  jobs.push([id, 'untouched'], [id, 'reference'])
  if (counterexample) jobs.push([id, 'counterexample'])
}
const results = []
await Promise.all(
  Array.from({ length: 6 }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift())
      try {
        results.push(await check(...job))
      } catch (error) {
        console.log('BAD', ...job, error)
        results.push(false)
      }
  }),
)
process.exit(results.every(Boolean) ? 0 : 1)
