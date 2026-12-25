import { HttpError } from './http-error.js'
import type { InstallRun } from '../shared/update-contracts.js'

let restartHandler: (() => void) | null = null

export function onRestartRequest(handler: (() => void) | null): void {
  restartHandler = handler
}

export function requestRestart(): boolean {
  if (!restartHandler) return false
  restartHandler()
  return true
}

let installing = false
let run: InstallRun | null = null

export const updateInstalling = (): boolean => installing

export const installRun = (): InstallRun | null => run

export function holdForInstall(attempt = ''): void {
  if (installing) throw new HttpError(409, 'An update is already being installed')
  installing = true
  run = { attempt, state: 'installing' }
}

export function installFinished(version: string): void {
  if (run) run = { attempt: run.attempt, state: 'restarting', version }
}

export function installFailed(message: string): void {
  if (run) run = { attempt: run.attempt, state: 'failed', message }
  endInstallHold()
}

export function endInstallHold(): void {
  installing = false
}

export function refuseDuringInstall(): void {
  if (installing) throw new HttpError(409, 'An update is being installed. Try again when it is done.', { ok: false })
}
