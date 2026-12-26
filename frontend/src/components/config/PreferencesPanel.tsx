import ReleasePreferencesEditor from '../ReleasePreferencesEditor'
import type { DraftSetter } from '../../config-services'
import type { Config } from '../../types'
import { SettingsPanel } from './SettingsTabs'

interface Props {
  base: string
  active: boolean
  draft: Config
  knownTrackers: string[]
  set: DraftSetter
}

export default function PreferencesPanel({ base, active, draft, knownTrackers, set }: Props) {
  return (
    <SettingsPanel base={base} tab="preferences" active={active}>
      <ReleasePreferencesEditor
        preferences={draft.release_preferences}
        verify={draft.verify_release_files}
        trackerMode={draft.tracker_mode}
        knownTrackers={knownTrackers}
        onChange={next => set('release_preferences', next)}
        onVerifyChange={checked => set('verify_release_files', checked)}
        onTrackerModeChange={mode => set('tracker_mode', mode)}
      />
    </SettingsPanel>
  )
}
