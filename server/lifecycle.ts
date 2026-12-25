import { HttpError } from './http-error.js'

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

export const updateInstalling = (): boolean => installing

export function holdForInstall(): void {
  if (installing) throw new HttpError(409, 'An update is already being installed')
  installing = true
}

export function endInstallHold(): void {
  installing = false
}

export function refuseDuringInstall(): void {
  if (installing) throw new HttpError(409, 'An update is being installed. Try again when it is done.', { ok: false })
}
