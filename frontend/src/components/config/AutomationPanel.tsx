import { Button } from '../ui/button'
import { ARR_TAG_PATTERN, DEFAULT_ARR_TAGS, type ArrTagKey } from '../../../../shared/settings'
import Icon from '../Icons'
import { ARR_NAMES } from '../../../../shared/arr-instances.js'
import type { DraftSetter } from '../../config-services'
import type { Config, ScanSchedule } from '../../types'
import { CopyRow, Field, subheading, ToggleRow } from './parts'
import { ScheduleEditor } from './ScheduleEditor'
import { SettingsPanel } from './SettingsTabs'

const TAG_FIELDS: [ArrTagKey, string, string][] = [
  ['arr_tag_best', 'Best release owned', 'Every season is on its best release'],
  ['arr_tag_upgrade', 'Upgrade available', 'At least one season can be upgraded'],
  ['arr_tag_unlisted', 'Not on SeaDex', 'SeaDex lists no season of the title'],
  ['arr_tag_review', 'Match needs review', 'The AniList match is not confirmed yet'],
]

export const tagProblem = (label: string) => {
  const trimmed = label.trim()
  return trimmed && !ARR_TAG_PATTERN.test(trimmed.toLowerCase())
    ? 'Use lowercase letters, digits, and hyphens only'
    : ''
}

const tagRenamed = (saved: string, label: string) => Boolean(saved) && label.trim().toLowerCase() !== saved

interface Props {
  base: string
  active: boolean
  draft: Config
  dirty: boolean
  savedSchedule: ScanSchedule
  savedTags: Pick<Config, ArrTagKey>
  scheduleErrors: readonly string[]
  nextCheck: number | null
  scanDisabled: boolean
  set: DraftSetter
  onScheduleChange: (changes: Partial<ScanSchedule>) => void
  onRunScan: () => void
  onRemoveTags: () => void
}

export default function AutomationPanel({
  base,
  active,
  draft,
  dirty,
  savedSchedule,
  savedTags,
  scheduleErrors,
  nextCheck,
  scanDisabled,
  set,
  onScheduleChange,
  onRunScan,
  onRemoveTags,
}: Props) {
  return (
    <SettingsPanel base={base} tab="automation" active={active}>
      <ScheduleEditor
        schedule={draft.scan_schedule}
        savedSchedule={savedSchedule}
        errors={scheduleErrors}
        nextCheck={nextCheck}
        onChange={onScheduleChange}
        onRunNow={onRunScan}
        disabled={scanDisabled}
      />
      <div className="border-t border-line pt-6">
        <ToggleRow
          id="arr-status-tags"
          label="Status tags in Sonarr and Radarr"
          hint="After every scan, tag each series and movie with its SeaDex status, so you can filter by it there. Only the tags named here are ever added or removed."
          checked={draft.arr_tags_enabled}
          onChange={checked => set('arr_tags_enabled', checked)}
        />
        {draft.arr_tags_enabled && (
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            {TAG_FIELDS.map(([key, label, meaning]) => (
              <div key={key}>
                <Field
                  name={key}
                  type="text"
                  label={label}
                  hint={`${meaning}. Leave empty to skip this tag.`}
                  placeholder={DEFAULT_ARR_TAGS[key]}
                  form={draft}
                  set={set}
                />
                {tagRenamed(savedTags[key], draft[key]) && (
                  <p className="mt-1.5 text-xs text-warn" role="status">
                    Titles already tagged <strong>{savedTags[key]}</strong> keep that tag, and SeaDex Companion no
                    longer removes it. To clean up first, put the old name back, choose{' '}
                    <strong>Remove these tags from all titles</strong>, then change the name.
                  </p>
                )}
                {tagProblem(draft[key]) && (
                  <p className="mt-1.5 text-xs text-bad" role="alert">
                    {tagProblem(draft[key])}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button disabled={dirty} onClick={onRemoveTags}>
            <Icon name="trash" size={15} />
            Remove these tags from all titles
          </Button>
          <span className="min-w-0 flex-1 basis-56 text-xs text-muted">
            {dirty
              ? 'Save your changes before removing tags.'
              : 'Turning the tags off or changing a name leaves existing tags on your titles. Remove them here first.'}
          </span>
        </div>
      </div>
      <div className="border-t border-line pt-6">
        <ToggleRow
          id="arr-unmonitor-best"
          label="Unmonitor Best owned seasons and movies"
          hint="After each scan, unmonitors Best owned movies and Best owned seasons with a file for every episode, so Sonarr and Radarr stop replacing them. This includes any you monitor again; ignore a title to keep it monitored. Specials are left alone. Turning this off does not monitor anything again."
          checked={draft.arr_unmonitor_best_owned}
          onChange={checked => set('arr_unmonitor_best_owned', checked)}
        />
      </div>
      <div className="border-t border-line pt-6">
        <h3 className={subheading}>Incoming webhooks</h3>
        <p className="mt-1 mb-4 text-xs text-muted">
          Add each URL as a Webhook connection in its app. Enable the event for added series or movies to scan new
          titles right away, and the import and upgrade events to refresh a title as soon as its files change. Scheduled
          scans still refresh everything else.
        </p>
        <div className="space-y-3">
          <CopyRow label="Sonarr" value={`${location.origin}/api/webhooks/sonarr`} />
          <CopyRow label="Radarr" value={`${location.origin}/api/webhooks/radarr`} />
          {draft.arr_instances.map(instance => (
            <CopyRow
              key={instance.id}
              label={instance.name.trim() || ARR_NAMES[instance.kind]}
              value={`${location.origin}/api/webhooks/${instance.kind}/${instance.id}`}
            />
          ))}
        </div>
        <p className="mt-3 text-xs text-muted">
          Configure HTTP Basic Authentication in Sonarr or Radarr using your SeaDex username and password. Events are
          grouped for 10 seconds before scanning.
        </p>
      </div>
    </SettingsPanel>
  )
}
