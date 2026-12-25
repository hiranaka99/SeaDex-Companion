import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import fs, {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { json } from 'node:stream/consumers'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, mock, test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { configRoutes } from '../server/config-routes.js'
import { HttpError } from '../server/http-error.js'
import { sendJson } from '../server/http-response.js'
import {
  activeFile,
  bundleDir,
  compareVersions,
  failureFile,
  readActiveBundle,
  updatesDir,
  writeJsonAtomic,
} from '../server/launcher.js'
import { claimOperation } from '../server/download-operation.js'
import { endInstallHold, onRestartRequest, updateInstalling } from '../server/lifecycle.js'
import { DATA_DIR } from '../server/paths.js'
import { routeTable } from '../server/router.js'
import {
  UPDATE_MANIFEST_ASSET,
  bundleAssetName,
  runtimeDifferences,
  type RuntimeIdentity,
} from '../server/runtime-identity.js'
import { createScanCoordinator, scanCoordinator } from '../server/scan-coordinator.js'
import { packTarGz, unpackTarGz } from '../server/tar.js'
import {
  APP_VERSION,
  checkForUpdates,
  installPlan,
  installUpdate,
  resetUpdateCheck,
  updateStatus,
} from '../server/updates.js'

const runtime: RuntimeIdentity = {
  format: 1,
  node: '24',
  image: 'a'.repeat(64),
  launcher: 'b'.repeat(64),
  dependencies: { '@node-rs/argon2': '2.2.2', '@node-rs/argon2-linux-x64-musl': '2.2.2', 'fast-xml-parser': '5.12.1' },
}

function withFirstName(archive: Buffer, name: string, type = '0'): Buffer {
  const tar = gunzipSync(archive)
  tar.fill(0, 0, 100)
  tar.write(name, 0)
  tar[156] = type.charCodeAt(0)
  tar.fill(' ', 148, 156)
  let sum = 0
  for (let index = 0; index < 512; index++) sum += tar[index]
  tar.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return gzipSync(tar)
}

describe('update bundle archives', () => {
  test('round-trip regular files, including long nested paths', async () => {
    const long = `static/assets/${'x'.repeat(120)}/chunk.js`
    const entries = [
      { path: 'package.json', data: Buffer.from('{"version":"1.2.3"}') },
      { path: long, data: Buffer.alloc(1500, 7) },
      { path: 'dist/server/empty.js', data: Buffer.alloc(0) },
    ]
    assert.deepEqual(await unpackTarGz(packTarGz(entries)), entries)
  })

  test('refuse paths outside the bundle, non-file entries and data that is not an archive', async () => {
    const archive = packTarGz([{ path: 'aaaaaaa', data: Buffer.from('x') }])
    for (const name of ['../escape', '/etc/passwd', 'dist/../../escape', 'C:/windows']) {
      await assert.rejects(unpackTarGz(withFirstName(archive, name)), /Unsafe archive path/, name)
    }
    await assert.rejects(unpackTarGz(withFirstName(archive, 'link', '2')), /Unsupported archive entry/)
    await assert.rejects(unpackTarGz(Buffer.from('not gzip')), /incorrect header check/)
    assert.throws(() => packTarGz([{ path: '../escape', data: Buffer.alloc(0) }]), /Unsafe archive path/)
  })
})

test('versions are ordered with each prerelease before its finished version', () => {
  const ordered = [
    '3.9.10',
    '4.0.0-alpha',
    '4.0.0-alpha.1',
    '4.0.0-alpha.beta',
    '4.0.0-beta.2',
    '4.0.0-beta.11',
    '4.0.0-rc.1',
    '4.0.0-rc-1',
    '4.0.0',
    '4.0.1-rc.1',
    '4.0.1',
    '4.0.10',
  ]
  for (const [a, left] of ordered.entries())
    for (const [b, right] of ordered.entries())
      assert.equal(Math.sign(compareVersions(left, right)), Math.sign(a - b), `${left} against ${right}`)
})

describe('deciding how a release installs', () => {
  test('explains each container change that needs a new image', () => {
    assert.deepEqual(runtimeDifferences(runtime, runtime), [])
    assert.deepEqual(runtimeDifferences(runtime, { ...runtime, node: '26', image: 'c'.repeat(64) }), [
      'Node.js changes from version 24 to 26.',
    ])
    assert.deepEqual(runtimeDifferences(runtime, { ...runtime, image: 'c'.repeat(64) }), [
      'The container base system or startup script changes.',
    ])
    assert.deepEqual(
      runtimeDifferences(runtime, {
        ...runtime,
        dependencies: {
          '@node-rs/argon2': '2.3.0',
          '@node-rs/argon2-linux-x64-musl': '2.3.0',
          'fast-xml-parser': '5.12.1',
          'new-package': '1.0.0',
        },
      }),
      ['Server dependencies change: @node-rs/argon2 2.2.2 → 2.3.0, new-package 1.0.0 (new).'],
    )
    assert.deepEqual(
      runtimeDifferences(runtime, {
        ...runtime,
        dependencies: { ...runtime.dependencies, '@node-rs/argon2-linux-x64-musl': '2.2.3' },
      }),
      ['Native server components change.'],
    )
    assert.deepEqual(runtimeDifferences(runtime, { format: 2 }), [
      'This release describes its container requirements in a newer format.',
    ])
  })

  test('chooses in-app, image, or unavailable', () => {
    const manifest = {
      format: 1,
      version: '9.9.9',
      bundle: { name: bundleAssetName('9.9.9'), size: 10, sha256: 'f'.repeat(64) },
      runtime,
    }
    const base = { latest: '9.9.9', managed: true, manifest, runtime }
    assert.deepEqual(installPlan(base), { mode: 'in_app', reasons: [] })
    assert.equal(installPlan({ ...base, managed: false }).mode, 'unavailable')
    assert.deepEqual(installPlan({ ...base, manifest: null }), {
      mode: 'image_required',
      reasons: ['This release does not include an in-app update package.'],
    })
    assert.equal(installPlan({ ...base, manifestError: 'HTTP 503' }).mode, 'unavailable')
    assert.equal(installPlan({ ...base, latest: '9.9.8' }).mode, 'unavailable', 'Manifest must describe the release')
    assert.equal(installPlan({ ...base, runtime: null }).mode, 'image_required')
    assert.deepEqual(installPlan({ ...base, runtime: { ...runtime, node: '22' } }), {
      mode: 'image_required',
      reasons: ['Node.js changes from version 22 to 24.'],
    })
  })
})

describe('installing an update from a release', () => {
  const imageRoot = mkdtempSync(join(tmpdir(), 'seadex-image-'))
  const originalFetch = globalThis.fetch
  const restoreEnv = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  const env = { launcher: process.env.SEADEX_LAUNCHER, imageRoot: process.env.SEADEX_IMAGE_ROOT }

  function release(
    options: {
      runtime?: RuntimeIdentity
      corrupt?: boolean
      withManifest?: boolean
      extra?: boolean
      packageVersion?: string
      bundleArrives?: () => Promise<void>
    } = {},
  ) {
    const version = '9.9.9'
    const bundleRuntime = options.runtime ?? runtime
    const archive = packTarGz([
      {
        path: 'package.json',
        data: Buffer.from(JSON.stringify({ version: options.packageVersion ?? version, type: 'module' })),
      },
      { path: 'runtime.json', data: Buffer.from(JSON.stringify(bundleRuntime)) },
      { path: 'dist/server/index.js', data: Buffer.from('// server\n') },
      { path: 'static/index.html', data: Buffer.from('<!doctype html>') },
      ...(options.extra ? [{ path: 'secrets.txt', data: Buffer.from('x') }] : []),
    ])
    const manifest = {
      format: 1,
      version,
      bundle: {
        name: bundleAssetName(version),
        size: archive.length,
        sha256: createHash('sha256')
          .update(options.corrupt ? 'tampered' : archive)
          .digest('hex'),
      },
      runtime: bundleRuntime,
    }
    const assets = [{ name: bundleAssetName(version), browser_download_url: 'https://github.com/download/bundle' }]
    if (options.withManifest !== false)
      assets.push({ name: UPDATE_MANIFEST_ASSET, browser_download_url: 'https://github.com/download/manifest' })
    globalThis.fetch = async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.endsWith('/bundle')) await options.bundleArrives?.()
      const body = url.endsWith('/latest')
        ? JSON.stringify({ tag_name: `v${version}`, html_url: 'https://github.com/release', assets })
        : url.endsWith('/manifest')
          ? JSON.stringify(manifest)
          : url.endsWith('/bundle')
            ? new Uint8Array(archive)
            : null
      if (body === null) return new Response('missing', { status: 404 })
      const response = new Response(body, { status: 200 })
      Object.defineProperty(response, 'url', { value: url })
      return response
    }
  }

  const staged = () => (existsSync(updatesDir(DATA_DIR)) ? readdirSync(updatesDir(DATA_DIR)) : [])

  beforeEach(() => {
    writeFileSync(join(imageRoot, 'package.json'), JSON.stringify({ version: APP_VERSION }))
    writeFileSync(join(imageRoot, 'runtime.json'), JSON.stringify(runtime))
    mkdirSync(join(imageRoot, 'node_modules'), { recursive: true })
    process.env.SEADEX_LAUNCHER = '1'
    process.env.SEADEX_IMAGE_ROOT = imageRoot
    rmSync(updatesDir(DATA_DIR), { recursive: true, force: true })
    resetUpdateCheck()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    restoreEnv('SEADEX_LAUNCHER', env.launcher)
    restoreEnv('SEADEX_IMAGE_ROOT', env.imageRoot)
    rmSync(updatesDir(DATA_DIR), { recursive: true, force: true })
    resetUpdateCheck()
  })

  test('stages a verified bundle and points the launcher at it', async () => {
    release()
    const info = await checkForUpdates()
    assert.equal(info.latest, '9.9.9')
    assert.deepEqual(info.install, { mode: 'in_app', reasons: [] })
    assert.equal(info.managed, true)
    assert.deepEqual(await installUpdate(), { version: '9.9.9' })
    const active = readActiveBundle(DATA_DIR)
    assert.equal(active?.version, '9.9.9')
    assert.equal(active?.pending, true)
    assert.equal(active?.previous, null, 'The image app is the fallback')
    assert.equal(readFileSync(join(bundleDir(DATA_DIR, '9.9.9'), 'dist', 'server', 'index.js'), 'utf8'), '// server\n')
    assert.ok(
      existsSync(join(bundleDir(DATA_DIR, '9.9.9'), 'node_modules')),
      'The link to the image packages is in place',
    )
  })

  test('refuses an update when the data folder cannot hold symbolic links, leaving nothing behind', async () => {
    release()
    const symlink = mock.method(fs, 'symlinkSync', () => {
      throw Object.assign(new Error('ENOTSUP: operation not supported on socket, symlink'), { code: 'ENOTSUP' })
    })
    syncBuiltinESMExports()
    try {
      await assert.rejects(installUpdate(), (error: unknown) => {
        assert.ok(error instanceof HttpError)
        assert.equal(
          error.message,
          'Could not install the update: the data folder cannot hold the symbolic link it needs (ENOTSUP). Pull the new Docker image instead.',
        )
        return true
      })
    } finally {
      symlink.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(existsSync(activeFile(DATA_DIR)), false)
    assert.deepEqual(staged(), [])
  })

  test('installing again before the restart keeps the running update as the version to return to', async () => {
    const olderImage = mkdtempSync(join(tmpdir(), 'seadex-older-image-'))
    try {
      writeFileSync(join(olderImage, 'package.json'), JSON.stringify({ version: '0.0.1' }))
      writeFileSync(join(olderImage, 'runtime.json'), JSON.stringify(runtime))
      process.env.SEADEX_IMAGE_ROOT = olderImage
      release()
      writeJsonAtomic(activeFile(DATA_DIR), { version: APP_VERSION, previous: null, pending: false, installed_at: '' })
      await installUpdate()
      assert.equal(readActiveBundle(DATA_DIR)?.previous, APP_VERSION)
      await installUpdate()
      assert.equal(readActiveBundle(DATA_DIR)?.previous, APP_VERSION)
    } finally {
      rmSync(olderImage, { recursive: true, force: true })
    }
  })

  test('refuses a bundle whose checksum does not match, leaving nothing behind', async () => {
    release({ corrupt: true })
    await assert.rejects(installUpdate(), (error: unknown) => {
      assert.ok(error instanceof HttpError)
      assert.equal(error.status, 502)
      assert.match(error.message, /checksum/)
      return true
    })
    assert.equal(existsSync(activeFile(DATA_DIR)), false)
    assert.equal(existsSync(bundleDir(DATA_DIR, '9.9.9')), false)
  })

  test('reads the image version once, since the image never changes', () => {
    assert.equal(updateStatus().image, APP_VERSION)
    writeFileSync(join(imageRoot, 'package.json'), JSON.stringify({ version: '0.0.1' }))
    assert.equal(updateStatus().image, APP_VERSION)
  })

  test('reports a failed update the launcher records after status was first read', () => {
    assert.equal(updateStatus().last_failure, null)
    const failure = { version: '9.9.9', restored: APP_VERSION, reason: 'stopped before it finished starting', at: 'a' }
    writeJsonAtomic(failureFile(DATA_DIR), failure)
    assert.deepEqual(updateStatus().last_failure, failure)
    const later = { ...failure, version: '9.9.10', at: 'b' }
    writeJsonAtomic(failureFile(DATA_DIR), later)
    assert.deepEqual(updateStatus().last_failure, later)
    rmSync(failureFile(DATA_DIR))
    assert.equal(updateStatus().last_failure, null)
  })

  test('refuses a bundle with files it does not expect, leaving nothing behind', async () => {
    release({ extra: true })
    await assert.rejects(installUpdate(), (error: unknown) => {
      assert.ok(error instanceof HttpError)
      assert.equal(error.status, 502)
      assert.match(error.message, /Unexpected file in update package: secrets\.txt/)
      return true
    })
    assert.equal(existsSync(activeFile(DATA_DIR)), false)
    assert.deepEqual(staged(), [])
  })

  test('refuses a bundle whose version does not match the release', async () => {
    release({ packageVersion: '9.9.8' })
    await assert.rejects(installUpdate(), /version does not match the release/)
    assert.equal(existsSync(activeFile(DATA_DIR)), false)
    assert.deepEqual(staged(), [])
  })

  test('replaces an earlier copy of the same version', async () => {
    release()
    mkdirSync(join(bundleDir(DATA_DIR, '9.9.9'), 'stale'), { recursive: true })
    await installUpdate()
    assert.equal(existsSync(join(bundleDir(DATA_DIR, '9.9.9'), 'stale')), false)
    assert.equal(readFileSync(join(bundleDir(DATA_DIR, '9.9.9'), 'static', 'index.html'), 'utf8'), '<!doctype html>')
  })

  test('says GitHub could not be checked, not that the app is up to date, and keeps offering the release', async () => {
    release()
    assert.equal((await checkForUpdates()).latest, '9.9.9')
    globalThis.fetch = async () => new Response('rate limited', { status: 403 })
    await assert.rejects(installUpdate(), (error: unknown) => {
      assert.ok(error instanceof HttpError)
      assert.equal(error.status, 502)
      assert.equal(error.message, 'Could not check GitHub for the latest release: HTTP 403')
      return true
    })
    const info = await checkForUpdates()
    assert.equal(info.latest, '9.9.9')
    assert.deepEqual(info.install, { mode: 'in_app', reasons: [] })
  })

  test('reports no update while GitHub has never answered, and finds one five minutes later', async t => {
    globalThis.fetch = async () => new Response('unavailable', { status: 503 })
    assert.equal((await checkForUpdates()).latest, null)
    release()
    assert.equal((await checkForUpdates()).latest, null)
    const later = performance.now() + 5 * 60_000
    t.mock.method(performance, 'now', () => later)
    t.mock.method(Date, 'now', () => 0)
    assert.equal((await checkForUpdates()).latest, '9.9.9')
  })

  test('requires a new image when the release needs a different runtime', async () => {
    release({ runtime: { ...runtime, node: '26', image: 'c'.repeat(64) } })
    const info = await checkForUpdates()
    assert.deepEqual(info.install, { mode: 'image_required', reasons: ['Node.js changes from version 24 to 26.'] })
    await assert.rejects(installUpdate(), (error: unknown) => {
      assert.ok(error instanceof HttpError)
      assert.equal(error.status, 409)
      assert.equal(error.message, 'Node.js changes from version 24 to 26.')
      return true
    })
    assert.equal(existsSync(activeFile(DATA_DIR)), false)
  })

  test('requires a new image when a release has no update package', async () => {
    release({ withManifest: false })
    assert.equal((await checkForUpdates()).install?.mode, 'image_required')
  })

  const answerOf = async (sent: ClientRequest) => {
    sent.end()
    const [response] = (await once(sent, 'response')) as [IncomingMessage]
    return { status: response.statusCode, body: (await json(response)) as { error?: string } }
  }

  async function installRequest(t: TestContext) {
    let restarts = 0
    onRestartRequest(() => void (restarts += 1))
    createScanCoordinator()
    const { route } = routeTable(configRoutes).match('POST', '/api/update/install')!
    const url = new URL('http://companion.test/api/update/install?attempt=tab')
    const server = createServer((request, response) => {
      void (async () => route.handle({ request, response, url, params: [] }))().catch((error: unknown) => {
        assert.ok(error instanceof HttpError)
        sendJson(response, error.status, { error: error.message })
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(async () => {
      onRestartRequest(null)
      endInstallHold()
      server.close()
      server.closeAllConnections()
      await once(server, 'close')
    })
    const { port } = server.address() as AddressInfo
    const request = () => httpRequest({ host: '127.0.0.1', port, method: 'POST' })
    const restarted = async () => {
      for (let attempt = 0; attempt < 500 && !restarts; attempt += 1) await delay(10)
      await delay(300)
      return restarts
    }
    return { server, sent: request(), another: request, restarted }
  }

  test('restarts once into the update it installed, after answering the browser', async t => {
    release()
    const { sent, restarted } = await installRequest(t)
    sent.end()
    const [response] = await once(sent, 'response')
    response.resume()
    assert.equal(response.statusCode, 202)
    assert.equal(await restarted(), 1)
  })

  test('restarts into the update it installed although the browser left during the download', async t => {
    const downloading = Promise.withResolvers<void>()
    const downloaded = Promise.withResolvers<void>()
    release({
      bundleArrives: () => {
        downloading.resolve()
        return downloaded.promise
      },
    })
    const { server, sent, restarted } = await installRequest(t)
    const connected = once(server, 'connection')
    sent.on('error', () => undefined)
    sent.end()
    await downloading.promise
    const [connection] = await connected
    const left = once(connection, 'close')
    sent.destroy()
    await left
    assert.deepEqual(updateStatus().install_run, { attempt: 'tab', state: 'installing' })
    downloaded.resolve()
    assert.equal(await restarted(), 1)
    assert.deepEqual(updateStatus().install_run, { attempt: 'tab', state: 'restarting', version: '9.9.9' })
    assert.equal(readActiveBundle(DATA_DIR)?.version, '9.9.9')
  })

  test('starts no scan or send while the update downloads or until the restart', async t => {
    const downloading = Promise.withResolvers<void>()
    const downloaded = Promise.withResolvers<void>()
    release({
      bundleArrives: () => {
        downloading.resolve()
        return downloaded.promise
      },
    })
    const { sent, another, restarted } = await installRequest(t)
    const answer = answerOf(sent)
    await downloading.promise
    const startsNothing = () => {
      assert.equal(
        scanCoordinator().admit(async () => {}),
        null,
      )
      assert.throws(() => claimOperation('busy'), /An update is being installed/)
    }
    startsNothing()
    assert.deepEqual(await answerOf(another()), {
      status: 409,
      body: { error: 'An update is already being installed' },
    })
    startsNothing()
    downloaded.resolve()
    assert.equal((await answer).status, 202)
    startsNothing()
    assert.equal(await restarted(), 1)
    startsNothing()
  })

  test('waits for the last scan to finish its Sonarr and Radarr writes before it installs', async t => {
    const steps: string[] = []
    release({ bundleArrives: async () => void steps.push('download') })
    const { sent } = await installRequest(t)
    const writes = Promise.withResolvers<void>()
    await scanCoordinator().admit(async scan =>
      scan.afterScan({ arrWrites: writes.promise, notifications: Promise.resolve() }),
    )
    const answer = answerOf(sent)
    while (!updateInstalling()) await delay(5)
    await delay(100)
    steps.push('writes done')
    writes.resolve()
    assert.equal((await answer).status, 202)
    assert.deepEqual(steps, ['writes done', 'download'])
  })

  test('lets scans and sends start again when no restart can be asked for', async t => {
    release()
    const { sent } = await installRequest(t)
    onRestartRequest(null)
    assert.equal((await answerOf(sent)).status, 202)
    for (let attempt = 0; attempt < 500 && updateInstalling(); attempt += 1) await delay(10)
    assert.equal(updateInstalling(), false)
  })

  test('lets scans and sends start again once an install fails', async t => {
    release({ corrupt: true })
    const { sent } = await installRequest(t)
    const { status, body } = await answerOf(sent)
    assert.equal(status, 502)
    assert.deepEqual(updateStatus().install_run, { attempt: 'tab', state: 'failed', message: body.error })
    assert.equal(updateInstalling(), false)
    await scanCoordinator().admit(async () => {})
    claimOperation('busy')()
  })

  test('refuses to install during a scan, a send or a cancellation, and holds nothing back afterwards', async t => {
    release()
    const { sent, another } = await installRequest(t)
    const gate = Promise.withResolvers<void>()
    const scan = scanCoordinator().admit(() => gate.promise)
    assert.match((await answerOf(sent)).body.error!, /Wait for the current scan/)
    gate.resolve()
    await scan
    const finish = claimOperation('busy')
    assert.match((await answerOf(another())).body.error!, /Wait for the current downloads/)
    finish()
    assert.equal(updateInstalling(), false)
    assert.equal(existsSync(activeFile(DATA_DIR)), false)
  })

  test('cannot install outside the Docker launcher', async () => {
    delete process.env.SEADEX_LAUNCHER
    release()
    assert.equal((await checkForUpdates()).install?.mode, 'unavailable')
    await assert.rejects(installUpdate(), /Docker image/)
  })
})

describe('launcher', () => {
  const compiledLauncher = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'launcher.js')
  const stub = `
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const data = process.env.DATA_DIR
const log = join(data, 'runs.log')
let runs = []
try { runs = readFileSync(log, 'utf8').trim().split('\\n').filter(Boolean) } catch {}
appendFileSync(log, version + '\\n')
const script = JSON.parse(readFileSync(join(data, 'script.json'), 'utf8'))
const action = script[version][runs.filter(run => run === version).length]
if (process.env.SEADEX_LAUNCHER !== '1') process.exit(9)
if (action === 'crash') process.exit(1)
if (action === 'install') {
  const bundle = join(data, 'app-updates', '2.0.0')
  mkdirSync(join(bundle, 'dist', 'server'), { recursive: true })
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ version: '2.0.0', type: 'module' }))
  copyFileSync(join(root, 'runtime.json'), join(bundle, 'runtime.json'))
  copyFileSync(fileURLToPath(import.meta.url), join(bundle, 'dist', 'server', 'index.js'))
  writeFileSync(join(data, 'app-updates', 'active.json'), JSON.stringify({ version: '2.0.0', previous: null, pending: true, installed_at: '' }))
  process.exit(75)
}
process.send({ type: 'seadex:ready' })
setTimeout(() => process.exit(0), 50)
`

  function app(root: string, version: string) {
    mkdirSync(join(root, 'dist', 'server'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version, type: 'module' }))
    writeFileSync(join(root, 'runtime.json'), JSON.stringify(runtime))
    writeFileSync(join(root, 'dist', 'server', 'index.js'), stub)
  }

  function setup(script: Record<string, string[]>) {
    const imageRoot = mkdtempSync(join(tmpdir(), 'seadex-launcher-image-'))
    const dataDir = mkdtempSync(join(tmpdir(), 'seadex-launcher-data-'))
    app(imageRoot, '1.0.0')
    mkdirSync(join(imageRoot, 'node_modules'))
    copyFileSync(compiledLauncher, join(imageRoot, 'dist', 'server', 'launcher.js'))
    app(bundleDir(dataDir, '2.0.0'), '2.0.0')
    writeFileSync(join(dataDir, 'script.json'), JSON.stringify(script))
    const run = (preload?: string) =>
      new Promise<{ code: number | null; runs: string[] }>((resolve, reject) => {
        const preloaded = preload ? ['--import', pathToFileURL(preload).href] : []
        const child = spawn(process.execPath, [...preloaded, join(imageRoot, 'dist', 'server', 'launcher.js')], {
          env: { ...process.env, DATA_DIR: dataDir },
          stdio: ['ignore', 'pipe', 'inherit'],
          windowsHide: true,
        })
        const timer = setTimeout(() => {
          child.kill()
          reject(new Error('Launcher did not exit'))
        }, 20_000)
        child.stdout.resume()
        child.once('error', reject)
        child.once('exit', code => {
          clearTimeout(timer)
          resolve({ code, runs: readFileSync(join(dataDir, 'runs.log'), 'utf8').trim().split('\n') })
        })
      })
    const cleanup = () => {
      rmSync(imageRoot, { recursive: true, force: true })
      rmSync(dataDir, { recursive: true, force: true })
    }
    return { imageRoot, dataDir, run, cleanup }
  }

  test('restarts into an installed update and keeps it once it is ready', async () => {
    const { dataDir, run, cleanup } = setup({ '1.0.0': ['install'], '2.0.0': ['ready'] })
    try {
      rmSync(updatesDir(dataDir), { recursive: true, force: true })
      const result = await run()
      assert.equal(result.code, 0)
      assert.deepEqual(result.runs, ['1.0.0', '2.0.0'])
      assert.equal(readActiveBundle(dataDir)?.pending, false)
      assert.ok(existsSync(join(bundleDir(dataDir, '2.0.0'), 'node_modules')), 'The bundle resolves image packages')
    } finally {
      cleanup()
    }
  })

  test('returns to the image app when a new update stops before it is ready', async () => {
    const { dataDir, run, cleanup } = setup({ '1.0.0': ['ready'], '2.0.0': ['crash'] })
    try {
      writeFileSync(activeFile(dataDir), JSON.stringify({ version: '2.0.0', previous: null, pending: true }))
      const result = await run()
      assert.equal(result.code, 0)
      assert.deepEqual(result.runs, ['2.0.0', '1.0.0'])
      assert.equal(existsSync(activeFile(dataDir)), false)
      assert.equal(existsSync(bundleDir(dataDir, '2.0.0')), false)
      const failure = JSON.parse(readFileSync(failureFile(dataDir), 'utf8'))
      assert.equal(failure.version, '2.0.0')
      assert.equal(failure.restored, '1.0.0')
      assert.match(failure.reason, /before it finished starting/)
    } finally {
      cleanup()
    }
  })

  test('runs the finished version installed on a prerelease image', async () => {
    const { imageRoot, dataDir, run, cleanup } = setup({ '2.0.0-rc.1': ['ready'], '2.0.0': ['ready'] })
    try {
      app(imageRoot, '2.0.0-rc.1')
      writeFileSync(activeFile(dataDir), JSON.stringify({ version: '2.0.0', previous: null, pending: true }))
      assert.deepEqual(await run(), { code: 0, runs: ['2.0.0'] })
    } finally {
      cleanup()
    }
  })

  test('ignores and removes an update that is not newer than the image', async () => {
    const { dataDir, run, cleanup } = setup({ '1.0.0': ['ready'], '2.0.0': ['ready'] })
    try {
      app(bundleDir(dataDir, '0.9.0'), '0.9.0')
      writeFileSync(activeFile(dataDir), JSON.stringify({ version: '0.9.0', previous: null, pending: false }))
      const result = await run()
      assert.deepEqual(result.runs, ['1.0.0'])
      assert.equal(existsSync(activeFile(dataDir)), false)
      assert.equal(existsSync(bundleDir(dataDir, '0.9.0')), false)
      assert.equal(existsSync(bundleDir(dataDir, '2.0.0')), false, 'Unreferenced bundles are removed')
    } finally {
      cleanup()
    }
  })

  function failing(dataDir: string, name: 'symlinkSync' | 'renameSync', code: string, when = 'true') {
    const preload = join(dataDir, 'failing.mjs')
    writeFileSync(
      preload,
      `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const original = fs.${name}
fs.${name} = (from, to, ...rest) => {
  if (${when}) throw Object.assign(new Error('${code}: ${name}'), { code: '${code}' })
  return original(from, to, ...rest)
}
syncBuiltinESMExports()
`,
    )
    return preload
  }

  test('returns to the image app when the data folder cannot hold symbolic links', async () => {
    const { dataDir, run, cleanup } = setup({ '1.0.0': ['ready'], '1.5.0': ['ready'], '2.0.0': ['ready'] })
    try {
      app(bundleDir(dataDir, '1.5.0'), '1.5.0')
      writeFileSync(activeFile(dataDir), JSON.stringify({ version: '2.0.0', previous: '1.5.0', pending: true }))
      assert.deepEqual(await run(failing(dataDir, 'symlinkSync', 'EPERM')), { code: 0, runs: ['1.0.0'] })
      assert.equal(existsSync(activeFile(dataDir)), false)
      const failure = JSON.parse(readFileSync(failureFile(dataDir), 'utf8'))
      assert.equal(failure.version, '2.0.0')
      assert.equal(failure.restored, '1.0.0')
      assert.match(failure.reason, /^could not start because the data folder cannot hold the symbolic link .*EPERM/)
    } finally {
      cleanup()
    }
  })

  test('returns to the previous update when only the new one cannot be linked to the image packages', async () => {
    const { dataDir, run, cleanup } = setup({ '1.0.0': ['ready'], '1.5.0': ['ready'], '2.0.0': ['ready'] })
    try {
      app(bundleDir(dataDir, '1.5.0'), '1.5.0')
      mkdirSync(join(bundleDir(dataDir, '1.5.0'), 'node_modules'))
      writeFileSync(activeFile(dataDir), JSON.stringify({ version: '2.0.0', previous: '1.5.0', pending: true }))
      assert.deepEqual(await run(failing(dataDir, 'symlinkSync', 'EPERM')), { code: 0, runs: ['1.5.0'] })
      assert.equal(readActiveBundle(dataDir)?.version, '1.5.0')
      assert.equal(JSON.parse(readFileSync(failureFile(dataDir), 'utf8')).restored, '1.5.0')
    } finally {
      cleanup()
    }
  })

  test('starts the image app when an update that ran before can no longer be linked', async () => {
    const { dataDir, run, cleanup } = setup({ '1.0.0': ['ready'], '2.0.0': ['ready'] })
    try {
      writeFileSync(activeFile(dataDir), JSON.stringify({ version: '2.0.0', previous: null, pending: false }))
      assert.deepEqual(await run(failing(dataDir, 'symlinkSync', 'ENOTSUP')), { code: 0, runs: ['1.0.0'] })
      assert.equal(existsSync(activeFile(dataDir)), false)
    } finally {
      cleanup()
    }
  })

  test('keeps a new update running when its successful start cannot be saved', async () => {
    const { dataDir, run, cleanup } = setup({ '1.0.0': ['ready'], '2.0.0': ['ready'] })
    try {
      writeFileSync(activeFile(dataDir), JSON.stringify({ version: '2.0.0', previous: null, pending: true }))
      const preload = failing(dataDir, 'renameSync', 'ENOSPC', "to.endsWith('active.json')")
      assert.deepEqual(await run(preload), { code: 0, runs: ['2.0.0'] })
      assert.equal(readActiveBundle(dataDir)?.version, '2.0.0')
      assert.equal(existsSync(failureFile(dataDir)), false)
    } finally {
      cleanup()
    }
  })

  test('starts the image app when the link to the image packages has become an ordinary file', async () => {
    const { dataDir, run, cleanup } = setup({ '1.0.0': ['ready'], '2.0.0': ['ready'] })
    try {
      writeFileSync(join(bundleDir(dataDir, '2.0.0'), 'node_modules'), 'XSym')
      writeFileSync(activeFile(dataDir), JSON.stringify({ version: '2.0.0', previous: null, pending: false }))
      assert.deepEqual(await run(), { code: 0, runs: ['1.0.0'] })
      assert.equal(existsSync(activeFile(dataDir)), false)
    } finally {
      cleanup()
    }
  })

  test('returns to the previous update on a full disk by removing the failed one first', async () => {
    const { dataDir, run, cleanup } = setup({ '1.0.0': ['ready'], '1.5.0': ['ready'], '2.0.0': ['ready', 'crash'] })
    try {
      app(bundleDir(dataDir, '1.5.0'), '1.5.0')
      writeFileSync(activeFile(dataDir), JSON.stringify({ version: '2.0.0', previous: '1.5.0', pending: true }))
      const full = `to.endsWith('.json') && fs.existsSync(${JSON.stringify(bundleDir(dataDir, '2.0.0'))})`
      const preload = failing(dataDir, 'renameSync', 'ENOSPC', full)
      assert.deepEqual(await run(preload), { code: 0, runs: ['2.0.0'] })
      assert.equal(readActiveBundle(dataDir)?.pending, true)
      assert.deepEqual(await run(preload), { code: 0, runs: ['2.0.0', '2.0.0', '1.5.0'] })
      assert.equal(readActiveBundle(dataDir)?.version, '1.5.0')
      assert.equal(JSON.parse(readFileSync(failureFile(dataDir), 'utf8')).restored, '1.5.0')
    } finally {
      cleanup()
    }
  })

  test('returns to the image app when nothing can be saved after an update fails', async () => {
    const { dataDir, run, cleanup } = setup({ '1.0.0': ['ready'], '1.5.0': ['ready'], '2.0.0': ['crash'] })
    try {
      app(bundleDir(dataDir, '1.5.0'), '1.5.0')
      writeFileSync(activeFile(dataDir), JSON.stringify({ version: '2.0.0', previous: '1.5.0', pending: true }))
      const preload = failing(dataDir, 'renameSync', 'ENOSPC', "to.endsWith('.json')")
      assert.deepEqual(await run(preload), { code: 0, runs: ['2.0.0', '1.0.0'] })
      assert.equal(existsSync(activeFile(dataDir)), false)
    } finally {
      cleanup()
    }
  })
})
