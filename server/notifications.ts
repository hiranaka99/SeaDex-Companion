import { NOTIFIED_FILE } from './paths.js'
import { loadStringSet, writeJsonAtomic } from './persistence.js'
import type { ScanComparison, SeasonComparison } from './scan-comparison.js'
import { fetchWithTimeout, httpStatus, sleep, scanRequests } from './http.js'
import { log } from './logging.js'
import { errorMessage } from '../shared/errors.js'
import { hasUnignoredUnavailablePart, partIgnored, wantedParts } from '../shared/download-plan.js'
import { episodeNumbersLabel } from '../shared/releases.js'
import { mismatchedGroups } from '../shared/release-ownership.js'
import { seasonStatus, upgradeAvailable, type StatusKind } from '../shared/season-status.js'
import { seasonTag } from '../shared/ids.js'
import { groupKey, seasonPart } from '../shared/season-parts.js'
import { sourceNameOf } from '../shared/arr-instances.js'
import type { ImportProblem } from './import-follow.js'
import type { Release } from '../shared/contracts.js'
import type { Config, JsonObject, ResultItem } from './types.js'

export type NotifiedResult = ResultItem & {
  change_details?: string[]
  new_best?: string[]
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
  ignored: 0x95a5a6,
}

function truncateText(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit - 1).trimEnd()}…` : value
}

const upgradeTargets = (result: ResultItem): Release[] => wantedParts(result).map(part => part.options[0].release)

function describeTargets(targets: Release[]): { group: string; quality: string; tracker: string; tags: string } {
  const shared = (read: (release: Release) => string): string => {
    const [value = '', ...others] = new Set(targets.map(read))
    return others.length ? '' : value
  }
  const names = targets.map(row =>
    [row.releaseGroup.trim(), episodeNumbersLabel(row.episode_selection?.wanted ?? [])].filter(Boolean).join(' '),
  )
  return {
    group: [...new Set(names)].join(targets.some(row => row.episode_selection) ? ', ' : ' + '),
    quality: shared(row => row.quality.trim()),
    tracker: shared(row => row.tracker.trim()),
    tags: shared(row => row.tags.join(', ')),
  }
}

/** The releases of the parts the message is about, neither ignored nor settled by the library. */
const openReleases = (result: ResultItem): Release[] =>
  result.releases.filter(release => {
    const part = seasonPart(result, release.part)
    return !part?.settled && !partIgnored(result, part)
  })

function alternativeSummary(releases: Release[]): string {
  const seen = new Set<string>()
  const parts: string[] = []
  for (const release of releases) {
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

/** Files of a group that differ from its newly marked release are the news, and the mismatch wording tells it. */
function newBestGroups(targets: Release[], newlyBest: string[], mismatched: string[]): string[] {
  const marked = new Set(newlyBest.map(groupKey))
  for (const group of mismatched) marked.delete(groupKey(group))
  const groups = new Map(targets.map(({ releaseGroup }) => [groupKey(releaseGroup), releaseGroup]))
  return [...groups].filter(([key]) => marked.has(key)).map(([, group]) => group)
}

const CHANGE_LINES = 6

function changeLines({ releaseChanges, libraryChanges }: SeasonComparison): string[] {
  const listed = releaseChanges.map(({ part, description }) =>
    part && !description.startsWith(part) ? `${part} · ${description}` : description,
  )
  return [...listed, ...libraryChanges].slice(0, CHANGE_LINES)
}

export function discordMessageBody(result: NotifiedResult): JsonObject {
  const title = truncateText(
    `${result.title || 'Unknown title'}${result.season ? ` (${seasonTag(result.season)})` : ''}`,
    256,
  )
  const targets = upgradeTargets(result)
  const info = describeTargets(targets)
  const open = openReleases(result)
  const regression = result.regression || ''
  const mismatched = mismatchedGroups({ releases: open })
  const newBest = newBestGroups(targets, result.new_best || [], mismatched)
  const details = regression ? [regression] : (result.change_details || []).filter(Boolean)
  const fields: Array<{ name: string; value: string; inline?: boolean }> = []
  if (details.length) fields.push({ name: 'What changed', value: truncateText(details.join('\n'), 1024) })
  fields.push({ name: 'Have', value: truncateText(result.have.join(', ') || '—', 300), inline: true })
  const upgrade = [info.group, info.quality, info.tracker].filter(Boolean).join(' · ')
  if (upgrade) fields.push({ name: 'Upgrade to', value: truncateText(upgrade, 300), inline: true })
  const alternatives = alternativeSummary(open)
  if (alternatives) fields.push({ name: 'Alternatives', value: truncateText(alternatives, 512) })
  if (info.tags) fields.push({ name: 'Tags', value: truncateText(info.tags, 300), inline: true })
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
  const content = regression
    ? `${title} — no longer on its best release`
    : newBest.length
      ? `${title} — new best release ${newBest.join(' + ')}`
      : mismatched.length
        ? `${title} — your ${mismatched.join(', ')} files differ from the listed release`
        : `${title} — upgrade available${info.group ? `: ${info.group}` : ''}`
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

/** A result's key is its source, AniList ID and season, then the group it would upgrade to. */
const keyedSeason = (key: string): string => key.split(':', 3).join(':')

export function forgetEndedIgnores(
  comparison: ScanComparison,
  dependencies: Pick<NotificationDependencies, 'load' | 'save'> = {},
): void {
  const ended = comparison.seasons.filter(season => season.endedIgnores.length)
  if (!ended.length) return
  const notified = (dependencies.load || loadNotified)()
  const forgotten = ended.filter(({ current }) => notified.delete(current.key))
  if (forgotten.length) (dependencies.save || saveNotified)(notified)
}

export async function autoNotifyNew(
  config: Config,
  results: ResultItem[],
  comparison: ScanComparison,
  dependencies: NotificationDependencies = {},
): Promise<number> {
  const notified = (dependencies.load || loadNotified)()
  const save = dependencies.save || saveNotified
  const currentByKey = new Map(results.filter(result => result.key).map(result => [result.key, result]))
  const currentSeasons = new Set([...currentByKey.keys()].map(keyedSeason))
  let notificationStateChanged = false
  for (const key of [...notified]) {
    const current = currentByKey.get(key)
    // Forgotten only once the upgrade is gone, so ignoring a part and restoring it announces nothing new.
    if (current ? !upgradeAvailable(current) : currentSeasons.has(keyedSeason(key))) {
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
  const announces = (result: ResultItem) =>
    wantedParts(result).length > 0 ||
    Boolean(comparison.seasonOf(result)?.regression && hasUnignoredUnavailablePart(result))
  const fresh = results.filter(result => result.key && !notified.has(result.key) && announces(result))
  if (!fresh.length) return skip('INFO', 'Discord notifications: no new upgrades to send')
  const payload: NotifiedResult[] = fresh.map(result => {
    const season = comparison.seasonOf(result)
    if (season?.regression) return { ...result, regression: season.regression.description }
    if (comparison.firstScan || !season) return result
    const details = changeLines(season)
    return {
      ...result,
      ...(details.length ? { change_details: details } : {}),
      ...(season.newBest.length ? { new_best: season.newBest } : {}),
    }
  })
  const delivered: NotifiedResult[] = []
  try {
    return await (dependencies.send || sendToDiscord)(config.webhook, payload, result => delivered.push(result))
  } finally {
    for (const result of delivered) notified.add(result.key)
    if (notificationStateChanged || delivered.length) save(notified)
  }
}
