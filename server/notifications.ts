import { NOTIFIED_FILE } from './paths.js'
import { loadStringSet, writeJsonAtomic } from './persistence.js'
import { describeResultChange, type ScanComparison } from './scan-comparison.js'
import { fetchWithTimeout, httpStatus, sleep, scanRequests } from './http.js'
import { log } from './logging.js'
import { errorMessage } from '../shared/errors.js'
import { wantedParts } from '../shared/download-plan.js'
import { episodeNumbersLabel } from '../shared/releases.js'
import { mismatchedGroups } from '../shared/release-ownership.js'
import { seasonStatus, upgradeAvailable, type StatusKind } from '../shared/season-status.js'
import { seasonTag } from '../shared/ids.js'
import { groupKey } from '../shared/season-parts.js'
import { sourceNameOf } from '../shared/arr-instances.js'
import type { ImportProblem } from './import-follow.js'
import type { Config, JsonObject, ResultItem } from './types.js'

/** A result about to be announced, with what changed since the previous scan when that is known. */
export type NotifiedResult = ResultItem & {
  change_details?: string[]
  /** Why the result lost its best release, when a library change caused it. */
  regression?: string
}

export function loadNotified(file = NOTIFIED_FILE): Set<string> {
  return loadStringSet(file, 'Could not read notification history')
}
export function saveNotified(keys: Set<string>, file = NOTIFIED_FILE): void {
  writeJsonAtomic(file, [...keys].sort())
}

const DISCORD_EMBED_COLORS: Record<StatusKind, number> = {
  upgrade: 0xf1c40f,
  partial: 0xe67e22,
  best: 0x57f287,
  missing: 0xed4245,
  review: 0xed4245,
  // Ignored seasons are never announced; a colour only keeps every status covered.
  ignored: 0x95a5a6,
}

function truncateText(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit - 1).trimEnd()}…` : value
}

function bestReleaseInfo(result: ResultItem): { group: string; quality: string; tracker: string; tags: string[] } {
  if (result.releases.some(row => row.episode_selection)) {
    const targets = wantedParts(result).map(part => part.options[0].release)
    const group = targets
      .map(row =>
        [row.releaseGroup, episodeNumbersLabel(row.episode_selection?.wanted ?? [])].filter(Boolean).join(' '),
      )
      .join(', ')
    const [only] = targets.length === 1 ? targets : []
    return { group, quality: only?.quality ?? '', tracker: only?.tracker ?? '', tags: only?.tags ?? [] }
  }
  // The target can be an alternative. Results saved without one name SeaDex's best release.
  const release =
    result.releases.find(candidate => candidate.target) ||
    result.releases.find(candidate => candidate.kind === 'best') ||
    result.releases[0]
  return {
    group: (result.best_group || '').trim(),
    quality: (release?.quality || '').trim(),
    tracker: (release?.tracker || '').trim(),
    tags: (release?.tags || []).map(tag => tag.trim()).filter(Boolean),
  }
}

function alternativeSummary(result: ResultItem): string {
  const seen = new Set<string>()
  const parts: string[] = []
  for (const release of result.releases) {
    if (release.kind !== 'alt' || release.target || release.episode_selection) continue
    const group = release.releaseGroup.trim()
    if (!group || seen.has(groupKey(group))) continue
    seen.add(groupKey(group))
    const quality = release.quality.trim()
    parts.push(quality ? `${group} (${quality})` : group)
    if (parts.length >= 3) break
  }
  return parts.join(', ')
}

/** Discord webhook payload for one upgrade notification: a short content line plus a rich embed. */
export function discordMessageBody(result: NotifiedResult): JsonObject {
  const title = truncateText(
    `${result.title || 'Unknown title'}${result.season ? ` (${seasonTag(result.season)})` : ''}`,
    256,
  )
  const info = bestReleaseInfo(result)
  const regression = result.regression || ''
  const mismatched = mismatchedGroups(result)
  const details = regression ? [regression] : (result.change_details || []).filter(Boolean)
  const fields: Array<{ name: string; value: string; inline?: boolean }> = []
  if (details.length) fields.push({ name: 'What changed', value: truncateText(details.join('\n'), 1024) })
  fields.push({ name: 'Have', value: truncateText(result.have.join(', ') || '—', 300), inline: true })
  fields.push({
    name: 'Best release',
    value: truncateText([info.group, info.quality, info.tracker].filter(Boolean).join(' · ') || '—', 300),
    inline: true,
  })
  const alternatives = alternativeSummary(result)
  if (alternatives) fields.push({ name: 'Alternatives', value: truncateText(alternatives, 512) })
  if (info.tags.length) fields.push({ name: 'Tags', value: truncateText(info.tags.join(', '), 300), inline: true })
  const notes = (result.notes || '').trim()
  if (notes && notes !== '-') fields.push({ name: 'Notes', value: truncateText(notes, 1024) })
  const embed: JsonObject = {
    title,
    color: regression ? 0xed4245 : DISCORD_EMBED_COLORS[seasonStatus(result).kind],
    author: { name: `SeaDex · ${result.arr ? sourceNameOf(result) : 'Library'}` },
    fields,
    footer: { text: 'seadex.moe' },
    timestamp: new Date().toISOString(),
  }
  if (result.url) embed.url = result.url
  if (result.image) embed.thumbnail = { url: result.image }
  // A regression or a file mismatch is not a new recommendation, so the headline says what happened instead.
  const content = regression
    ? `${title} — no longer on its best release`
    : mismatched.length
      ? `${title} — your ${mismatched.join(', ')} files differ from the listed release`
      : info.group
        ? `${title} — new best release ${info.group}`
        : `${title} — upgrade available`
  return { content: truncateText(content, 1900), embeds: [embed] }
}

export async function sendToDiscord(
  webhook: string,
  results: NotifiedResult[],
  onSent?: (result: NotifiedResult) => void,
  pause: (milliseconds: number) => Promise<unknown> = sleep,
): Promise<number> {
  const started = Date.now()
  log('INFO', `Discord notification batch started: ${results.length} upgrade${results.length === 1 ? '' : 's'}`)
  let sent = 0
  for (const [index, result] of results.entries()) {
    try {
      // Messages are spaced out for Discord's rate limit; nothing waits after the last one.
      if (index > 0) await pause(500)
      const response = await fetchWithTimeout(
        webhook,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(discordMessageBody(result)),
        },
        30_000,
      )
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 160)
        throw new Error(`${httpStatus(response)}${detail ? `: ${detail}` : ''}`)
      }
      sent += 1
      onSent?.(result)
    } catch (error) {
      scanRequests.getStore()?.throwIfAborted()
      log('ERROR', `Discord webhook failed for ${result.title || 'Unknown title'}: ${errorMessage(error)}`)
    }
  }
  log(
    sent === results.length ? 'INFO' : 'WARNING',
    `Discord notification batch finished in ${((Date.now() - started) / 1000).toFixed(1)}s: sent ${sent}/${results.length}`,
  )
  return sent
}

export interface NotificationDependencies {
  load?: typeof loadNotified
  save?: typeof saveNotified
  send?: typeof sendToDiscord
}

/** One notification for a finished download that Sonarr or Radarr did not import. */
export async function sendImportProblem(config: Config, problem: ImportProblem): Promise<boolean> {
  if (!config.webhook) return false
  const season = problem.season ? ` (${seasonTag(problem.season)})` : ''
  const title = truncateText(`${problem.title}${season}`, 256)
  const headline =
    problem.state === 'blocked'
      ? `${problem.app} is not importing a finished download`
      : problem.state === 'mismatch'
        ? 'The downloaded files are not the release SeaDex lists'
        : `A finished download was not imported by ${problem.app}`
  // A mismatch is what the library scan found, not something Sonarr or Radarr said.
  const source = problem.state === 'mismatch' ? 'Library scan' : `${problem.app} reports`
  const fields = [
    ...(problem.releaseGroup
      ? [{ name: 'Release', value: truncateText(problem.releaseGroup, 300), inline: true }]
      : []),
    ...(problem.message ? [{ name: source, value: truncateText(problem.message, 1024) }] : []),
  ]
  try {
    const response = await fetchWithTimeout(
      config.webhook,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: truncateText(`${title} — ${headline}`, 1900),
          embeds: [
            {
              title,
              color: 0xe67e22,
              author: { name: `SeaDex · ${problem.app}` },
              fields,
              footer: { text: 'SeaDex Companion' },
              timestamp: new Date().toISOString(),
            },
          ],
        }),
      },
      30_000,
    )
    if (!response.ok) throw new Error(httpStatus(response))
    return true
  } catch (error) {
    log('ERROR', `Discord webhook failed for the import problem of ${problem.title}: ${errorMessage(error)}`)
    return false
  }
}

/**
 * Announces the seasons of a scan's results that have wanted parts and were not announced yet. The results come
 * with the ignore rules applied, as the current results give them (`committedResults`). The scan's comparison says what changed for each: a regression replaces the change details, a first scan has none. A season
 * whose ignore the scan ended is forgotten first, so it is announced again although it was before.
 */
export async function autoNotifyNew(
  config: Config,
  results: ResultItem[],
  comparison: ScanComparison,
  dependencies: NotificationDependencies = {},
): Promise<number> {
  const notified = (dependencies.load || loadNotified)()
  const save = dependencies.save || saveNotified
  const currentByKey = new Map(results.filter(result => result.key).map(result => [result.key, result]))
  let notificationStateChanged = false
  // A season whose ignore ended is announced again when it has wanted parts, as a fresh upgrade.
  for (const { current, endedIgnores } of comparison.seasons) {
    if (endedIgnores.length && current.key && notified.delete(current.key)) notificationStateChanged = true
  }
  for (const key of [...notified]) {
    const current = currentByKey.get(key)
    // Forgotten only once the upgrade is gone, so ignoring a part and restoring it announces nothing new.
    if (current && !upgradeAvailable(current)) {
      notified.delete(key)
      notificationStateChanged = true
    }
  }
  const skip = (level: 'INFO' | 'WARNING', reason: string): number => {
    if (notificationStateChanged) save(notified)
    log(level, reason)
    return 0
  }
  if (!config.notify_enabled) return skip('INFO', 'Discord notifications skipped: disabled in configuration')
  if (!config.webhook) return skip('WARNING', 'Discord notifications skipped: no webhook is configured')
  const fresh = results.filter(result => result.key && !notified.has(result.key) && wantedParts(result).length > 0)
  if (!fresh.length) return skip('INFO', 'Discord notifications: no new upgrades to send')
  const payload: NotifiedResult[] = fresh.map(result => {
    const season = comparison.seasonOf(result)
    if (season?.regression) return { ...result, regression: season.regression.description }
    if (comparison.firstScan) return result
    const details = describeResultChange(season?.previous ?? null, result)
    return details.length ? { ...result, change_details: details } : result
  })
  const delivered: NotifiedResult[] = []
  try {
    return await (dependencies.send || sendToDiscord)(config.webhook, payload, result => delivered.push(result))
  } finally {
    for (const result of delivered) notified.add(result.key)
    if (notificationStateChanged || delivered.length) save(notified)
  }
}
