import { formatBytes } from '../utils'
import Icon from './Icons'
import type { DiskSpaceCheck, DownloadPreflight } from '../api'
import { clientName } from '../download-entry'

function DiskStatus({ check }: { check: DiskSpaceCheck }) {
  const free = check.free_bytes === null ? null : formatBytes(check.free_bytes) || '0 B'
  if (check.sufficient === true)
    return (
      <span className="inline-flex items-center gap-1 font-semibold text-good">
        <Icon name="check" size={13} />
        {free} free
      </span>
    )
  if (check.sufficient === false)
    return (
      <span className="inline-flex items-center gap-1 font-semibold text-bad">
        <Icon name="alert" size={13} />
        only {free} free
      </span>
    )
  if (free === null) return <span className="font-semibold text-warn">free space unknown</span>
  return (
    <span
      className="font-semibold text-warn"
      title={check.unknown_units ? 'The download size is an estimate, so a fit cannot be confirmed' : undefined}
    >
      {free} free · not confirmed
    </span>
  )
}

export function DiskLine({ check, showRemaining = false }: { check: DiskSpaceCheck; showRemaining?: boolean }) {
  return (
    <li className="flex flex-col gap-0.5 py-2 first:pt-0 last:pb-0">
      <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
        <span className="min-w-0 font-semibold text-ink wrap-anywhere" title={check.path || undefined}>
          {check.label || clientName(check.client)}
        </span>
        <span className="flex flex-wrap items-baseline gap-x-2 tabular-nums">
          <span className="text-muted">needs {formatBytes(check.required_bytes) || '0 B'}</span>
          <DiskStatus check={check} />
        </span>
      </span>
      {showRemaining && check.free_bytes !== null && check.sufficient !== null && !check.unknown_units && (
        <span className="text-xs font-semibold tabular-nums text-ink">
          {formatBytes(Math.abs(check.free_bytes - check.required_bytes)) || '0 B'}
          {check.free_bytes >= check.required_bytes ? ' free after download' : ' short'}
        </span>
      )}
      {check.reason && <span className="text-xs text-muted-dim">{check.reason}</span>}
    </li>
  )
}

export function spaceAckDetail(preflight: DownloadPreflight | null | undefined): string {
  const checks = preflight?.disk_space || []
  if (checks.some(check => check.sufficient === false))
    return 'At least one folder has less free space than this needs. Downloads stall until space is freed.'
  const estimated =
    checks.every(check => check.free_bytes !== null) &&
    checks.some(check => check.sufficient === null && check.unknown_units > 0)
  return `${estimated ? 'The download size is an estimate, so the' : 'The'} fit cannot be confirmed. Downloads stall if the disk fills up.`
}
