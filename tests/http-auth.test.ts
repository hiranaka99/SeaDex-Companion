import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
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

test('removing the auth file by hand returns the app to account setup', async t => {
  const baseUrl = await serve(t)
  const setup = await post(`${baseUrl}/api/auth/setup`, { username: 'administrator', password: PASSWORD })
  const session = cookie(setup)
  assert.equal((await fetch(`${baseUrl}/api/config`, { headers: { Cookie: session } })).status, 200)

  rmSync(AUTH_FILE)
  assert.equal((await fetch(`${baseUrl}/api/config`, { headers: { Cookie: session } })).status, 401)
  const status = await (await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: session } })).json()
  assert.deepEqual(status, { setup_required: true, authenticated: false, username: null })
  const login = await post(`${baseUrl}/api/auth/login`, { username: 'administrator', password: PASSWORD })
  assert.equal(login.status, 409, 'Signing in asks for the account to be created first')

  const again = await post(`${baseUrl}/api/auth/setup`, { username: 'recovered', password: PASSWORD })
  assert.equal(again.status, 201)
  assert.equal((await fetch(`${baseUrl}/api/config`, { headers: { Cookie: cookie(again) } })).status, 200)
  assert.equal((await fetch(`${baseUrl}/api/config`, { headers: { Cookie: session } })).status, 401)
})

const argon2: {
  hash: (password: string) => Promise<string>
  verify: (hashed: string, password: string) => Promise<boolean>
} = createRequire(import.meta.url)('@node-rs/argon2')

async function countingArgon2<T>(body: (runs: () => number) => Promise<T>): Promise<T> {
  const original = argon2.verify
  let total = 0
  argon2.verify = (hashed, password) => {
    total++
    return original(hashed, password)
  }
  try {
    return await body(() => total)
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

test('signing in over HTTP and over HTTPS on one host name keeps two cookies', async t => {
  const baseUrl = await serve(t)
  const account = { username: 'administrator', password: PASSWORD }
  const https = { 'X-Forwarded-Proto': 'https' }
  const authenticated = async (sent: string) => {
    const response = await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: sent } })
    return ((await response.json()) as { authenticated: boolean }).authenticated
  }
  const secureSetup = await post(`${baseUrl}/api/auth/setup`, account, https)
  assert.match(secureSetup.headers.get('set-cookie') ?? '', /; Secure$/)
  const secure = cookie(secureSetup)
  const plain = cookie(await post(`${baseUrl}/api/auth/login`, account))
  const [secureName] = secure.split('=')
  const [plainName, plainToken] = plain.split('=')
  assert.notEqual(plainName, secureName, 'A browser refuses to replace a Secure cookie over HTTP')
  assert.equal(await authenticated(`${secureName}=ended; ${plain}`), true)
  assert.equal(await authenticated(`${secure}; ${plainName}=ended`), true)
  assert.equal(await authenticated(`${secureName}=${plainToken}`), true, '3.8.0 used this name over HTTP too')

  const signedOut = await post(`${baseUrl}/api/auth/logout`, {}, { ...https, Cookie: `${secure}; ${plain}` })
  const expired = signedOut.headers.getSetCookie()
  assert.deepEqual(
    expired.map(value => value.split('=', 1)[0]),
    [secureName, plainName],
  )
  assert.ok(expired.every(value => value.includes('Max-Age=0')))
  assert.deepEqual([await authenticated(secure), await authenticated(plain)], [false, false])
})

test('a webhook burst verifies the password once', async t => {
  const baseUrl = await serve(t)
  assert.equal((await post(`${baseUrl}/api/auth/setup`, { username: 'administrator', password: PASSWORD })).status, 201)
  await countingArgon2(async runs => {
    const burst = Array.from({ length: 24 }, () => webhook(baseUrl, 'administrator', PASSWORD))
    const login = post(`${baseUrl}/api/auth/login`, { username: 'administrator', password: PASSWORD })
    const statuses = (await Promise.all(burst)).map(response => response.status)
    assert.deepEqual(statuses, Array<number>(24).fill(204))
    assert.equal((await login).status, 200)
    assert.equal(runs(), 2, 'One verification for the burst and one for the sign-in')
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
  await countingArgon2(async runs => {
    assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 401, 'The old password is refused')
    assert.equal(runs(), 1, 'The old password is verified against the replaced file')
  })
  assert.equal((await webhook(baseUrl, 'administrator', replacement)).status, 204)
})

test('wrong passwords are verified every time and limited, apart for webhooks and sign-ins', async t => {
  const baseUrl = await serve(t)
  const signIn = (password: string) => post(`${baseUrl}/api/auth/login`, { username: 'administrator', password })
  await setupWithTrustedWebhook(baseUrl)
  const now = Date.now()
  let later = 0
  t.mock.method(Date, 'now', () => now + later)
  await countingArgon2(async runs => {
    for (let attempt = 0; attempt < 5; attempt++)
      assert.equal((await webhook(baseUrl, 'administrator', 'a wrong password')).status, 401)
    assert.equal(runs(), 5)
    assert.equal((await webhook(baseUrl, 'administrator', 'a wrong password')).status, 429)
    assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 429, 'Trusted credentials wait too')
    assert.equal(runs(), 5, 'A refused address verifies nothing')
  })
  assert.equal((await signIn(PASSWORD)).status, 200, 'An old password in Sonarr does not lock the person out')
  assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 429, 'Signing in does not free webhooks')
  later = 16 * 60 * 1000
  assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 204)
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await signIn('a wrong password')).status, 401)
  assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 204)
  assert.equal((await signIn(PASSWORD)).status, 429, 'A webhook does not free signing in')
  later *= 2
  assert.equal((await signIn(PASSWORD)).status, 200)
})

test('webhook credentials are trusted for five minutes', async t => {
  const baseUrl = await serve(t)
  await setupWithTrustedWebhook(baseUrl)
  const now = Date.now()
  let later = 4 * 60 * 1000
  t.mock.method(Date, 'now', () => now + later)
  await countingArgon2(async runs => {
    assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 204)
    assert.equal(runs(), 0, 'Still trusted after four minutes')
    later = 5 * 60 * 1000 + 1_000
    assert.equal((await webhook(baseUrl, 'administrator', PASSWORD)).status, 204)
    assert.equal(runs(), 1, 'Verified again once five minutes have passed')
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

test('a password change or sign-out whose session file cannot be written brings no session back', async t => {
  const baseUrl = await serve(t)
  const account = { username: 'administrator', password: PASSWORD }
  const session = cookie(await post(`${baseUrl}/api/auth/setup`, account))
  const storedAccount = readFileSync(AUTH_FILE, 'utf8')
  const change = { ...account, current_password: PASSWORD, new_password: `new ${PASSWORD}` }
  const changed = await onFullDisk(() => post(`${baseUrl}/api/auth/account`, change, { Cookie: session }))
  assert.equal(changed.status, 500)
  assert.equal(readFileSync(AUTH_FILE, 'utf8'), storedAccount, 'The password changed while old sessions were on disk')

  const next = cookie(await post(`${baseUrl}/api/auth/login`, account))
  const signOut = () => post(`${baseUrl}/api/auth/logout`, {}, { Cookie: next })
  assert.equal((await onFullDisk(signOut)).status, 500)
  assert.equal((await signOut()).status, 200)
  assert.deepEqual(JSON.parse(readFileSync(AUTH_SESSIONS_FILE, 'utf8')), [])
})
