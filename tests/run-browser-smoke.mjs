import { spawnSync } from 'node:child_process'
import { holdCheckoutLock, npm } from './checkout-lock.mjs'

// The browser smoke test serves the built frontend with modules of the built server, so it builds both first, under the
// checkout's test-run lock (see `checkout-lock.mjs`).
holdCheckoutLock('npm run test:browser')
npm('run', 'build:server')
npm('--prefix', 'frontend', 'run', 'build')
const smoke = spawnSync(process.execPath, ['tests/browser-smoke.ts', ...process.argv.slice(2)], {
  stdio: 'inherit',
  windowsHide: true,
})
process.exitCode = smoke.status ?? 1
