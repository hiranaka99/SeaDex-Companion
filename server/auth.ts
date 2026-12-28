import { isRecord } from '../shared/guards.js'
import { createFileOnce, writeJsonAtomic } from './persistence.js'
import { existsSync, readFileSync } from 'node:fs'
import { createHmac, randomBytes } from 'node:crypto'
import argon2, { Algorithm } from '@node-rs/argon2'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { fileVersion } from './file-version.js'
import { DATA_DIR } from './paths.js'
import { log } from './logging.js'
import { HttpError } from './http-error.js'
import { clientAddress } from './http-response.js'
import type { AuthState } from '../shared/contracts.js'
import { errorMessage } from '../shared/errors.js'

export const AUTH_FILE = join(DATA_DIR, 'auth.json')
export const AUTH_SESSIONS_FILE = join(DATA_DIR, 'auth_sessions.json')
// Browsers never let a plain HTTP answer replace a Secure cookie, so each scheme has its own. 3.8.0 and earlier used
// the first name for both, so both are read whatever the scheme.
const SECURE_SESSION_COOKIE = 'seadex_session'
const HTTP_SESSION_COOKIE = 'seadex_session_http'
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_ATTEMPTS_PER_WINDOW = 5
const BASIC_TRUST_MS = 5 * 60 * 1000
const ARGON2_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const

interface AuthRecord {
  version: 2
  username: string
  password_hash: string
}

interface Session {
  username: string
  expiresAt: number
}

interface LoginLimit {
  attempts: number
  resetAt: number
}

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
let accountQueue: Promise<void> = Promise.resolve()

interface AuthFileView {
  version: string
  record?: AuthRecord
}

let authFile: AuthFileView | undefined

/** Keys the fingerprints of verified Basic credentials; made anew by each process, so a restart trusts none. */
const basicKey = randomBytes(32)
const basicVerified = new Map<string, number>()

function noteAuthFile(version: string, record?: AuthRecord): AuthFileView {
  basicVerified.clear()
  return (authFile = { version, record })
}

const holdsAccount = (file: AuthFileView): boolean => file.version !== ''

const accountExists = (): boolean => holdsAccount(checkAuthFile())

function checkAuthFile(): AuthFileView {
  const version = fileVersion(AUTH_FILE)
  return authFile?.version === version ? authFile : noteAuthFile(version)
}

function storedAuthRecord(): AuthRecord | null {
  const file = checkAuthFile()
  if (!holdsAccount(file)) return null
  return (file.record ??= loadAuthRecord())
}

function accountRecord(): AuthRecord {
  const record = storedAuthRecord()
  if (!record) throw new AuthError(409, 'Create the administrator account first')
  return record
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

async function createAuthRecord(username: string, password: string): Promise<AuthRecord> {
  return { version: 2, username, password_hash: await argon2.hash(password, ARGON2_OPTIONS) }
}

function saveAuthRecord(record: AuthRecord): void {
  writeJsonAtomic(AUTH_FILE, record, true, 0o600)
  noteAuthFile(fileVersion(AUTH_FILE), record)
}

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

function loadAuthRecord(): AuthRecord {
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(readFileSync(AUTH_FILE, 'utf8')) as Record<string, unknown>
  } catch {
    throw new AuthError(500, 'Could not read the authentication file')
  }
  if (!isRecord(parsed)) throw new AuthError(500, 'The authentication file is invalid')
  const validBase = typeof parsed.username === 'string' && typeof parsed.password_hash === 'string'
  if (!validBase || parsed.version !== 2) {
    throw new AuthError(500, 'The authentication file is invalid')
  }
  return parsed as unknown as AuthRecord
}

function requestTokens(request: IncomingMessage): string[] {
  return (request.headers.cookie || '').split(';').flatMap(part => {
    const [name, ...valueParts] = part.trim().split('=')
    if (name !== SECURE_SESSION_COOKIE && name !== HTTP_SESSION_COOKIE) return []
    try {
      return [decodeURIComponent(valueParts.join('='))]
    } catch {
      return []
    }
  })
}

/** A browser may send two session cookies of which one has ended, so the one still signed in counts. */
export function requestToken(request: IncomingMessage): string | null {
  const tokens = requestTokens(request)
  return tokens.find(token => liveSession(token)) ?? tokens[0] ?? null
}

function liveSession(token: string): Session | null {
  const session = sessions.get(token)
  if (!session) return null
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token)
    try {
      saveSessions()
    } catch (error) {
      log('WARNING', `An expired session could not be removed from the session file: ${errorMessage(error)}`)
    }
    return null
  }
  return session
}

function sessionUsername(request: IncomingMessage): string | null {
  const token = requestToken(request)
  return token === null ? null : (liveSession(token)?.username ?? null)
}

function createSession(username: string): string {
  const token = randomBytes(32).toString('base64url')
  sessions.set(token, { username, expiresAt: Date.now() + SESSION_TTL_SECONDS * 1000 })
  saveSessions()
  return token
}

type LimitedAccess = 'login' | 'webhook'

/** Counted apart: behind a proxy Sonarr and the person share one address, and an old webhook password would lock both. */
const limitKey = (access: LimitedAccess, request: IncomingMessage): string => `${access}:${clientAddress(request)}`

function failedLogins(key: string): number {
  const limit = loginLimits.get(key)
  if (!limit || limit.resetAt <= Date.now()) {
    loginLimits.delete(key)
    return 0
  }
  return limit.attempts
}

function checkLoginLimit(key: string): void {
  if (failedLogins(key) < LOGIN_ATTEMPTS_PER_WINDOW) return
  const minutes = Math.max(1, Math.ceil((loginLimits.get(key)!.resetAt - Date.now()) / 60_000))
  throw new AuthError(429, `Too many login attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`)
}

function recordFailedLogin(key: string): void {
  const now = Date.now()
  const current = loginLimits.get(key)
  if (!current || current.resetAt <= now) {
    loginLimits.set(key, { attempts: 1, resetAt: now + LOGIN_WINDOW_MS })
  } else {
    current.attempts += 1
  }
}

export function authState(request: IncomingMessage): AuthState {
  const setupRequired = !accountExists()
  const username = setupRequired ? null : sessionUsername(request)
  return { setup_required: setupRequired, authenticated: username !== null, username }
}

export function isAuthenticated(request: IncomingMessage): boolean {
  return accountExists() && sessionUsername(request) !== null
}

export async function setupAccount(
  usernameValue: unknown,
  passwordValue: unknown,
): Promise<{ token: string; username: string }> {
  return withAccountLock(async () => {
    if (accountExists()) throw new AuthError(409, 'An administrator account already exists')
    const { username, password } = validateCredentials(usernameValue, passwordValue)
    const record = await createAuthRecord(username, password)
    if (!createFileOnce(AUTH_FILE, JSON.stringify(record, null, 2), 0o600))
      throw new AuthError(409, 'An administrator account already exists')
    noteAuthFile(fileVersion(AUTH_FILE), record)
    sessions.clear()
    return { token: createSession(username), username }
  })
}

function basicFingerprint(username: string, password: string, record: AuthRecord): string {
  return createHmac('sha256', basicKey)
    .update(JSON.stringify([username, password, record.password_hash]))
    .digest('base64url')
}

/** A username may hold a colon, so the account's own says where the password starts. */
function splitBasicCredentials(credentials: string, accountUsername: string): { username: string; password: string } {
  const separator = credentials.startsWith(`${accountUsername}:`) ? accountUsername.length : credentials.indexOf(':')
  return credentialsOf(credentials.slice(0, separator), credentials.slice(separator + 1))
}

/**
 * Only a keyed fingerprint of accepted credentials is kept, never the password. Refused ones are verified and counted
 * every time.
 */
export async function verifyBasicCredentials(request: IncomingMessage, credentials: string): Promise<string> {
  return withAccountLock(async () => {
    const record = accountRecord()
    const { username, password } = splitBasicCredentials(credentials, record.username)
    const fingerprint = basicFingerprint(username, password, record)
    const trustedUntil = basicVerified.get(fingerprint)
    if (trustedUntil !== undefined && trustedUntil > Date.now()) {
      const key = limitKey('webhook', request)
      checkLoginLimit(key)
      loginLimits.delete(key)
      return record.username
    }
    basicVerified.delete(fingerprint)
    await verifyAccount(limitKey('webhook', request), record, username, password)
    basicVerified.set(fingerprint, Date.now() + BASIC_TRUST_MS)
    return record.username
  })
}

/** Runs under the account lock, so the limit counts every earlier attempt and the account cannot change meanwhile. */
async function verifyAccount(limit: string, record: AuthRecord, username: string, password: string): Promise<void> {
  checkLoginLimit(limit)
  const tooLong = username.length > 64 || password.length > 1024
  if (tooLong || !(await argon2.verify(record.password_hash, password)) || username !== record.username) {
    recordFailedLogin(limit)
    throw new AuthError(401, 'Invalid username or password')
  }
  loginLimits.delete(limit)
}

export async function login(
  request: IncomingMessage,
  usernameValue: unknown,
  passwordValue: unknown,
): Promise<{ token: string; username: string }> {
  return withAccountLock(async () => {
    const record = accountRecord()
    const { username, password } = credentialsOf(usernameValue, passwordValue)
    await verifyAccount(limitKey('login', request), record, username, password)
    return { token: createSession(username), username }
  })
}

export async function updateAccount(
  request: IncomingMessage,
  currentPasswordValue: unknown,
  usernameValue: unknown,
  newPasswordValue: unknown,
): Promise<{ token: string; username: string }> {
  return withAccountLock(async () => {
    if (!isAuthenticated(request)) throw new AuthError(401, 'Authentication required')
    const currentPassword = String(currentPasswordValue ?? '')
    if (!currentPassword) throw new AuthError(400, 'Current password is required')
    const current = storedAuthRecord()
    if (!current) throw new AuthError(401, 'Authentication required')
    if (!(await argon2.verify(current.password_hash, currentPassword))) {
      throw new AuthError(401, 'Current password is incorrect')
    }
    const requestedPassword = String(newPasswordValue ?? '')
    const { username, password } = validateCredentials(usernameValue, requestedPassword || currentPassword)
    const record = await createAuthRecord(username, password)
    // Saved first: were only this write to fail, the next start would bring back the sessions of the old password.
    sessions.clear()
    saveSessions()
    saveAuthRecord(record)
    const token = createSession(username)
    return { token, username }
  })
}

export function logout(request: IncomingMessage): void {
  const tokens = requestTokens(request)
  if (!tokens.length) return
  for (const token of tokens) sessions.delete(token)
  // Also when it is no longer in memory: an earlier sign-out may have failed to write the file.
  saveSessions()
}

function requestIsSecure(request: IncomingMessage): boolean {
  const forwarded = request.headers['x-forwarded-proto']
  const protocol = Array.isArray(forwarded) ? forwarded[0] : forwarded
  return (
    protocol?.split(',')[0]?.trim().toLowerCase() === 'https' ||
    Boolean((request.socket as { encrypted?: boolean }).encrypted)
  )
}

const COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; SameSite=Strict'

export function sessionCookie(request: IncomingMessage, token: string): string {
  const secure = requestIsSecure(request)
  return `${secure ? SECURE_SESSION_COOKIE : HTTP_SESSION_COOKIE}=${encodeURIComponent(token)}; ${COOKIE_ATTRIBUTES}; Max-Age=${SESSION_TTL_SECONDS}${secure ? '; Secure' : ''}`
}

export function expiredSessionCookies(request: IncomingMessage): string[] {
  const secure = requestIsSecure(request) ? '; Secure' : ''
  return [SECURE_SESSION_COOKIE, HTTP_SESSION_COOKIE].map(name => `${name}=; ${COOKIE_ATTRIBUTES}; Max-Age=0${secure}`)
}
