import type { SecretConfigKey } from '../../../../shared/contracts'
import type { DraftSetter, IntegrationService } from '../../config-services'
import type { Config } from '../../types'
import { Field, IntegrationCard, ToggleRow, type ConnectionState } from './parts'
import { SettingsPanel } from './SettingsTabs'

interface Props {
  base: string
  active: boolean
  draft: Config
  configured: boolean
  connection: ConnectionState
  set: DraftSetter
  onClearSecret: (name: SecretConfigKey) => void
  onTest: (service: IntegrationService) => Promise<boolean>
}

export default function NotificationsPanel({
  base,
  active,
  draft,
  configured,
  connection,
  set,
  onClearSecret,
  onTest,
}: Props) {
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
          checked={draft.notify_enabled}
          onChange={checked => set('notify_enabled', checked)}
        />
        {draft.notify_enabled && (
          <ToggleRow
            label="Import problems"
            hint="Also notify when Sonarr or Radarr does not import a finished download"
            checked={draft.notify_import_problems}
            onChange={checked => set('notify_import_problems', checked)}
          />
        )}
        <Field
          name="webhook"
          type="url"
          label="Webhook URL"
          placeholder="https://discord.com/api/webhooks/…"
          configured={draft.webhook_configured}
          onClear={() => onClearSecret('webhook')}
          form={draft}
          set={set}
        />
      </IntegrationCard>
    </SettingsPanel>
  )
}
