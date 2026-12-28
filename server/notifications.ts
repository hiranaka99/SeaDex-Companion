import { NOTIFIED_FILE } from './paths.js'
import { loadStringSet, writeJsonAtomic } from './persistence.js'
import { resultIdentity, type ScanComparison, type SeasonComparison } from './scan-comparison.js'
import { fetchWithTimeout, httpStatus, sleep, scanRequests, tooManyRequests } from './http.js'
import { log } from './logging.js'
import {
  offeredUpgrades,
  stillOffered,
  unsentRegression,
  unsentRegressions,
  wantedUpgrades,
} from './notified-upgrades.js'
import { errorMessage } from '../shared/errors.js'
import { hasUnignoredUnavailablePart, releaseIgnored, wantedParts } from '../shared/download-plan.js'
import { episodeNumbersLabel } from '../shared/releases.js'
import { mismatchedGroups } from '../shared/release-ownership.js'
import { seasonStatus, seasonStatusWithoutIgnores, type StatusKind } from '../shared/season-status.js'
import { seasonTag } from '../shared/ids.js'
import { groupKey, samePart, seasonPart } from '../shared/season-parts.js'
import { sourceNameOf } from '../shared/arr-instances.js'
import type { ImportProblem } from './import-follow.js'
import type { Release } from '../shared/contracts.js'
import type { Config, JsonObject, ResultItem } from './types.js'

export type NotifiedResult = ResultItem & {
  change_details?: string[]
  new_best?: string[]
  regression?: string
}

export function loadNotified(): Set<string> {
  return loadStringSet(NOTIFIED_FILE, 'Could not read notification history')
}
export function saveNotified(keys: Set<string>): void {
  writeJsonAtomic(NOTIFIED_FILE, [...keys].sort())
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

const openReleases = (result: ResultItem): Release[] =>
  result.releases.filter(release => !releaseIgnored(result, release) && !seasonPart(result, release.part)?.settled)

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
  const listed = releaseChanges.map(({ part, description }) => (part ? `${part} · ${description}` : description))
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

const RATE_LIMIT_FALLBACK_MS = 5_000
const RATE_LIMIT_ATTEMPTS = 5
/** The next scan's messages and an update from the app wait for the whole batch. */
const RATE_LIMIT_BATCH_MS = 10 * 60_000

class DiscordRateLimit extends Error {
  constructor(
    message: string,
    readonly wait: number,
  ) {
    super(message)
  }
}

function rateLimitWait(response: Response, body: string): number {
  let asked: unknown
  try {
    asked = (JSON.parse(body) as { retry_after?: unknown } | null)?.retry_after
  } catch {
    /* Cloudflare, in front of Discord, answers with a page and the header alone. */
  }
  const seconds = Number(asked ?? response.headers.get('Retry-After') ?? NaN)
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : RATE_LIMIT_FALLBACK_MS
}

export async function postToDiscord(webhook: string, body: JsonObject): Promise<void> {
  const response = await fetchWithTimeout(
    webhook,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, allowed_mentions: { parse: [] } }),
    },
    30_000,
  )
  if (response.ok) return
  const text = await response.text()
  const detail = text.slice(0, 160)
  const message = `${httpStatus(response)}${detail ? `: ${detail}` : ''}`
  throw tooManyRequests(response) ? new DiscordRateLimit(message, rateLimitWait(response, text)) : new Error(message)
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
  let waited = 0
  const post = async (body: JsonObject) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await postToDiscord(webhook, body)
      } catch (error) {
        if (!(error instanceof DiscordRateLimit) || attempt === RATE_LIMIT_ATTEMPTS) throw error
        waited += error.wait
        if (waited > RATE_LIMIT_BATCH_MS) throw error
        await pause(error.wait)
      }
    }
  }
  for (const [index, result] of results.entries()) {
    try {
      if (index > 0) await pause(500)
      await post(discordMessageBody(result))
      sent += 1
      onSent?.(result)
    } catch (error) {
      scanRequests.getStore()?.throwIfAborted()
      if (error instanceof DiscordRateLimit) {
        log('WARNING', `Discord accepts no more messages now; ${results.length - index} are left for the next scan`)
        break
      }
      log('ERROR', `Discord webhook failed for ${result.title || 'Unknown title'}: ${errorMessage(error)}`)
    }
  }
  log(
    sent === results.length ? 'INFO' : 'WARNING',
    `Discord notification batch finished in ${((Date.now() - started) / 1000).toFixed(1)}s: sent ${sent}/${results.length}`,
  )
  return sent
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
    await postToDiscord(config.webhook, {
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
    })
    return true
  } catch (error) {
    log('ERROR', `Discord webhook failed for the import problem of ${problem.title}: ${errorMessage(error)}`)
    return false
  }
}

const sameEntries = (left: ReadonlySet<string>, right: ReadonlySet<string>): boolean =>
  left.size === right.size && [...left].every(entry => right.has(entry))

const newsworthy = (result: ResultItem): boolean =>
  seasonStatusWithoutIgnores(result).kind !== 'best' &&
  (wantedParts(result).length > 0 || hasUnignoredUnavailablePart(result))

function notifiedAfter(
  saved: ReadonlySet<string>,
  results: readonly ResultItem[],
  comparison: ScanComparison,
): Set<string> {
  const notified = stillOffered(saved, results)
  const bySeason = new Map(results.map(result => [resultIdentity(result), result]))
  for (const { entry, season } of unsentRegressions(notified)) {
    const result = bySeason.get(season)
    if (!result || !newsworthy(result) || comparison.seasonOf(result)?.regression) notified.delete(entry)
  }
  for (const result of results) {
    const compared = comparison.seasonOf(result)
    if (compared?.regression && newsworthy(result))
      notified.add(unsentRegression(resultIdentity(result), compared.regression.description).entry)
    if (!compared?.endedIgnores.length) continue
    for (const { key, part } of offeredUpgrades(result))
      if (compared.endedIgnores.some(ignore => !ignore.part || samePart(ignore.part, part))) notified.delete(key)
  }
  return notified
}

export function updateNotified(results: readonly ResultItem[], comparison: ScanComparison): void {
  const saved = loadNotified()
  const notified = notifiedAfter(saved, results, comparison)
  if (!sameEntries(saved, notified)) saveNotified(notified)
}

export async function autoNotifyNew(
  config: Config,
  results: ResultItem[],
  comparison: ScanComparison,
  send = sendToDiscord,
): Promise<number> {
  const saved = loadNotified()
  const notified = notifiedAfter(saved, results, comparison)
  const save = () => {
    if (!sameEntries(saved, notified)) saveNotified(notified)
  }
  const switchedOff = (level: 'INFO' | 'WARNING', reason: string): number => {
    for (const { entry } of unsentRegressions(notified)) notified.delete(entry)
    save()
    log(level, reason)
    return 0
  }
  if (!config.notify_enabled) return switchedOff('INFO', 'Discord notifications skipped: disabled in configuration')
  if (!config.webhook) return switchedOff('WARNING', 'Discord notifications skipped: no webhook is configured')
  // The person who corrected a match has just seen what it offers.
  for (const { current, rematchedByHand, endedIgnores } of comparison.seasons)
    if (rematchedByHand && !endedIgnores.length) for (const { key } of wantedUpgrades(current)) notified.add(key)
  const regressions = new Map(unsentRegressions(notified).map(regression => [regression.season, regression]))
  const fresh = results.filter(
    result =>
      result.key &&
      (regressions.has(resultIdentity(result)) || wantedUpgrades(result).some(({ key }) => !notified.has(key))),
  )
  if (!fresh.length) {
    save()
    log('INFO', 'Discord notifications: no new upgrades to send')
    return 0
  }
  const payload: NotifiedResult[] = fresh.map(result => {
    const regression = regressions.get(resultIdentity(result))
    if (regression) return { ...result, regression: regression.description }
    const season = comparison.seasonOf(result)
    if (comparison.firstScan || !season) return result
    const details = changeLines(season)
    return {
      ...result,
      ...(details.length ? { change_details: details } : {}),
      ...(season.newBest.length ? { new_best: season.newBest } : {}),
    }
  })
  try {
    return await send(config.webhook, payload, result => {
      for (const { key } of wantedUpgrades(result)) notified.add(key)
      const regression = regressions.get(resultIdentity(result))
      if (regression) notified.delete(regression.entry)
      // Saved after each message, as a restart during a long batch would send the delivered ones again.
      saveNotified(notified)
    })
  } finally {
    save()
  }
}
