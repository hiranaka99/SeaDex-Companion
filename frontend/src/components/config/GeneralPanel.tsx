import { memo } from 'react'
import {
  DEFAULT_DATETIME_FORMAT,
  formatDateTime,
  isValidDateTimeFormat,
  parseTimestamp,
} from '../../../../shared/datetime-format'
import { control, cx } from '../../styles'
import type { ConfigDraft, DraftSetter } from '../../config-services'
import ChangePasswordForm from './ChangePasswordForm'
import { subheading, ToggleRow } from './parts'
import { SettingsPanel } from './SettingsTabs'

/** The settings the general panel shows; it is given these and no others. */
export const GENERAL_FIELDS = ['datetime_format', 'send_usage_data'] as const satisfies readonly (keyof ConfigDraft)[]

interface Props {
  base: string
  active: boolean
  draft: Pick<ConfigDraft, (typeof GENERAL_FIELDS)[number]>
  /** The saved format, previewed while the draft has none. */
  savedFormat: string | undefined
  /** When the last scan ran, the time the preview shows; now when no scan has run. */
  lastRun: string | null | undefined
  username: string
  set: DraftSetter
  onAccountUpdated: (username: string) => void
}

/** How dates and times are written, anonymous usage data, and the account's password. */
function GeneralPanel({ base, active, draft, savedFormat, lastRun, username, set, onAccountUpdated }: Props) {
  const formatCandidate = draft.datetime_format ?? savedFormat ?? DEFAULT_DATETIME_FORMAT
  const previewDateTime = formatDateTime(
    parseTimestamp(lastRun) ?? new Date(),
    isValidDateTimeFormat(formatCandidate) ? formatCandidate : DEFAULT_DATETIME_FORMAT,
  )
  return (
    <SettingsPanel base={base} tab="general" active={active}>
      <div>
        <label htmlFor="datetime-format-input" className={cx(subheading, 'block')}>
          Date &amp; time format
        </label>
        <p className="mt-1 mb-3 text-xs text-muted">
          Used for scan times, history, and detected changes. Tokens:{' '}
          <code className="rounded bg-canvas-soft px-1 py-0.5 text-ink">YYYY YY MM M DD D HH H mm m ss s</code>; other
          characters are kept literally.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <input
            id="datetime-format-input"
            className={cx(control, 'w-full max-w-64 bg-canvas-soft font-mono')}
            type="text"
            name="datetime_format"
            placeholder={DEFAULT_DATETIME_FORMAT}
            value={draft.datetime_format ?? ''}
            onChange={event => set('datetime_format', event.target.value)}
            aria-describedby="datetime-format-preview"
          />
          <span id="datetime-format-preview" className="text-xs text-muted" role="status">
            Preview: <span className="font-semibold text-ink">{previewDateTime}</span>
          </span>
        </div>
        {draft.datetime_format && !isValidDateTimeFormat(draft.datetime_format) && (
          <p className="mt-2 mb-0 text-xs text-bad">
            Use only the tokens above with punctuation such as <code className="text-ink">. - / : , space</code> between
            them.
          </p>
        )}
      </div>
      <div>
        <h3 className={subheading}>Usage data</h3>
        <ToggleRow
          className="mt-1"
          label="Send anonymous usage data"
          hint="Once a day, sends the app version, platform, library size range, and which integrations are set up, under a random ID. Never addresses, names, API keys, or titles."
          checked={draft.send_usage_data !== false}
          onChange={checked => set('send_usage_data', checked)}
        />
      </div>
      <ChangePasswordForm username={username} onAccountUpdated={onAccountUpdated} />
    </SettingsPanel>
  )
}

/** Hidden, it stays mounted for the browser's form validation, and skips rendering while its props are unchanged. */
export default memo(GeneralPanel)
