import { isRecord } from '../shared/guards.js'
import { writeJsonAtomic } from './persistence.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
// Called through the module object, so a test can count the verifications a request runs.
import argon2, { Algorithm } from '@node-rs/argon2'
import type { IncomingMessage } from 'node:http'
import { dirname, join } from 'node:path'
import { fileVersion, fileVersionAsync } from './file-version.js'
import { DATA_DIR } from './paths.js'
import { HttpError } from './http-error.js'
import { clientAddress } from './http-response.js'
import type { AuthState } from '../shared/contracts.js'

export const AUTH_FILE = join(DATA_DIR, 'auth.json')
export const AUTH_SESSIONS_FILE = join(DATA_DIR, 'auth_sessions.json')
const SESSION_COOKIE = 'seadex_session'
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_ATTEMPTS_PER_WINDOW = 5
/** How long webhook Basic credentials, once verified, are accepted without verifying them again. */
const BASIC_TRUST_MS = 5 * 60 * 1000
const ARGON2_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const

interface LegacyAuthRecord {
  version: 1
  username: string
  salt: string
  password_hash: string
}

interface AuthRecord {
  version: 2
  username: string
  password_hash: string
}

type StoredAuthRecord = LegacyAuthRecord | AuthRecord

interface Session {
  username: string
  expiresAt: number
}

interface LoginLimit {
  attempts: number
  resetAt: number
}

/** A sign-in, setup or account request that was refused. */
export class AuthError extends HttpError {}

function loadSessions(): Map<string, Session> {
  if (!existsSync(AUTH_SESSIONS_FILE)) return new Map()
  try {
    const parsed = JSON.parse(readFileSync(AUTH_SESSIONS_FILE, 'utf8')) as unknown
    if (!Array.isArray(parsed)) return new Map()
    return new Map(
      parsed.flatMap((value): Array<[string, Session]> => {
        if (!value || typeof value !== 'object') return []
        const record = value as Record<string, unknown>
        if (
          typeof record.token !== 'string' ||
          typeof record.username !== 'string' ||
          typeof record.expiresAt !== 'number' ||
          record.expiresAt <= Date.now()
        )
          return []
        return [[record.token, { username: record.username, expiresAt: record.expiresAt }]]
      }),
    )
  } catch {
    return new Map()
  }
}

function saveSessions(): void {
  writeJsonAtomic(
    AUTH_SESSIONS_FILE,
    [...sessions].map(([token, session]) => ({ token, ...session })),
    false,
    0o600,
  )
}

const sessions = loadSessions()
const loginLimits = new Map<string, LoginLimit>()
/** Sign-ins from each address still being verified, each settling once its outcome is recorded. */
const loginsVerifying = new Map<string, Set<Promise<void>>>()
const setupLimits = new Map<string, LoginLimit>()
/** Taken by whatever writes the auth file: setup, an account change and the migration of a legacy record. */
let accountQueue: Promise<void> = Promise.resolve()

/** What the app last saw of the auth file: its version, empty while it does not exist, and once read its record. */
interface AuthFileView {
  version: string
  record?: StoredAuthRecord
}

let authFile: AuthFileView | undefined
/** Moves with every change of the auth file the app sees or makes, so a check started before it is ignored. */
let authFileChange = 0
let authFileChecking = false

/** Keys the fingerprints of verified Basic credentials; made anew by each process, so a restart trusts none. */
const basicKey = randomBytes(32)
/** Fingerprints of Basic credentials verified against the auth file as last seen, with when each stops being trusted. */
const basicVerified = new Map<string, number>()
/** Verifications of Basic credentials under way, by fingerprint, each resolving to whether they were accepted. */
const basicVerifying = new Map<string, Promise<boolean>>()

function noteAuthFile(version: string, record?: StoredAuthRecord): AuthFileView {
  authFileChange += 1
  basicVerified.clear()
  return (authFile = { version, record })
}

/** Whether the auth file, as last seen, holds an account: an absent file has an empty version. */
const holdsAccount = (file: AuthFileView): boolean => file.version !== ''

/** Whether an account exists now: one stat of the auth file. */
const accountExists = (): boolean => holdsAccount(checkAuthFile())

/** The auth file as it is on disk now: one stat, and the record dropped when the file changed. */
function checkAuthFile(): AuthFileView {
  const version = fileVersion(AUTH_FILE)
  return authFile?.version === version ? authFile : noteAuthFile(version)
}

/**
 * Whether the auth file existed when last seen, without touching the disk. A check in the background notices a
 * file removed or replaced by hand (account recovery) for the requests that follow.
 */
function authFileSeen(): boolean {
  if (!authFile) return accountExists()
  if (!authFileChecking) {
    authFileChecking = true
    const change = authFileChange
    void fileVersionAsync(AUTH_FILE).then(version => {
      authFileChecking = false
      if (change === authFileChange && authFile?.version !== version) noteAuthFile(version)
    })
  }
  return holdsAccount(authFile)
}

/** The stored account, read from disk only when the file changed since it was last read; null while there is none. */
function storedAuthRecord(): StoredAuthRecord | null {
  const file = checkAuthFile()
  if (!holdsAccount(file)) return null
  return (file.record ??= loadAuthRecord())
}

/** The stored account, or the refusal a sign-in gets while there is none. */
function accountRecord(): StoredAuthRecord {
  const record = storedAuthRecord()
  if (!record) throw new AuthError(409, 'Create the administrator account first')
  return record
}

function sameRecord(left: StoredAuthRecord | null, right: StoredAuthRecord): boolean {
  return left?.username === right.username && left.password_hash === right.password_hash
}

async function withAccountLock<T>(operation: () => Promise<T>): Promise<T> {
  const previous = accountQueue
  let release!: () => void
  accountQueue = new Promise<void>(resolve => {
    release = resolve
  })
  await previous
  try {
    return await operation()
  } finally {
    release()
  }
}

function deriveLegacyPassword(password: string, salt: Buffer): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
  scrypt(password, salt, 64, { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
    if (error) reject(error)
    else resolve(key)
  })
  return promise
}

async function createAuthRecord(username: string, password: string): Promise<AuthRecord> {
  return { version: 2, username, password_hash: await argon2.hash(password, ARGON2_OPTIONS) }
}

function saveAuthRecord(record: AuthRecord): void {
  writeJsonAtomic(AUTH_FILE, record, true, 0o600)
  noteAuthFile(fileVersion(AUTH_FILE), record)
}

async function verifyPassword(record: StoredAuthRecord, password: string): Promise<boolean> {
  if (record.version === 2) return argon2.verify(record.password_hash, password)
  const actualHash = await deriveLegacyPassword(password, Buffer.from(record.salt, 'base64'))
  const expectedHash = Buffer.from(record.password_hash, 'base64')
  return actualHash.length === expectedHash.length && timingSafeEqual(actualHash, expectedHash)
}

/** The username and password as submitted, as text: the username without surrounding spaces. */
function credentialsOf(usernameValue: unknown, passwordValue: unknown): { username: string; password: string } {
  return { username: String(usernameValue ?? '').trim(), password: String(passwordValue ?? '') }
}

function validateCredentials(usernameValue: unknown, passwordValue: unknown): { username: string; password: string } {
  const { username, password } = credentialsOf(usernameValue, passwordValue)
  // oxlint-disable-next-line no-control-regex -- usernames must not contain control characters
  if (username.length < 3 || username.length > 64 || /[\u0000-\u001f\u007f]/.test(username)) {
    throw new AuthError(400, 'Username must be between 3 and 64 characters')
  }
  if (password.length < 10) throw new AuthError(400, 'Password must contain at least 10 characters')
  if (password.length > 1024) throw new AuthError(400, 'Password is too long')
  return { username, password }
}

function loadAuthRecord(): StoredAuthRecord {
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(readFileSync(AUTH_FILE, 'utf8')) as Record<string, unknown>
  } catch {
    throw new AuthError(500, 'Could not read the authentication file')
  }
  if (!isRecord(parsed)) throw new AuthError(500, 'The authentication file is invalid')
  const validBase = typeof parsed.username === 'string' && typeof parsed.password_hash === 'string'
  const validLegacy = parsed.version === 1 && typeof parsed.salt === 'string'
  if (!validBase || (parsed.version !== 2 && !validLegacy)) {
    throw new AuthError(500, 'The authentication file is invalid')
  }
  return parsed as unknown as StoredAuthRecord
}

/** The session token the request's session cookie carries, live or not; null without one. */
export function requestToken(request: IncomingMessage): string | null {
  const header = request.headers.cookie || ''
  for (const part of header.split(';')) {
    const [name, ...valueParts] = part.trim().split('=')
    if (name !== SESSION_COOKIE) continue
    try {
      return decodeURIComponent(valueParts.join('='))
    } catch {
      return null
    }
  }
  return null
}

/** The username of the request's live session, whether or not the account still exists. */
function sessionUsername(request: IncomingMessage): string | null {
  const token = requestToken(request)
  if (!token) return null
  const session = sessions.get(token)
  if (!session) return null
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token)
    saveSessions()
    return null
  }
  return session.username
}

function createSession(username: string): string {
  const token = randomBytes(32).toString('base64url')
  sessions.set(token, { username, expiresAt: Date.now() + SESSION_TTL_SECONDS * 1000 })
  saveSessions()
  return token
}

function failedLogins(address: string): number {
  const limit = loginLimits.get(address)
  if (!limit || limit.resetAt <= Date.now()) {
    loginLimits.delete(address)
    return 0
  }
  return limit.attempts
}

function checkLoginLimit(address: string): void {
  if (failedLogins(address) < LOGIN_ATTEMPTS_PER_WINDOW) return
  const minutes = Math.max(1, Math.ceil((loginLimits.get(address)!.resetAt - Date.now()) / 60_000))
  throw new AuthError(429, `Too many login attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`)
}

/**
 * Waits until a sign-in from `address` may be verified, and resolves to the call that ends its turn once its outcome
 * is recorded. Sign-ins verify in parallel, but those still being verified count against the limit as if they were
 * going to fail: a burst of wrong passwords cannot run past it, while correct ones beyond it wait their turn.
 */
async function admitLogin(address: string): Promise<() => void> {
  for (;;) {
    checkLoginLimit(address)
    const verifying = loginsVerifying.get(address) ?? new Set<Promise<void>>()
    if (failedLogins(address) + verifying.size < LOGIN_ATTEMPTS_PER_WINDOW) {
      const turn = Promise.withResolvers<void>()
      verifying.add(turn.promise)
      loginsVerifying.set(address, verifying)
      return () => {
        verifying.delete(turn.promise)
        if (loginsVerifying.get(address) === verifying && !verifying.size) loginsVerifying.delete(address)
        turn.resolve()
      }
    }
    await Promise.race(verifying)
  }
}

function recordFailedLogin(address: string): void {
  const now = Date.now()
  const current = loginLimits.get(address)
  if (!current || current.resetAt <= now) {
    loginLimits.set(address, { attempts: 1, resetAt: now + LOGIN_WINDOW_MS })
  } else {
    current.attempts += 1
  }
}

function recordSetupAttempt(address: string): void {
  const now = Date.now()
  const current = setupLimits.get(address)
  if (!current || current.resetAt <= now) setupLimits.set(address, { attempts: 1, resetAt: now + LOGIN_WINDOW_MS })
  else current.attempts += 1
}

function checkSetupLimit(address: string): void {
  const now = Date.now()
  const limit = setupLimits.get(address)
  if (!limit || limit.resetAt <= now) {
    setupLimits.delete(address)
    return
  }
  if (limit.attempts >= LOGIN_ATTEMPTS_PER_WINDOW) throw new AuthError(429, 'Too many setup attempts. Try again later.')
}

export function authState(request: IncomingMessage): AuthState {
  const setupRequired = !accountExists()
  const username = setupRequired ? null : sessionUsername(request)
  return { setup_required: setupRequired, authenticated: username !== null, username }
}

export function isAuthenticated(request: IncomingMessage): boolean {
  return authFileSeen() && sessionUsername(request) !== null
}

export async function setupAccount(
  request: IncomingMessage,
  usernameValue: unknown,
  passwordValue: unknown,
): Promise<{ token: string; username: string }> {
  return withAccountLock(() => setupAccountLocked(request, usernameValue, passwordValue))
}

async function setupAccountLocked(
  request: IncomingMessage,
  usernameValue: unknown,
  passwordValue: unknown,
): Promise<{ token: string; username: string }> {
  if (accountExists()) throw new AuthError(409, 'An administrator account already exists')
  const address = clientAddress(request)
  checkSetupLimit(address)
  recordSetupAttempt(address)
  const { username, password } = validateCredentials(usernameValue, passwordValue)
  const record = await createAuthRecord(username, password)
  mkdirSync(dirname(AUTH_FILE), { recursive: true })
  try {
    writeFileSync(AUTH_FILE, JSON.stringify(record, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  } catch (error: unknown) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')
      throw new AuthError(409, 'An administrator account already exists')
    throw error
  }
  noteAuthFile(fileVersion(AUTH_FILE), record)
  setupLimits.delete(address)
  // Sessions of an account removed by hand end with it; the new session is saved with them gone.
  sessions.clear()
  return { token: createSession(username), username }
}

/** The last legacy record migrated, by its hash, and the record that replaced it. */
let lastMigration: { from: string; to: AuthRecord } | undefined

/**
 * Rewrites a legacy record verified with `password` as Argon2id, once however many sign-ins verified it, and
 * resolves to the record that replaced it, or null when something else rewrote it meanwhile.
 */
function migrateLegacyRecord(verified: LegacyAuthRecord, password: string): Promise<AuthRecord | null> {
  return withAccountLock(async () => {
    if (lastMigration?.from === verified.password_hash) return lastMigration.to
    if (!sameRecord(storedAuthRecord(), verified)) return null
    const record = await createAuthRecord(verified.username, password)
    saveAuthRecord(record)
    lastMigration = { from: verified.password_hash, to: record }
    return record
  })
}

function basicFingerprint(username: string, password: string, record: StoredAuthRecord): string {
  return createHmac('sha256', basicKey)
    .update(JSON.stringify([username, password, record.password_hash]))
    .digest('base64url')
}

/**
 * Checks webhook Basic credentials like a sign-in, and resolves to the username. Credentials verified in the last
 * five minutes are accepted without verifying them again, as long as the auth file has not changed since; a burst of
 * the same credentials verifies them once. Only a keyed fingerprint of accepted credentials is kept, never the
 * password. Refused credentials are verified, and counted against the per-address limit, every time.
 */
export async function verifyBasicCredentials(
  request: IncomingMessage,
  usernameValue: unknown,
  passwordValue: unknown,
): Promise<string> {
  const { username, password } = credentialsOf(usernameValue, passwordValue)
  const record = accountRecord()
  const fingerprint = basicFingerprint(username, password, record)
  const trustedUntil = basicVerified.get(fingerprint)
  if (trustedUntil !== undefined && trustedUntil > Date.now()) {
    const address = clientAddress(request)
    checkLoginLimit(address)
    loginLimits.delete(address)
    return record.username
  }
  basicVerified.delete(fingerprint)
  const verifying = basicVerifying.get(fingerprint)
  if (verifying) {
    // Credentials the burst's verification refused are verified again, so each refusal counts against the limit.
    if (await verifying) return verifyBasicCredentials(request, usernameValue, passwordValue)
    return (await verifyAccount(request, username, password)).username
  }
  const accepted = Promise.withResolvers<boolean>()
  basicVerifying.set(fingerprint, accepted.promise)
  try {
    const verified = await verifyAccount(request, username, password)
    basicVerified.set(basicFingerprint(username, password, verified), Date.now() + BASIC_TRUST_MS)
    accepted.resolve(true)
    return verified.username
  } catch (error: unknown) {
    accepted.resolve(false)
    throw error
  } finally {
    basicVerifying.delete(fingerprint)
  }
}

/**
 * Checks a username and password against the stored account, without waiting for other sign-ins, and resolves to
 * the account record they were checked against. A legacy record is migrated once verified. The account is checked
 * again once verification ends, so credentials changed meanwhile are refused: whatever the caller does next with the
 * answer, it does before any later change, which then undoes it.
 */
async function verifyAccount(
  request: IncomingMessage,
  usernameValue: unknown,
  passwordValue: unknown,
): Promise<StoredAuthRecord> {
  accountRecord()
  const address = clientAddress(request)
  const endTurn = await admitLogin(address)
  try {
    const { username, password } = credentialsOf(usernameValue, passwordValue)
    if (username.length > 64 || password.length > 1024) {
      recordFailedLogin(address)
      throw new AuthError(401, 'Invalid username or password')
    }
    const record = accountRecord()
    const validHash = await verifyPassword(record, password)
    if (username !== record.username || !validHash) {
      recordFailedLogin(address)
      throw new AuthError(401, 'Invalid username or password')
    }
    loginLimits.delete(address)
    const verified = record.version === 1 ? await migrateLegacyRecord(record, password) : record
    if (!verified || !sameRecord(storedAuthRecord(), verified)) throw new AuthError(401, 'Invalid username or password')
    return verified
  } finally {
    endTurn()
  }
}

export async function login(
  request: IncomingMessage,
  usernameValue: unknown,
  passwordValue: unknown,
): Promise<{ token: string; username: string }> {
  const { username } = await verifyAccount(request, usernameValue, passwordValue)
  return { token: createSession(username), username }
}

export async function updateAccount(
  request: IncomingMessage,
  currentPasswordValue: unknown,
  usernameValue: unknown,
  newPasswordValue: unknown,
): Promise<{ token: string; username: string }> {
  return withAccountLock(() => updateAccountLocked(request, currentPasswordValue, usernameValue, newPasswordValue))
}

async function updateAccountLocked(
  request: IncomingMessage,
  currentPasswordValue: unknown,
  usernameValue: unknown,
  newPasswordValue: unknown,
): Promise<{ token: string; username: string }> {
  if (!isAuthenticated(request)) throw new AuthError(401, 'Authentication required')
  const currentPassword = String(currentPasswordValue ?? '')
  if (!currentPassword) throw new AuthError(400, 'Current password is required')
  const current = storedAuthRecord()
  if (!current) throw new AuthError(401, 'Authentication required')
  if (!(await verifyPassword(current, currentPassword))) {
    throw new AuthError(401, 'Current password is incorrect')
  }
  const requestedPassword = String(newPasswordValue ?? '')
  const { username, password } = validateCredentials(usernameValue, requestedPassword || currentPassword)
  const record = await createAuthRecord(username, password)
  saveAuthRecord(record)
  sessions.clear()
  const token = createSession(username)
  return { token, username }
}

export function logout(request: IncomingMessage): void {
  const token = requestToken(request)
  if (token && sessions.delete(token)) saveSessions()
}

function requestIsSecure(request: IncomingMessage): boolean {
  const forwarded = request.headers['x-forwarded-proto']
  const protocol = Array.isArray(forwarded) ? forwarded[0] : forwarded
  return (
    protocol?.split(',')[0]?.trim().toLowerCase() === 'https' ||
    Boolean((request.socket as { encrypted?: boolean }).encrypted)
  )
}

export function sessionCookie(request: IncomingMessage, token: string): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}${requestIsSecure(request) ? '; Secure' : ''}`
}

export function expiredSessionCookie(request: IncomingMessage): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${requestIsSecure(request) ? '; Secure' : ''}`
}
