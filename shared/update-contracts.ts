export type UpdateInstallMode = 'in_app' | 'image_required' | 'unavailable'

export interface UpdateFailure {
  version: string
  restored: string
  reason: string
  at: string
}

/** The last install asked for since the server started, by the name its browser gave it. */
export type InstallRun = { attempt: string } & (
  { state: 'installing' } | { state: 'restarting'; version: string } | { state: 'failed'; message: string }
)

export interface UpdateStatus {
  current: string
  image: string
  managed: boolean
  last_failure: UpdateFailure | null
  install_run: InstallRun | null
}

export interface UpdateInfo extends UpdateStatus {
  latest: string | null
  url: string | null
  install: { mode: UpdateInstallMode; reasons: string[] } | null
}
