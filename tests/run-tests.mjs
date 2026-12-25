import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { holdCheckoutLock, npm } from './checkout-lock.mjs'

const filters = process.argv.slice(2)
const repeat = Number(process.env.TEST_REPEAT ?? 1)
if (!Number.isInteger(repeat) || repeat < 1) {
  console.error(`TEST_REPEAT must be a whole number of runs, not "${process.env.TEST_REPEAT}".`)
  process.exit(2)
}

const skipBuild = process.env.SKIP_BUILD === '1'
if (!skipBuild) {
  holdCheckoutLock('npm test')
  npm('run', 'build:server')
}

const all = readdirSync('dist/tests').filter(
  file => file.endsWith('.test.js') && existsSync(join('tests', file.replace(/\.js$/, '.ts'))),
)
const chosen = filters.length ? all.filter(file => filters.some(filter => file.includes(filter))) : all
if (!chosen.length) {
  console.error(`No test file name contains ${filters.map(filter => `"${filter}"`).join(' or ')}.`)
  process.exit(2)
}

const requestedWorkers = process.env.TEST_WORKERS ? Number(process.env.TEST_WORKERS) : undefined
if (requestedWorkers !== undefined && (!Number.isInteger(requestedWorkers) || requestedWorkers < 1)) {
  console.error(`TEST_WORKERS must be a positive integer, not "${process.env.TEST_WORKERS}".`)
  process.exit(2)
}
const workerCount = Math.min(requestedWorkers ?? Math.min(availableParallelism(), 4), chosen.length)
const reporter = process.env.TEST_REPORTER ? [`--test-reporter=${process.env.TEST_REPORTER}`] : []
const quiet = reporter.length > 0
// A test still waiting after 30 seconds (the slowest take about 2) fails by name, and the run then exits even if a
// timer or server it left behind would keep the process alive, so a stuck test cannot hang the whole run.
const hangGuard = ['--test-timeout=30000', '--test-force-exit']
// Files in a worker share one process, so the leak guard fails a test that leaves a listener behind for the next one.
const leakGuard = ['--import', './dist/tests/support/leak-guard.js']

// Files that spawn subprocesses, hash with Argon2, or run large replays dominate wall time; seed them onto separate
// workers before balancing the rest by compiled file size.
const HEAVY_WEIGHTS = new Map([
  ['seadex-listing.test.js', 360_000],
  ['server-log.test.js', 340_000],
  ['in-app-updates.test.js', 300_000],
  ['download-tracking.test.js', 280_000],
  ['usenet-search-sweep.test.js', 240_000],
  ['anilist-integration.test.js', 220_000],
  ['usenet-prefetch.test.js', 200_000],
  ['event-stream.test.js', 190_000],
  ['frontend-live-events.test.js', 170_000],
  ['qbittorrent-controls.test.js', 160_000],
  ['usenet-providers.test.js', 150_000],
  ['seadex-replay-library.test.js', 140_000],
  ['qbittorrent-storage.test.js', 130_000],
  ['download-submission-concurrency.test.js', 110_000],
  ['file-names.test.js', 110_000],
  ['http-caching.test.js', 110_000],
])

function partition(files, count) {
  if (count <= 1) return [files]
  const weighted = files
    .map(file => ({
      file,
      weight: HEAVY_WEIGHTS.get(file) ?? statSync(join('dist', 'tests', file)).size,
    }))
    .sort((left, right) => right.weight - left.weight)
  const buckets = Array.from({ length: count }, () => ({ weight: 0, files: [] }))
  for (const item of weighted) {
    let lightest = buckets[0]
    for (let index = 1; index < buckets.length; index++) {
      if (buckets[index].weight < lightest.weight) lightest = buckets[index]
    }
    lightest.files.push(item.file)
    lightest.weight += item.weight
  }
  return buckets.map(bucket => bucket.files).filter(bucket => bucket.length > 0)
}

const appLog = /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \[(?:INFO|WARNING|ERROR)\] .*$/

async function runWorker(workerFiles, buffered) {
  // Persistence and scheduling tests must never read or clear the user's live data, and parallel workers must not
  // share a DATA_DIR.
  const dataDir = mkdtempSync(join(tmpdir(), 'seadex-tests-'))
  const paths = workerFiles.map(file => join('dist', 'tests', file))
  try {
    const child = spawn(
      process.execPath,
      ['--test', '--experimental-test-isolation=none', ...leakGuard, ...hangGuard, ...reporter, ...paths],
      {
        env: { ...process.env, DATA_DIR: dataDir, NODE_ENV: 'test' },
        stdio: quiet || buffered ? ['inherit', 'pipe', 'pipe'] : 'inherit',
        windowsHide: true,
      },
    )
    let out = ''
    let err = ''
    if (quiet) {
      for (const [from, to] of [
        [child.stdout, process.stdout],
        [child.stderr, process.stderr],
      ])
        createInterface({ input: from, crlfDelay: Infinity }).on('line', line => {
          const kept = line.replace(appLog, '')
          if (kept || !line) to.write(`${kept}\n`)
        })
    } else if (buffered) {
      child.stdout.setEncoding('utf8').on('data', chunk => {
        out += chunk
      })
      child.stderr.setEncoding('utf8').on('data', chunk => {
        err += chunk
      })
    }
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', status => resolve(status ?? 1))
    })
    if (buffered) {
      if (out) process.stdout.write(out)
      if (err) process.stderr.write(err)
    }
    return code
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

async function runOnce() {
  const shards = partition(chosen, workerCount)
  if (shards.length === 1) return runWorker(shards[0], false)
  const codes = await Promise.all(shards.map(shard => runWorker(shard, !quiet)))
  return codes.find(code => code !== 0) ?? 0
}

for (let run = 1; run <= repeat; run++) {
  process.exitCode = await runOnce()
  if (process.exitCode !== 0) {
    if (repeat > 1) console.error(`Run ${run} of ${repeat} failed.`)
    break
  }
  if (repeat > 1) console.log(`Run ${run} of ${repeat} passed.`)
}
