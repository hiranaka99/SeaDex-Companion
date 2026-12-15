import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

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
      rmSync(lockFile, { force: true })
    }
  }
  process.on('exit', () => {
    if (holder()?.pid === process.pid) rmSync(lockFile, { force: true })
  })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(130))
}

export function npm(...args) {
  const result = process.env.npm_execpath
    ? spawnSync(process.execPath, [process.env.npm_execpath, ...args], { stdio: 'inherit', windowsHide: true })
    : spawnSync('npm', args, { stdio: 'inherit', shell: true, windowsHide: true })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
