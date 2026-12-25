import { existsSync, readFileSync } from 'node:fs'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { stampedFile } from './file-version.js'
import { ENCRYPTED_SECRETS_FILE, SECRETS_KEY_FILE } from './paths.js'
import { createFileOnce } from './persistence.js'
import { log } from './logging.js'
import { SECRET_CONFIG_KEYS, type CredentialId, type SecretConfigKey } from '../shared/contracts.js'
import { errorMessage } from '../shared/errors.js'
import type { JsonObject } from './types.js'

export type SecretValues = Partial<Record<SecretConfigKey, string>> & { arr_instance_keys?: Record<string, string> }

export interface EncryptedSecretsPayload {
  version: 1
  algorithm: 'aes-256-gcm'
  iv: string
  tag: string
  ciphertext: string
  /** The credentials encrypted here, named so that a lost key does not hide which they were. Absent in what 3.6.3 saved. */
  holds?: CredentialId[]
  /** The credentials an earlier lost key took along, still to be entered again. */
  lost?: CredentialId[]
}

const SECRETS_AAD = Buffer.from('seadex-companion:secrets:v1', 'utf8')

/** The file is there, but reading it failed, so its content may be fine. */
export class CredentialFileReadError extends Error {}

function readCredentialFile(file: string, name: string): Buffer {
  try {
    return readFileSync(file)
  } catch (error) {
    throw new CredentialFileReadError(
      `${name} ${file} cannot be read: ${errorMessage(error)}. New credentials can only be saved once it can be.`,
      { cause: error },
    )
  }
}

const secretKeys = stampedFile(parseSecretKey)

export function loadSecretKey(createIfMissing = false): Buffer {
  if (!existsSync(SECRETS_KEY_FILE)) {
    if (!createIfMissing) {
      throw new Error(`The encryption key file ${SECRETS_KEY_FILE} is missing.`)
    }
    if (createFileOnce(SECRETS_KEY_FILE, randomBytes(32), 0o600))
      log('INFO', `Generated credential encryption key: ${SECRETS_KEY_FILE}`)
  }
  return secretKeys.read(SECRETS_KEY_FILE)
}

function parseSecretKey(file: string): Buffer {
  const raw = readCredentialFile(file, 'The encryption key file')
  const text = raw.toString('utf8').trim()
  if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, 'hex')
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    const decoded = Buffer.from(text, 'base64')
    if (decoded.length === 32) return decoded
  }
  if (raw.length === 32) return raw
  throw new Error(
    `${file} holds no valid encryption key (32 raw bytes, 64 hex characters, or base64 for 32 bytes). New credentials can only be saved once it is moved away.`,
  )
}

export function encryptSecretValues(secrets: SecretValues, key: Buffer): EncryptedSecretsPayload {
  if (key.length !== 32) throw new Error('AES-256-GCM requires a 32-byte encryption key')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(SECRETS_AAD)
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()])
  return {
    version: 1,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

export function decryptSecretValues(payload: EncryptedSecretsPayload, key: Buffer): SecretValues {
  if (payload.version !== 1 || payload.algorithm !== 'aes-256-gcm')
    throw new Error('The saved credentials are in an unsupported format.')
  if (key.length !== 32) throw new Error('AES-256-GCM requires a 32-byte encryption key')
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'))
    decipher.setAAD(SECRETS_AAD)
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'))
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(payload.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8')
    const parsed = JSON.parse(plaintext) as JsonObject
    const secrets: SecretValues = {}
    for (const keyName of SECRET_CONFIG_KEYS)
      if (typeof parsed[keyName] === 'string') secrets[keyName] = parsed[keyName]
    const instanceKeys = parsed.arr_instance_keys
    if (instanceKeys && typeof instanceKeys === 'object' && !Array.isArray(instanceKeys)) {
      const keys = Object.fromEntries(
        Object.entries(instanceKeys).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string' && Boolean(entry[1]),
        ),
      )
      if (Object.keys(keys).length) secrets.arr_instance_keys = keys
    }
    return secrets
  } catch {
    throw new Error('The encryption key does not match the saved credentials, or they are damaged.')
  }
}

export function loadEncryptedSecrets(): SecretValues {
  if (!existsSync(ENCRYPTED_SECRETS_FILE)) return {}
  const raw = readCredentialFile(ENCRYPTED_SECRETS_FILE, 'The credentials file')
  let payload: EncryptedSecretsPayload | null = null
  try {
    payload = JSON.parse(raw.toString('utf8'))
  } catch {
    /* reported as damaged below */
  }
  if (!payload) throw new Error(`The saved credentials in ${ENCRYPTED_SECRETS_FILE} are damaged.`)
  return decryptSecretValues(payload, loadSecretKey())
}
