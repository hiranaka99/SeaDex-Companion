import { memo } from 'react'
import { DEFAULT_RELEASE_PREFERENCES, DEFAULT_TRACKER_MODE } from '../../../../shared/settings'
import ReleasePreferencesEditor from '../ReleasePreferencesEditor'
import type { ConfigDraft, DraftSetter } from '../../config-services'
import { SettingsPanel } from './SettingsTabs'

/** The settings the release preferences panel shows; it is given these and no others. */
export const PREFERENCES_FIELDS = [
  'release_preferences',
  'verify_release_files',
  'tracker_mode',
] as const satisfies readonly (keyof ConfigDraft)[]

interface Props {
  base: string
  active: boolean
  draft: Pick<ConfigDraft, (typeof PREFERENCES_FIELDS)[number]>
  /** Trackers named by the current results, offered as one-click choices. */
  knownTrackers: string[]
  set: DraftSetter
}

/** Which release SeaDex Companion aims for, and what counts as already having it. */
function PreferencesPanel({ base, active, draft, knownTrackers, set }: Props) {
  return (
    <SettingsPanel base={base} tab="preferences" active={active}>
      <ReleasePreferencesEditor
        preferences={draft.release_preferences || DEFAULT_RELEASE_PREFERENCES}
        verify={draft.verify_release_files !== false}
        trackerMode={draft.tracker_mode || DEFAULT_TRACKER_MODE}
        knownTrackers={knownTrackers}
        onChange={next => set('release_preferences', next)}
        onVerifyChange={checked => set('verify_release_files', checked)}
        onTrackerModeChange={mode => set('tracker_mode', mode)}
      />
    </SettingsPanel>
  )
}

/** Hidden, it stays mounted for the browser's form validation, and skips rendering while its props are unchanged. */
export default memo(PreferencesPanel)
