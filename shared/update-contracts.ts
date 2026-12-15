export type UpdateInstallMode = 'in_app' | 'image_required' | 'unavailable'

export interface UpdateFailure {
  version: string
  restored: string
  reason: string
  at: string
}

export interface UpdateStatus {
  current: string
  image: string
  managed: boolean
  last_failure: UpdateFailure | null
}

export interface UpdateInfo extends UpdateStatus {
  latest: string | null
  url: string | null
  install: { mode: UpdateInstallMode; reasons: string[] } | null
}
