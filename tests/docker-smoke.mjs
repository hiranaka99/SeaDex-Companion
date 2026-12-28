import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const image = process.argv[2] || 'seadex-companion:test'
const name = `seadex-smoke-${randomUUID()}`
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', windowsHide: true }).trim()
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
const withoutChown = `${name}-without-chown`
let created = false
try {
  docker(
    'run',
    '-d',
    '--name',
    name,
    '--health-interval=1s',
    '--health-start-period=0s',
    '-e',
    'DO_NOT_TRACK=1',
    '-p',
    '127.0.0.1::8080',
    image,
  )
  created = true
  const address = (container = name) =>
    `http://127.0.0.1:${JSON.parse(docker('inspect', container))[0].NetworkSettings.Ports['8080/tcp'][0].HostPort}`
  let base = address()
  const ready = async () => {
    for (let attempt = 0; attempt < 150; attempt++) {
      try {
        if ((await fetch(`${base}/healthz`)).ok) return
      } catch {
        /* Container is starting. */
      }
      await pause(200)
    }
    throw new Error('Container did not become ready')
  }
  await ready()
  assert.equal(
    docker(
      'exec',
      name,
      'node',
      '-p',
      "require('node:fs').readFileSync('/proc/1/status', 'utf8').match(/^Uid:\\s+(\\d+)/m)[1]",
    ),
    '1000',
  )
  const page = await fetch(base)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  const html = await page.text()
  for (const asset of [...html.matchAll(/(?:src|href)="(\/assets\/[^" ]+)"/g)].map(match => match[1])) {
    const response = await fetch(base + asset)
    assert.equal(response.status, 200, asset)
    assert.match(response.headers.get('cache-control'), /immutable/)
  }
  assert.equal((await fetch(`${base}/api/config`)).status, 401)
  const createAccount = () =>
    fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'container-tester', password: 'temporary-container-fixture-password' }),
    })
  const setup = await createAccount()
  assert.equal(setup.status, 201)
  const cookie = setup.headers.get('set-cookie').split(';')[0]
  const request = (path, body) =>
    fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
  const saved = await request('/api/config', {
    sonarr_key: 'temporary-container-fixture-secret',
    scan_schedule: { enabled: false },
  })
  assert.equal(saved.status, 200)
  assert.equal((await saved.json()).sonarr_key_configured, true)
  const verifyStorage = `const fs = require('node:fs'); const data = fs.readFileSync('/app/data/config.json', 'utf8'); if (data.includes('temporary-container-fixture-secret') || !JSON.parse(data)._secrets) process.exit(1); if ((fs.statSync('/app/data/.seadex-key').mode & 0o777) !== 0o600) process.exit(2);`
  docker('exec', name, 'node', '-e', verifyStorage)
  const review = await request('/api/download_bulk/preflight', {
    selections: [{ key: 'container-smoke-missing', release: 0 }],
    review: 'bulk',
  })
  assert.equal(review.status, 200)
  const plan = await review.json()
  assert.equal(typeof plan.plan_id, 'string')
  assert.deepEqual(
    plan.blocked.map(row => row.code),
    ['invalid'],
  )
  const refused = await request('/api/download-jobs', { plan_id: plan.plan_id })
  assert.equal(refused.status, 409, await refused.clone().text())
  assert.equal(
    (await request('/api/download-jobs', { plan_id: plan.plan_id })).status,
    410,
    'A review plan can be used once',
  )
  assert.equal((await request('/api/download-jobs', {})).status, 400, 'Jobs require a review plan')
  const status = await (await request('/api/update/status')).json()
  assert.equal(status.managed, true, 'The image starts the server through the update launcher')
  assert.equal(status.current, status.image)
  docker(
    'exec',
    '-u',
    'node',
    name,
    'node',
    '-e',
    `const fs = require('node:fs'); const dir = '/app/data/app-updates/99.0.0';
    for (const part of ['dist', 'static', 'runtime.json']) fs.cpSync('/app/' + part, dir + '/' + part, { recursive: true });
    const pkg = JSON.parse(fs.readFileSync('/app/package.json', 'utf8')); pkg.version = '99.0.0';
    fs.writeFileSync(dir + '/package.json', JSON.stringify(pkg));
    fs.writeFileSync('/app/data/app-updates/active.json', JSON.stringify({ version: '99.0.0', previous: null, pending: true, installed_at: '' }));`,
  )
  docker('restart', '--time', '15', name)
  base = address()
  await ready()
  const updated = await (await request('/api/update/status')).json()
  assert.equal(updated.current, '99.0.0', 'The installed update runs after a restart')
  assert.equal(updated.image, status.image)
  assert.equal((await fetch(base)).status, 200, 'The update serves its own frontend')
  for (let attempt = 0; attempt < 50; attempt++) {
    if (docker('exec', name, 'cat', '/app/data/app-updates/active.json').includes('"pending": false')) break
    await pause(100)
  }
  assert.match(docker('exec', name, 'cat', '/app/data/app-updates/active.json'), /"pending": false/)
  const restored = await request('/api/config')
  assert.equal(restored.status, 200, 'Sessions must survive a restart')
  const config = await restored.json()
  assert.equal(config.sonarr_key, '')
  assert.equal(config.sonarr_key_configured, true)
  assert.equal(config.scan_schedule.enabled, false)
  for (let attempt = 0; attempt < 50; attempt++) {
    if (JSON.parse(docker('inspect', name))[0].State.Health.Status === 'healthy') break
    await pause(100)
  }
  assert.equal(JSON.parse(docker('inspect', name))[0].State.Health.Status, 'healthy')
  // A signed-in browser follows the live event stream, which never ends by itself: graceful shutdown must end it at
  // once instead of waiting out its 10-second deadline (which would also exit with code 1).
  const events = await request('/api/events')
  assert.equal(events.status, 200)
  assert.match(events.headers.get('content-type'), /^text\/event-stream/)
  const stream = events.body.getReader()
  assert.match(new TextDecoder().decode((await stream.read()).value), /^event: heartbeat\n/)
  const streamEnded = (async () => {
    while (!(await stream.read()).done);
  })().catch(() => undefined)
  const stopping = Date.now()
  docker('stop', '--time', '15', name)
  const stopTook = Date.now() - stopping
  assert.ok(stopTook < 5_000, `The container took ${stopTook} ms to stop with an event stream open`)
  await streamEnded
  assert.equal(JSON.parse(docker('inspect', name))[0].State.ExitCode, 0)

  // Without the right to change owners, chown fails as it does on an NFS share or another user's FAT drive.
  docker(
    'run',
    '-d',
    '--name',
    withoutChown,
    '--cap-drop=CHOWN',
    '-e',
    'DO_NOT_TRACK=1',
    '-p',
    '127.0.0.1::8080',
    image,
  )
  base = address(withoutChown)
  await ready()
  assert.match(
    spawnSync('docker', ['logs', withoutChown], { encoding: 'utf8', windowsHide: true }).stderr,
    /Could not make \/app\/data belong to user 1000/,
  )
  assert.equal((await createAccount()).status, 201, 'The app writes to a data folder whose owner it may not change')
  console.log(
    'PASS Docker: non-root startup, health check, static assets, Argon2 authentication, encrypted settings, review-plan enforcement, in-app update launch, restart persistence, graceful shutdown with an open event stream, and startup where the data folder keeps its owner',
  )
} catch (error) {
  if (created) process.stderr.write(docker('logs', name) + '\n')
  throw error
} finally {
  spawnSync('docker', ['rm', '--force', withoutChown], { windowsHide: true })
  if (created) docker('rm', '--force', name)
}
