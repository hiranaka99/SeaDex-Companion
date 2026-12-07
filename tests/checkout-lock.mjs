import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

// `npm test` and `npm run test:browser` both rebuild `dist/` and then run from it. Two of them at once in one checkout
// rebuild it under each other, and the run being overwritten fails with hundreds of timeouts and missing modules that
// say nothing about the code. So each holds this lock from its build until it ends, and a second one refuses to start.
const lockFile = 'dist/.test-run.lock'

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function holder() {
  try {
    return JSON.parse(readFileSync(lockFile, 'utf8'))
  } catch {
    return null
  }
}

/** Holds the checkout's test-run lock until this process exits, or exits with code 2 when a live run holds it. */
export function holdCheckoutLock(run) {
  mkdirSync('dist', { recursive: true })
  for (;;) {
    try {
      writeFileSync(lockFile, JSON.stringify({ pid: process.pid, run, started: new Date().toISOString() }), {
        flag: 'wx',
      })
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const other = holder()
      if (other && alive(other.pid)) {
        console.error(
          `"${other.run}" (pid ${other.pid}, started ${other.started}) is already running in this checkout. ` +
            'Wait for it to end and run this afterwards: two runs at once rebuild dist/ under each other and fail with timeouts.',
        )
        process.exit(2)
      }
      // A run that was killed leaves its lock behind; it holds nothing any more.
      rmSync(lockFile, { force: true })
    }
  }
  process.on('exit', () => {
    if (holder()?.pid === process.pid) rmSync(lockFile, { force: true })
  })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(130))
}

/** Runs `npm <args>` in the foreground and exits with its code when it fails. */
export function npm(...args) {
  // `npm_execpath` is npm's own script when this runs under an npm script; spawning it with node needs no shell.
  const result = process.env.npm_execpath
    ? spawnSync(process.execPath, [process.env.npm_execpath, ...args], { stdio: 'inherit', windowsHide: true })
    : spawnSync('npm', args, { stdio: 'inherit', shell: true, windowsHide: true })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
