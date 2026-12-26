import assert from 'node:assert/strict'
import crypto, { scryptSync } from 'node:crypto'
import { once } from 'node:events'
import fs, { rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { test, type TestContext } from 'node:test'
import { AUTH_FILE, AUTH_SESSIONS_FILE } from '../server/auth.js'
import { closeServer, makeServer } from '../server/index.js'
import { onFullDisk } from './support/full-disk.js'

const PASSWORD = 'correct horse battery staple'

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

const argon2: {
  hash: (password: string) => Promise<string>
  verify: (hashed: string, password: string) => Promise<boolean>
} = createRequire(import.meta.url)('@node-rs/argon2')

async function watchingArgon2<T>(
  width: number,
  body: (runs: { total: () => number; mostAtOnce: () => number }) => Promise<T>,
): Promise<T> {
  const original = argon2.verify
  let total = 0
  let running = 0
  let most = 0
  const started = Promise.withResolvers<void>()
  argon2.verify = async (hashed, password) => {
    total++
    running++
    most = Math.max(most, running)
    if (total >= width) started.resolve()
    setTimeout(started.resolve, 1_500).unref()
    try {
      const result = await original(hashed, password)
      await started.promise
      return result
    } finally {
      running--
    }
  }
  try {
    return await body({ total: () => total, mostAtOnce: () => most })
  } finally {
    argon2.verify = original
  }
}

function webhook(
  baseUrl: string,
  username: string,
  password: string,
  encoding: BufferEncoding = 'utf8',
): Promise<Response> {
  return post(
    `${baseUrl}/api/webhooks/sonarr`,
    { eventType: 'Download', series: { id: 42 } },
    { Authorization: `Basic ${Buffer.from(`${username}:${password}`, encoding).toString('base64')}` },
  )
}

test('a webhook burst verifies the password once, beside a sign-in that does not wait for it', async t => {
  const baseUrl = await serve(t)
  assert.equal((await post(`${baseUrl}/api/auth/setup`, { username: 'administrator', password: PASSWORD })).status, 201)
  await watchingArgon2(2, async runs => {
    const burst = Array.from({ length: 24 }, () => webhook(baseUrl, 'administrator', PASSWORD))
    const login = post(`${baseUrl}/api/auth/login`, { username: 'administrator', password: PASSWORD })
    const statuses = (await Promise.all(burst)).map(response => response.status)
    assert.deepEqual(statuses, Array<number>(24).fill(204))
    assert.equal((await login).status, 200)
    assert.equal(runs.total(), 2, 'One verification for the burst and one for the sign-in')
    assert.equal(runs.mostAtOnce(), 2, 'The sign-in verifies while the burst does')
  })
})

async function setupWithTrustedWebhook(baseUrl: string): Promise<string> {
  const setup = await post(`${baseUrl}/api/auth/setup`, { username: 'administrator', password: PASSWORD })
  assert.equal(setup.status, 201)
  assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 204)
  return cookie(setup)
}

test('changing the password or username ends the trust in webhook credentials', async t => {
  const baseUrl = await serve(t)
  const session = await setupWithTrustedWebhook(baseUrl)
  const newPassword = 'a brand new passphrase'
  const changed = await post(
    `${baseUrl}/api/auth/account`,
    { username: 'administrator', current_password: PASSWORD, new_password: newPassword },
    { Cookie: session },
  )
  assert.equal(changed.status, 200)
  assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 401, 'The old password is refused')
  assert.equal((await webhook(baseUrl, 'administrator', newPassword)).status, 204)

  const renamed = await post(
    `${baseUrl}/api/auth/account`,
    { username: 'operator', current_password: newPassword },
    { Cookie: cookie(changed) },
  )
  assert.equal(renamed.status, 200)
  assert.equal((await webhook(baseUrl, 'administrator', newPassword)).status, 401, 'The old username is refused')
  assert.equal((await webhook(baseUrl, 'operator', newPassword)).status, 204)
})

test('removing or replacing the auth file by hand ends the trust in webhook credentials', async t => {
  const baseUrl = await serve(t)
  await setupWithTrustedWebhook(baseUrl)
  rmSync(AUTH_FILE)
  assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 409, 'No account is left to verify against')

  const replacement = 'the replacement passphrase'
  writeFileSync(
    AUTH_FILE,
    JSON.stringify({ version: 2, username: 'administrator', password_hash: await argon2.hash(replacement) }),
  )
  await watchingArgon2(1, async runs => {
    assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 401, 'The old password is refused')
    assert.equal(runs.total(), 1, 'The old password is verified against the replaced file')
  })
  assert.equal((await webhook(baseUrl, 'administrator', replacement)).status, 204)
})

test('wrong webhook passwords are verified every time and count against the sign-in limit', async t => {
  const baseUrl = await serve(t)
  await setupWithTrustedWebhook(baseUrl)
  const now = Date.now()
  await watchingArgon2(1, async runs => {
    for (let attempt = 0; attempt < 5; attempt++)
      assert.equal((await webhook(baseUrl, 'administrator', 'a wrong password')).status, 401)
    assert.equal(runs.total(), 5)
    assert.equal((await webhook(baseUrl, 'administrator', 'a wrong password')).status, 429)
    assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 429, 'Trusted credentials wait too')
    assert.equal(runs.total(), 5, 'A refused address verifies nothing')
  })
  t.mock.method(Date, 'now', () => now + 16 * 60 * 1000)
  assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 204)
})

test('webhook credentials are trusted for five minutes', async t => {
  const baseUrl = await serve(t)
  await setupWithTrustedWebhook(baseUrl)
  const now = Date.now()
  let later = 4 * 60 * 1000
  t.mock.method(Date, 'now', () => now + later)
  await watchingArgon2(1, async runs => {
    assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 204)
    assert.equal(runs.total(), 0, 'Still trusted after four minutes')
    later = 5 * 60 * 1000 + 1_000
    assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 204)
    assert.equal(runs.total(), 1, 'Verified again once five minutes have passed')
  })
})

test('webhooks sign in with letters outside ASCII, whether sent as UTF-8 or ISO-8859-1', async t => {
  const baseUrl = await serve(t)
  const [username, password] = ['jörg', 'Köln Straße 1999']
  assert.equal((await post(`${baseUrl}/api/auth/setup`, { username, password })).status, 201)
  for (const encoding of ['utf8', 'latin1'] as const) {
    assert.equal((await webhook(baseUrl, username, 'Köln Straße 2000', encoding)).status, 401, `Wrong, as ${encoding}`)
    assert.equal((await webhook(baseUrl, username, password, encoding)).status, 204, `Right, as ${encoding}`)
  }
})

test('webhooks sign in to an account whose username or password holds a colon', async t => {
  const baseUrl = await serve(t)
  const password = 'correct:horse:battery'
  assert.equal((await post(`${baseUrl}/api/auth/setup`, { username: 'home:admin', password })).status, 201)
  assert.equal((await webhook(baseUrl, 'home:admin', password)).status, 204)
  assert.equal((await webhook(baseUrl, 'home:admin', 'wrong:horse:battery')).status, 401)
  assert.equal((await webhook(baseUrl, 'home', `admin:${PASSWORD}`)).status, 401)
})

test('mistakes during account setup never lock the owner out', async t => {
  const baseUrl = await serve(t)
  const setup = (password: string) => post(`${baseUrl}/api/auth/setup`, { username: 'administrator', password })
  for (let attempt = 0; attempt < 6; attempt++) assert.equal((await setup('short')).status, 400)
  assert.equal((await setup(PASSWORD)).status, 201)
})

test('account setup that a full disk stopped can be repeated once space is freed', async t => {
  const baseUrl = await serve(t)
  const setup = () => post(`${baseUrl}/api/auth/setup`, { username: 'administrator', password: PASSWORD })
  assert.equal((await onFullDisk(setup)).status, 500)
  const status = (await (await fetch(`${baseUrl}/api/auth/status`)).json()) as { setup_required: boolean }
  assert.equal(status.setup_required, true)
  assert.equal((await setup()).status, 201)
  assert.equal((await setup()).status, 409, 'An existing account is never replaced')
})
