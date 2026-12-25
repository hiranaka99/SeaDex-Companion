import { refusedByServer } from './api.js'
import type { UpdateFailure, UpdateStatus } from '../../shared/update-contracts.js'

const POLL_MS = 2_000
const ANSWER_TIMEOUT_MS = 3 * 60_000

export interface InstallPorts {
  install(attempt: string): Promise<{ version: string }>
  readStatus(): Promise<UpdateStatus>
  wait(milliseconds: number): Promise<unknown>
  now(): number
}

export type InstallOutcome = { updated: string } | { title: string; message: string }

const notApplied = (message: string): InstallOutcome => ({ title: 'Update not applied', message })

const rolledBack = ({ version, reason, restored }: UpdateFailure): InstallOutcome =>
  notApplied(`v${version} ${reason}, so SeaDex Companion returned to v${restored}. The Server log has details.`)

/**
 * Installs the update and follows the server into it. A lost connection says nothing about the install, which goes on
 * without it, so what happened is then read from the server's status.
 */
export async function runInstall(
  from: Pick<UpdateStatus, 'current' | 'last_failure'>,
  ports: InstallPorts,
  onRestarting: (version: string) => void,
  signal?: AbortSignal,
): Promise<InstallOutcome | null> {
  const attempt = `${ports.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  let version = ''
  const restarting = (installed: string) => {
    version = installed
    onRestarting(installed)
  }
  try {
    restarting((await ports.install(attempt)).version)
  } catch (error) {
    if (refusedByServer(error)) return notApplied(error.message)
  }
  let deadline = ports.now() + ANSWER_TIMEOUT_MS
  while (ports.now() <= deadline) {
    await ports.wait(POLL_MS)
    if (signal?.aborted) return null
    const status = await ports.readStatus().catch(() => null)
    if (!status) continue
    const run = status.install_run?.attempt === attempt ? status.install_run : null
    if (run?.state === 'failed') return notApplied(run.message)
    if (run?.state === 'restarting' && version) continue
    if (run) {
      if (run.state === 'restarting') restarting(run.version)
      deadline = ports.now() + ANSWER_TIMEOUT_MS
      continue
    }
    if (version ? status.current === version : status.current !== from.current) return { updated: status.current }
    const failure = status.last_failure
    if (failure && (version ? failure.version === version : failure.at !== from.last_failure?.at))
      return rolledBack(failure)
    if (!version)
      return notApplied(`SeaDex Companion still runs v${status.current} and is not installing an update. Try again.`)
  }
  return version
    ? {
        title: 'Restart not finished',
        message:
          'The restart is taking longer than expected. Reload this page in a minute, or check the container logs if SeaDex Companion does not come back.',
      }
    : {
        title: 'Update not confirmed',
        message:
          'SeaDex Companion stopped answering, so whether the update was installed is unknown. Reload this page in a minute, or check the container logs if SeaDex Companion does not come back.',
      }
}
