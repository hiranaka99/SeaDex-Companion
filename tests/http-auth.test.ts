// Sign-in and session checks over HTTP, against the composed server in this process, so the test can watch which
// files a request touches and which password derivations run at once.
import assert from 'node:assert/strict'
import crypto, { scryptSync } from 'node:crypto'
import { once } from 'node:events'
import fs, { rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { test, type TestContext } from 'node:test'
import { AUTH_FILE, AUTH_SESSIONS_FILE } from '../server/auth.js'
import { closeServer, makeServer } from '../server/index.js'

const PASSWORD = 'correct horse battery staple'

/** A server for one test; it stops, and the account it made is removed, when the test ends. */
async function serve(t: TestContext): Promise<string> {
  rmSync(AUTH_FILE, { force: true })
  const server = makeServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise<void>(resolve => closeServer(server, () => resolve()))
    rmSync(AUTH_FILE, { force: true })
    rmSync(AUTH_SESSIONS_FILE, { force: true })
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

function cookie(response: Response): string {
  const value = response.headers.get('set-cookie')
  assert.ok(value, 'response should set a session cookie')
  return value.split(';', 1)[0]
}

/** Runs `body` while recording every call of the named `fs` functions, by the path it names. */
async function watchingFiles<T>(
  names: Array<'existsSync' | 'statSync' | 'renameSync'>,
  body: (calls: (name: string, file: string) => number) => Promise<T>,
): Promise<T> {
  const seen: Array<[string, string]> = []
  const originals = new Map(names.map(name => [name, fs[name]] as const))
  for (const [name, original] of originals) {
    const watched = (...args: unknown[]) => {
      seen.push([name, String(name === 'renameSync' ? args[1] : args[0])])
      return Reflect.apply(original, fs, args) as unknown
    }
    Object.assign(fs, { [name]: watched })
  }
  syncBuiltinESMExports()
  try {
    return await body((name, file) => seen.filter(([called, path]) => called === name && path === file).length)
  } finally {
    for (const [name, original] of originals) Object.assign(fs, { [name]: original })
    syncBuiltinESMExports()
  }
}

test('account setup saves the new session once', async t => {
  const baseUrl = await serve(t)
  await watchingFiles(['renameSync'], async calls => {
    const setup = await post(`${baseUrl}/api/auth/setup`, { username: 'administrator', password: PASSWORD })
    assert.equal(setup.status, 201)
    assert.equal(calls('renameSync', AUTH_SESSIONS_FILE), 1)
  })
})

test('an authenticated request does not check the unchanged auth file on disk', async t => {
  const baseUrl = await serve(t)
  const setup = await post(`${baseUrl}/api/auth/setup`, { username: 'administrator', password: PASSWORD })
  const session = cookie(setup)
  await watchingFiles(['existsSync', 'statSync'], async calls => {
    for (let request = 0; request < 3; request++)
      assert.equal((await fetch(`${baseUrl}/api/config`, { headers: { Cookie: session } })).status, 200)
    assert.equal(calls('existsSync', AUTH_FILE) + calls('statSync', AUTH_FILE), 0)
  })
})

test('removing the auth file by hand returns the app to account setup', async t => {
  const baseUrl = await serve(t)
  const setup = await post(`${baseUrl}/api/auth/setup`, { username: 'administrator', password: PASSWORD })
  const session = cookie(setup)
  assert.equal((await fetch(`${baseUrl}/api/config`, { headers: { Cookie: session } })).status, 200)

  rmSync(AUTH_FILE)
  const status = await (await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: session } })).json()
  assert.deepEqual(status, { setup_required: true, authenticated: false, username: null })
  assert.equal((await fetch(`${baseUrl}/api/config`, { headers: { Cookie: session } })).status, 401)
  const login = await post(`${baseUrl}/api/auth/login`, { username: 'administrator', password: PASSWORD })
  assert.equal(login.status, 409, 'Signing in asks for the account to be created first')

  const again = await post(`${baseUrl}/api/auth/setup`, { username: 'recovered', password: PASSWORD })
  assert.equal(again.status, 201)
  assert.equal((await fetch(`${baseUrl}/api/config`, { headers: { Cookie: cookie(again) } })).status, 200)
  assert.equal((await fetch(`${baseUrl}/api/config`, { headers: { Cookie: session } })).status, 401)
})

/**
 * Runs `body` while each scrypt derivation holds its answer until `width` derivations have started (or a moment has
 * passed), and reports how many ran at once.
 */
async function overlappingScrypt<T>(width: number, body: (mostAtOnce: () => number) => Promise<T>): Promise<T> {
  const original = crypto.scrypt
  let running = 0
  let most = 0
  const held: Array<() => void> = []
  const scrypt = (
    password: crypto.BinaryLike,
    salt: crypto.BinaryLike,
    length: number,
    options: crypto.ScryptOptions,
    callback: (error: Error | null, key: Buffer) => void,
  ) => {
    running++
    most = Math.max(most, running)
    let released = false
    let answer: (() => void) | undefined
    const release = () => {
      if (released) return
      released = true
      answer?.()
    }
    held.push(release)
    if (held.length >= width) for (const each of held) each()
    setTimeout(release, 1_500).unref()
    original(password, salt, length, options, (error, key) => {
      answer = () => {
        running--
        callback(error, key)
      }
      if (released) answer()
    })
  }
  Object.assign(crypto, { scrypt })
  syncBuiltinESMExports()
  try {
    return await body(() => most)
  } finally {
    Object.assign(crypto, { scrypt: original })
    syncBuiltinESMExports()
  }
}

test('concurrent sign-ins verify in parallel, and a legacy record is migrated once', async t => {
  const baseUrl = await serve(t)
  const salt = Buffer.alloc(16, 7)
  const scryptOptions = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
  writeFileSync(
    AUTH_FILE,
    JSON.stringify({
      version: 1,
      username: 'legacy-admin',
      salt: salt.toString('base64'),
      password_hash: scryptSync(PASSWORD, salt, 64, scryptOptions).toString('base64'),
    }),
  )
  await watchingFiles(['renameSync'], calls =>
    overlappingScrypt(2, async mostAtOnce => {
      const logins = await Promise.all(
        [1, 2].map(() => post(`${baseUrl}/api/auth/login`, { username: 'legacy-admin', password: PASSWORD })),
      )
      assert.deepEqual(
        logins.map(response => response.status),
        [200, 200],
      )
      assert.equal(mostAtOnce(), 2, 'The second sign-in does not wait for the first to finish verifying')
      assert.equal(calls('renameSync', AUTH_FILE), 1, 'The record is rewritten once')
    }),
  )
  const migrated = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')) as Record<string, unknown>
  assert.equal(migrated.version, 2)
  assert.match(String(migrated.password_hash), /^\$argon2id\$/)
  const after = await post(`${baseUrl}/api/auth/login`, { username: 'legacy-admin', password: PASSWORD })
  assert.equal(after.status, 200, 'The migrated record accepts the same password')
})
