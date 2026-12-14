import { memo, use } from 'react'
import { DEFAULT_ARR_TAGS, type ArrTagKey } from '../../../../shared/settings'
import Icon from '../Icons'
import { buttonBase, cx } from '../../styles'
import { KIND_NAMES, type ConfigDraft, type DraftSetter } from '../../config-services'
import type { ScanSchedule } from '../../types'
import { CopyRow, Field, subheading, ToggleRow } from './parts'
import { ScheduleEditor } from './ScheduleEditor'
import { SettingsPanel } from './SettingsTabs'
import { UnsavedChanges } from './unsaved-changes'

/** The status tags in the order a person reads them, with what each one means on a title. */
const TAG_FIELDS: [ArrTagKey, string, string][] = [
  ['arr_tag_best', 'Best release owned', 'Every season is on its best release'],
  ['arr_tag_upgrade', 'Upgrade available', 'At least one season can be upgraded'],
  ['arr_tag_unlisted', 'Not on SeaDex', 'SeaDex lists no season of the title'],
  ['arr_tag_review', 'Match needs review', 'The AniList match is not confirmed yet'],
]

/** The settings the automation panel shows besides the schedule; it is given these and no others. */
export const AUTOMATION_FIELDS = [
  'arr_tags_enabled',
  'arr_tag_best',
  'arr_tag_upgrade',
  'arr_tag_unlisted',
  'arr_tag_review',
  'arr_unmonitor_best_owned',
  'arr_instances',
] as const satisfies readonly (keyof ConfigDraft)[]

interface Props {
  base: string
  active: boolean
  draft: Pick<ConfigDraft, (typeof AUTOMATION_FIELDS)[number]>
  schedule: ScanSchedule
  scheduleErrors: readonly string[]
  /** What is wrong with each status tag name, or '' for a valid one. */
  tagProblems: Record<ArrTagKey, string>
  nextCheck: number | null
  /** A webhook-triggered scan waiting to start, in words, or null when none is queued. */
  queuedWebhookScan: string | null
  scanDisabled: boolean
  removingTags: boolean
  set: DraftSetter
  onScheduleChange: (changes: Partial<ScanSchedule>) => void
  onRunScan: () => void
  onRemoveTags: () => void
}

/**
 * Removes the saved status tags from every title. It follows the draft's unsaved changes, during which the saved tags
 * cannot be removed, on its own: the panel around it does not re-render when they come and go.
 */
function RemoveTags({ removing, onRemove }: { removing: boolean; onRemove: () => void }) {
  const unsaved = use(UnsavedChanges)
  return (
    <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2" data-follows-draft="">
      <button
        type="button"
        className={cx(buttonBase, 'border-line bg-panel text-ink hover:bg-panel-raised')}
        disabled={removing || unsaved}
        onClick={onRemove}
      >
        {removing ? (
          <span className="size-4 animate-spin rounded-full border-2 border-current/30 border-t-current motion-reduce:animate-none" />
        ) : (
          <Icon name="trash" size={15} />
        )}
        {removing ? 'Removing tags…' : 'Remove these tags from all titles'}
      </button>
      <span className="min-w-0 flex-1 basis-56 text-xs text-muted">
        {unsaved
          ? 'Save your changes before removing tags.'
          : 'Turning the tags off leaves existing tags in place until you remove them.'}
      </span>
    </div>
  )
}

/** Scheduled scans, what a scan writes to Sonarr and Radarr afterwards, and the webhooks that start scans. */
function AutomationPanel({
  base,
  active,
  draft,
  schedule,
  scheduleErrors,
  tagProblems,
  nextCheck,
  queuedWebhookScan,
  scanDisabled,
  removingTags,
  set,
  onScheduleChange,
  onRunScan,
  onRemoveTags,
}: Props) {
  return (
    <SettingsPanel base={base} tab="automation" active={active}>
      <ScheduleEditor
        schedule={schedule}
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
          checked={!!draft.arr_tags_enabled}
          onChange={checked => set('arr_tags_enabled', checked)}
        />
        {!!draft.arr_tags_enabled && (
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
                {tagProblems[key] && (
                  <p className="mt-1.5 mb-0 text-xs text-bad" role="alert">
                    {tagProblems[key]}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
        <RemoveTags removing={removingTags} onRemove={onRemoveTags} />
      </div>
      <div className="border-t border-line pt-6">
        <ToggleRow
          id="arr-unmonitor-best"
          label="Unmonitor Best owned seasons and movies"
          hint="Starting with the next scan, each Sonarr season that is Best owned and has a file for every episode, and each Best owned Radarr movie, is unmonitored, so Sonarr and Radarr stop replacing its release. Seasons and movies you mark Ignored, and specials, stay monitored; one you monitor again is unmonitored at the next scan. Turning this off monitors nothing again."
          checked={!!draft.arr_unmonitor_best_owned}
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
          {(draft.arr_instances || []).map(instance => (
            <CopyRow
              key={instance.id}
              label={instance.name.trim() || KIND_NAMES[instance.kind]}
              value={`${location.origin}/api/webhooks/${instance.kind}/${instance.id}`}
            />
          ))}
        </div>
        <p className="mt-3 mb-0 text-xs text-muted">
          Configure HTTP Basic Authentication in Sonarr or Radarr using your SeaDex username and password. Events are
          grouped for 10 seconds before scanning.
        </p>
        {queuedWebhookScan && <p className="mt-2 mb-0 text-xs text-accent-bright">{queuedWebhookScan}</p>}
      </div>
    </SettingsPanel>
  )
}

/** Hidden, it stays mounted for the browser's form validation, and skips rendering while its props are unchanged. */
export default memo(AutomationPanel)
