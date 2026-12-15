import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * What an app bundle needs from the Docker image it runs in. The Dockerfile, the entrypoint and server/launcher.ts are
 * hashed as text: any edit to them, even to a comment, makes a release that needs a new image.
 */
export interface RuntimeIdentity {
  format: 1
  node: string
  image: string
  launcher: string
  dependencies: Record<string, string>
}

export const RUNTIME_IDENTITY_FILE = 'runtime.json'

export const UPDATE_MANIFEST_ASSET = 'seadex-companion-update.json'
export const bundleAssetName = (version: string) => `seadex-companion-app-${version}.tar.gz`

const sha256 = (...parts: string[]) => {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part.replace(/\r\n/g, '\n')).update('\0')
  return hash.digest('hex')
}

export function computeRuntimeIdentity(root: string): RuntimeIdentity {
  const read = (path: string) => readFileSync(join(root, path), 'utf8')
  const dockerfile = read('Dockerfile')
  const lock = JSON.parse(read('package-lock.json')) as {
    packages?: Record<string, { version?: string; dev?: boolean }>
  }
  const dependencies: Record<string, string> = {}
  for (const [path, entry] of Object.entries(lock.packages || {})) {
    if (!path.startsWith('node_modules/') || entry.dev) continue
    dependencies[path.slice('node_modules/'.length)] = String(entry.version || '')
  }
  return {
    format: 1,
    node: dockerfile.match(/^FROM\s+node:(\d+)/im)?.[1] || 'unknown',
    image: sha256(dockerfile, read('docker-entrypoint.sh')),
    launcher: sha256(read(join('server', 'launcher.ts'))),
    dependencies: Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b))),
  }
}

export function isRuntimeIdentity(value: unknown): value is RuntimeIdentity {
  const record = value as Partial<RuntimeIdentity> | null
  return Boolean(
    record?.format === 1 &&
    typeof record.node === 'string' &&
    typeof record.image === 'string' &&
    typeof record.launcher === 'string' &&
    record.dependencies &&
    typeof record.dependencies === 'object',
  )
}

export function runtimeDifferences(installed: RuntimeIdentity, required: unknown): string[] {
  if (!isRuntimeIdentity(required)) return ['This release describes its container requirements in a newer format.']
  const reasons: string[] = []
  if (installed.node !== required.node)
    reasons.push(`Node.js changes from version ${installed.node} to ${required.node}.`)
  else if (installed.image !== required.image) reasons.push('The container base system or startup script changes.')
  if (installed.launcher !== required.launcher) reasons.push('The built-in update launcher changes.')
  const names = new Set([...Object.keys(installed.dependencies), ...Object.keys(required.dependencies)])
  const changed: string[] = []
  let nativeChanged = false
  for (const name of [...names].sort()) {
    const before = installed.dependencies[name]
    const after = required.dependencies[name]
    if (before === after) continue
    if (/-(linux|darwin|win32|android|freebsd|wasm32)(-|$)/.test(name)) {
      nativeChanged = true
      continue
    }
    changed.push(
      before && after ? `${name} ${before} → ${after}` : after ? `${name} ${after} (new)` : `${name} (removed)`,
    )
  }
  if (changed.length)
    reasons.push(
      `Server dependencies change: ${changed.slice(0, 4).join(', ')}${changed.length > 4 ? `, and ${changed.length - 4} more` : ''}.`,
    )
  else if (nativeChanged) reasons.push('Native server components change.')
  return reasons
}
