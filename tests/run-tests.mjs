import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { holdCheckoutLock, npm } from './checkout-lock.mjs'

// `npm test -- episode-order release-actions` runs only the test files whose names contain one of the words.
// TEST_REPORTER picks node's test reporter (`dot` prints a dot per test and the failures in full). With a
// reporter set, the application's own log lines are left out of the output; the log file still gets them.
// TEST_REPEAT=200 runs the chosen files 200 times, each on fresh data, and stops at the first run that fails.
const filters = process.argv.slice(2)
const repeat = Number(process.env.TEST_REPEAT ?? 1)
if (!Number.isInteger(repeat) || repeat < 1) {
  console.error(`TEST_REPEAT must be a whole number of runs, not "${process.env.TEST_REPEAT}".`)
  process.exit(2)
}

holdCheckoutLock('npm test')
npm('run', 'build:server')

// The build never empties `dist`, so a test file deleted from `tests` leaves its compiled copy behind: only test
// files whose source still exists run.
const all = readdirSync('dist/tests').filter(
  file => file.endsWith('.test.js') && existsSync(join('tests', file.replace(/\.js$/, '.ts'))),
)
const chosen = filters.length ? all.filter(file => filters.some(filter => file.includes(filter))) : all
if (!chosen.length) {
  console.error(`No test file name contains ${filters.map(filter => `"${filter}"`).join(' or ')}.`)
  process.exit(2)
}
const reporter = process.env.TEST_REPORTER ? [`--test-reporter=${process.env.TEST_REPORTER}`] : []
const files = chosen.map(file => join('dist', 'tests', file))
const quiet = reporter.length > 0
// A test still waiting after 30 seconds (the slowest take about 2) fails by name, and the run then exits even if a
// timer or server it left behind would keep the process alive, so a stuck test cannot hang the whole run.
const hangGuard = ['--test-timeout=30000', '--test-force-exit']
// Every test file shares one process, so the leak guard fails a test that leaves a listener behind for the next one.
const leakGuard = ['--import', './dist/tests/support/leak-guard.js']

async function runOnce() {
  // Persistence and scheduling tests must never read or clear the user's live data.
  const dataDir = mkdtempSync(join(tmpdir(), 'seadex-tests-'))
  try {
    const child = spawn(
      process.execPath,
      ['--test', '--experimental-test-isolation=none', ...leakGuard, ...hangGuard, ...reporter, ...files],
      {
        // NODE_ENV=test makes the server freeze what it shares with read-only readers, so a test that modifies it fails.
        env: { ...process.env, DATA_DIR: dataDir, NODE_ENV: 'test' },
        stdio: quiet ? ['inherit', 'pipe', 'pipe'] : 'inherit',
        windowsHide: true,
      },
    )
    if (quiet) {
      // A line `server/logging.ts` writes ("2026-11-28 12:00:00 [INFO] …"), which can follow the reporter's dots.
      const appLog = /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \[(?:INFO|WARNING|ERROR)\] .*$/
      for (const [from, to] of [
        [child.stdout, process.stdout],
        [child.stderr, process.stderr],
      ])
        createInterface({ input: from, crlfDelay: Infinity }).on('line', line => {
          const kept = line.replace(appLog, '')
          if (kept || !line) to.write(`${kept}\n`)
        })
    }
    return await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', code => resolve(code ?? 1))
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

for (let run = 1; run <= repeat; run++) {
  process.exitCode = await runOnce()
  if (process.exitCode !== 0) {
    if (repeat > 1) console.error(`Run ${run} of ${repeat} failed.`)
    break
  }
  if (repeat > 1) console.log(`Run ${run} of ${repeat} passed.`)
}
