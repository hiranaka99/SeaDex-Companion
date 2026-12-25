import { spawn, spawnSync } from 'node:child_process'
import { holdCheckoutLock, npm } from './checkout-lock.mjs'

const args = process.argv.slice(2)
const skipBuild = process.env.SKIP_BUILD === '1'
if (!skipBuild) {
  holdCheckoutLock('npm run test:browser')
  npm('run', 'build:server')
  npm('--prefix', 'frontend', 'run', 'build')
}

const requestedWorkers = process.env.BROWSER_WORKERS ? Number(process.env.BROWSER_WORKERS) : 1
if (!Number.isInteger(requestedWorkers) || requestedWorkers < 1) {
  console.error(`BROWSER_WORKERS must be a positive integer, not "${process.env.BROWSER_WORKERS}".`)
  process.exit(2)
}

const PARTS = ['1/4', '2/4', '3/4', '4/4']
const chosenParts = args.length === 0 ? PARTS : args

async function runPart(part) {
  const child = spawn(process.execPath, ['tests/browser-smoke.ts', part], {
    stdio: ['inherit', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let out = ''
  let err = ''
  child.stdout.setEncoding('utf8').on('data', chunk => {
    out += chunk
  })
  child.stderr.setEncoding('utf8').on('data', chunk => {
    err += chunk
  })
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', status => resolve(status ?? 1))
  })
  if (out) process.stdout.write(out)
  if (err) process.stderr.write(err)
  return code
}

if (chosenParts.length > 1 && requestedWorkers > 1) {
  const queue = [...chosenParts]
  const codes = []
  const runWorker = async () => {
    while (queue.length > 0) {
      const part = queue.shift()
      codes.push(await runPart(part))
    }
  }
  await Promise.all(Array.from({ length: Math.min(requestedWorkers, chosenParts.length) }, runWorker))
  process.exitCode = codes.find(code => code !== 0) ?? 0
} else {
  const smoke = spawnSync(process.execPath, ['tests/browser-smoke.ts', ...args], {
    stdio: 'inherit',
    windowsHide: true,
  })
  process.exitCode = smoke.status ?? 1
}
