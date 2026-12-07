import { memo } from 'react'
import type { SecretConfigKey } from '../../../../shared/contracts'
import Icon from '../Icons'
import type { ConfigDraft, DraftSetter, IntegrationService } from '../../config-services'
import { Field, IntegrationCard, ToggleRow, type ConnectionState } from './parts'
import { SettingsPanel } from './SettingsTabs'

/** The settings the notifications panel shows; it is given these and no others. */
export const NOTIFICATIONS_FIELDS = [
  'notify_enabled',
  'notify_import_problems',
  'webhook',
  'webhook_configured',
] as const satisfies readonly (keyof ConfigDraft)[]

interface Props {
  base: string
  active: boolean
  draft: Pick<ConfigDraft, (typeof NOTIFICATIONS_FIELDS)[number]>
  configured: boolean
  connection: ConnectionState
  set: DraftSetter
  onClearSecret: (name: SecretConfigKey) => void
  onTest: (service: IntegrationService) => Promise<boolean>
}

/** Discord notifications about upgrades and problems. */
function NotificationsPanel({ base, active, draft, configured, connection, set, onClearSecret, onTest }: Props) {
  return (
    <SettingsPanel base={base} tab="notifications" active={active}>
      <IntegrationCard
        brand="discord"
        title="Discord"
        description="Notify a channel about upgrades and problems"
        configured={configured}
        connection={connection}
        onTest={() => void onTest('discord')}
        testLabel="Send test message"
      >
        <ToggleRow
          label="Discord notifications"
          hint="Send newly discovered upgrades, and seasons that lose their best release because their files changed"
          checked={!!draft.notify_enabled}
          onChange={checked => set('notify_enabled', checked)}
        />
        {!!draft.notify_enabled && (
          <ToggleRow
            label="Import problems"
            hint="Also notify when Sonarr or Radarr does not import a finished download"
            checked={draft.notify_import_problems !== false}
            onChange={checked => set('notify_import_problems', checked)}
          />
        )}
        <Field
          name="webhook"
          type="url"
          label="Webhook URL"
          placeholder="https://discord.com/api/webhooks/…"
          configured={!!draft.webhook_configured}
          onClear={() => onClearSecret('webhook')}
          form={draft}
          set={set}
        />
        <div className="text-xs leading-relaxed text-muted">
          <Icon name="bell" size={15} className="mr-2 inline text-accent-bright" />
          The test button sends one visible test message to the configured channel.
        </div>
      </IntegrationCard>
    </SettingsPanel>
  )
}

/** Hidden, it stays mounted for the browser's form validation, and skips rendering while its props are unchanged. */
export default memo(NotificationsPanel)
