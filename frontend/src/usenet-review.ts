import type { ProwlarrSearchStatus, UsenetPrefetchProgress, UsenetSearchSummary } from '../../shared/contracts.js'
import type { DownloadPreflight } from '../../shared/download-contracts.js'
import type {
  ProwlarrIndexerUsage,
  UsenetAvailabilityResult,
  UsenetCandidate,
  UsenetProof,
} from '../../shared/usenet-contracts.js'
import { displayDateTimeMinutes } from './datetime.js'
import { formatBytes, providerNames } from './utils.js'

const count = (amount: number, one: string, many = `${one}s`) => `${amount} ${amount === 1 ? one : many}`

function aboutWait(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))}s`
  if (seconds < 90 * 60) return `${Math.ceil(seconds / 60)} min`
  return `${Math.round(seconds / 3600)} h`
}

export function candidateCount(row: UsenetAvailabilityResult): number {
  return row.hashes.reduce((total, hash) => total + (hash.candidate_count ?? hash.candidates?.length ?? 0), 0)
}

/** A total is null while one of the row's NZBs does not state its part, since a send takes them all. */
export function usenetTotals(row: UsenetAvailabilityResult | undefined): {
  bytes: number | null
  files: number | null
} {
  const total = (amounts: (number | undefined)[]) =>
    amounts.length && amounts.every(Boolean) ? amounts.reduce<number>((sum, amount) => sum + (amount || 0), 0) : null
  const hashes = row?.hashes || []
  return {
    bytes: total(hashes.map(hash => hash.total_bytes)),
    files: total(hashes.map(hash => (hash.files_known ? hash.file_count : undefined))),
  }
}

export function rowProof(row: UsenetAvailabilityResult | undefined): UsenetProof | undefined {
  const proofs = (row?.hashes || []).filter(hash => hash.provider === 'prowlarr').map(hash => hash.proof)
  if (proofs.includes('near_exact')) return 'near_exact'
  return proofs.length && proofs.every(proof => proof === 'exact') ? 'exact' : undefined
}

export function checkBlockedReason(row: UsenetAvailabilityResult | undefined): string | null {
  if (row?.aggregate !== 'unverified') return null
  return row.hashes.find(hash => hash.state === 'unverified' && hash.error)?.error || null
}

export function proofLabel(proof: UsenetProof | undefined): string {
  if (proof === 'exact') return 'On Usenet through Prowlarr: files match exactly'
  if (proof === 'near_exact') return 'On Usenet through Prowlarr: names and sizes match (near-exact)'
  return 'Usenet copy found through Prowlarr'
}

export function unverifiedLabel(results: number): string {
  return results > 0
    ? `Possible copy on Usenet: ${count(results, 'result')}, not checked yet`
    : 'Possible copy on Usenet, not checked yet'
}

export interface UsenetInfo {
  usable: boolean
  label: string
  detail: string
  action?: 'check'
}

const WHOLE_UPLOAD = 'It is the whole upload; files beyond the selected episodes will also download.'

export function describeUsenet(
  row: UsenetAvailabilityResult | undefined,
  sabnzbdConfigured: boolean | undefined,
  privateRelease = false,
  prowlarr = false,
): UsenetInfo | null {
  if (!row) return null
  const { bytes, files } = usenetTotals(row)
  const size = bytes ? ` · ~${formatBytes(bytes).replace(' ', ' ')}` : ''
  const failed = row.hashes.filter(hash => hash.state === 'lookup_failed')
  const indexerFailed = failed.some(hash => hash.provider && hash.provider !== 'prowlarr')
  if (!sabnzbdConfigured)
    return {
      usable: false,
      label: 'Usenet needs SABnzbd',
      detail: 'Set up SABnzbd in Settings to download over Usenet.',
    }
  if (row.aggregate === 'unverified')
    return {
      usable: false,
      label: row.refreshing ? 'Checking Usenet results…' : unverifiedLabel(candidateCount(row)),
      detail:
        checkBlockedReason(row) ||
        'Prowlarr found these results, and no NZB has been fetched to compare its files with this release. Check now fetches the best one.',
      action: 'check',
    }
  if (row.search === 'prowlarr') {
    const reason = row.hashes.find(item => item.state === row.aggregate && item.error)?.error
    if (row.aggregate === 'available') {
      const proof = rowProof(row)
      return {
        usable: true,
        label: `${proofLabel(proof)}${size}`,
        detail:
          proof === 'near_exact'
            ? `The NZB names every file of this release, and each size fits the listed one once the overhead of a Usenet post is allowed for. ${WHOLE_UPLOAD}`
            : `The NZB names every file of this release with its exact size. ${WHOLE_UPLOAD}`,
      }
    }
    if (row.aggregate === 'not_checked')
      return {
        usable: false,
        label: row.refreshing ? 'Searching Prowlarr…' : 'Usenet: not searched',
        detail:
          'This release has not been searched on Usenet yet. Search Prowlarr looks for it now; each NZB checked against the release’s files counts toward the indexer’s download limit.',
      }
    if (row.aggregate === 'no_match')
      return {
        usable: false,
        label: 'No matching copy on Usenet',
        detail: reason || 'No NZB found through Prowlarr has exactly this release’s files.',
      }
    if (row.aggregate === 'lookup_failed' && !indexerFailed)
      return {
        usable: false,
        label: 'Prowlarr search failed',
        detail: `${(reason || 'Prowlarr could not be reached').replace(/\.$/, '')}. Search again in a moment.`,
      }
    if (row.aggregate === 'not_configured')
      return {
        usable: false,
        label: 'Usenet search unavailable',
        detail: reason || 'Add a Usenet indexer to Prowlarr to search for private-tracker releases.',
      }
  }
  if (row.aggregate === 'available') {
    const foundOn = providerNames(row.hashes.map(item => item.provider))
    const extras = files ? ` · ${count(files, 'file')}` : ''
    return {
      usable: true,
      label: `Usenet source found${foundOn.length ? ` on ${foundOn.join(' and ')}` : ''}${size}${extras}`,
      detail: 'The Usenet source is the whole upload; files beyond the selected episodes will also download.',
    }
  }
  if (row.aggregate === 'processing')
    return {
      usable: false,
      label: 'Not found on Usenet indexers yet',
      detail:
        'The indexer is still converting this release on their side; it can take hours after release. Re-check refreshes the status.',
    }
  if (row.aggregate === 'incomplete')
    return {
      usable: false,
      label: 'Usenet source uncertain',
      detail: 'Providers returned partial results for this release.',
    }
  if (row.aggregate === 'no_match') {
    const checked = providerNames(row.hashes.flatMap(item => item.providers_checked || []))
    const who = checked.length ? checked.join(' and ') : 'The enabled hash indexers'
    return {
      usable: false,
      label: checked.length ? `Not found on ${checked.join(' or ')}` : 'Not found on Usenet indexers',
      detail: `${who} ${checked.length === 1 ? 'has' : 'have'} no NZB for this release's torrent hash.${
        row.fallback === 'prowlarr'
          ? ' Search Prowlarr to look on your other Usenet indexers.'
          : prowlarr
            ? ' SeaDex lists no file sizes for it, so a copy found through Prowlarr could not be checked.'
            : ''
      }`,
    }
  }
  if (row.aggregate === 'lookup_failed') {
    const providers = providerNames(failed.flatMap(hash => hash.providers_failed || []))
    return {
      usable: false,
      label: 'Usenet lookup failed',
      detail: `${providers.length ? `${providers.join(' and ')} ` : 'The Usenet source '}could not be reached. Retry in a moment.`,
    }
  }
  if (row.aggregate === 'unsupported_hash')
    return {
      usable: false,
      label: 'Usenet unavailable',
      detail: privateRelease
        ? 'Private-tracker releases have no public hash. Set up Prowlarr with Usenet indexers and include private trackers in Release preferences to search for them.'
        : 'This release has no hash the enabled Usenet sources can search.',
    }
  if (row.aggregate === 'not_checked')
    return {
      usable: false,
      label: row.refreshing ? 'Checking Usenet sources…' : 'Usenet: not checked',
      detail: 'No provider result is available yet. Re-check the sources to try again.',
    }
  return {
    usable: false,
    label: 'Usenet not set up',
    detail: 'Enable a Usenet source (AnimeTosho or AmeNZB) in Settings.',
  }
}

export function reviewStatusLabel(row: UsenetAvailabilityResult, planned?: UsenetProof): string {
  switch (row.aggregate) {
    case 'available': {
      const proof = planned ?? rowProof(row)
      return proof ? proofLabel(proof) : 'Usenet source found'
    }
    case 'unverified':
      return row.refreshing ? 'Checking Usenet results…' : unverifiedLabel(candidateCount(row))
    case 'not_checked':
      if (row.search === 'prowlarr' || row.fallback === 'prowlarr')
        return row.refreshing ? 'Searching Prowlarr…' : 'Usenet: not searched yet'
      return row.refreshing ? 'Checking Usenet sources…' : 'Usenet: not checked'
    case 'no_match':
      if (row.fallback === 'prowlarr')
        return row.refreshing ? 'Searching Prowlarr…' : 'Not on the hash indexers; Prowlarr not searched yet'
      return 'No Usenet match'
    case 'processing':
      return 'Usenet source processing'
    case 'incomplete':
      return 'Usenet source uncertain'
    case 'unsupported_hash':
      return 'Usenet unavailable'
    case 'not_configured':
      return 'Usenet not set up'
    case 'lookup_failed':
      return 'Usenet lookup failed'
  }
}

export function candidateChoosable(candidate: UsenetCandidate): boolean {
  return candidate.checked === true && !candidate.rejected && !candidate.unavailable
}

export interface CandidateFinding {
  text: string
  tone: 'plain' | 'quiet' | 'warn'
}

function namesMatched(candidate: UsenetCandidate): string {
  return candidate.files_expected > 0
    ? `${candidate.names_matched} of ${count(candidate.files_expected, 'episode file name')} match`
    : ''
}

export function candidateFinding(candidate: UsenetCandidate): CandidateFinding {
  if (candidate.rejected)
    return { text: 'Not this release: the files downloaded from this post did not match it', tone: 'warn' }
  if (candidate.unavailable) return { text: `Could not be checked: ${candidate.unavailable}`, tone: 'quiet' }
  if (!candidate.checked) return { text: 'Not checked yet', tone: 'quiet' }
  switch (candidate.proof) {
    case 'exact':
      return { text: 'Files match exactly', tone: 'plain' }
    case 'near_exact':
      return { text: 'Names and sizes match (near-exact)', tone: 'plain' }
    case 'probable':
      return { text: 'File sizes match an obfuscated post', tone: 'plain' }
    case 'size_only':
      return { text: 'Only the total size could be compared (packed or obfuscated post)', tone: 'plain' }
    case 'unverified': {
      const names = namesMatched(candidate)
      return { text: `Sizes differ from the listed release${names ? `; ${names}` : ''}`, tone: 'warn' }
    }
    case undefined:
      break
  }
  return {
    text: candidate.sizes_known
      ? `${candidate.files_matched} of ${count(candidate.files_expected, 'episode file')} match by name and size`
      : `${namesMatched(candidate) || 'No file name could be compared'}; the post lists no file sizes to compare`,
    tone: 'plain',
  }
}

export function candidateFacts(candidate: UsenetCandidate): string {
  return [
    candidate.indexer,
    candidate.size ? `~${formatBytes(candidate.size)}` : null,
    candidate.files ? count(candidate.files, 'file') : null,
    candidate.posted_at ? `posted ${displayDateTimeMinutes(candidate.posted_at)}` : null,
    candidate.info_url ? null : 'no indexer page available',
  ]
    .filter(Boolean)
    .join(' · ')
}

export function candidatesIntro(candidates: UsenetCandidate[], uploads = 1): string {
  if (uploads > 1)
    return `${candidatesIntro(candidates)} ${uploads} uploads of this release have no proven copy, and each needs its own NZB.`
  const one = candidates.length === 1
  if (candidates.some(candidateChoosable))
    return `Found but not proven. Check ${one ? 'it' : 'them'} on the indexer; if one is this release, you can still download it.`
  if (candidates.every(candidate => !candidate.checked && !candidate.rejected && !candidate.unavailable))
    return `Found by the search and not checked yet. ${one ? 'It' : 'A result'} can be chosen once its NZB was fetched and read.`
  return `Found but not proven. ${one ? 'It cannot' : 'None can'} be downloaded from here.`
}

export interface CandidateItem {
  candidate: UsenetCandidate
  facts: string
  finding: CandidateFinding
  choosable: boolean
  chosen: boolean
}

export interface UploadCandidates {
  source: string
  number: number
  list: CandidateItem[]
}

/** The uploads without a proven copy, each with its own results. The proven copy of one upload is no choice for another. */
export function uploadCandidates(
  row: UsenetAvailabilityResult,
  chosen: Readonly<Record<string, string>>,
): UploadCandidates[] {
  const proven = new Set(row.hashes.flatMap(hash => (hash.state === 'available' && hash.entry_id) || []))
  return row.hashes.flatMap((hash, index) => {
    if (hash.state === 'available') return []
    const list = (hash.candidates || []).map((candidate): CandidateItem => {
      const elsewhere = proven.has(candidate.entry_id)
      const choosable = candidateChoosable(candidate) && !elsewhere
      return {
        candidate,
        facts: candidateFacts(candidate),
        finding: elsewhere
          ? { text: 'This is the copy of another upload of this release', tone: 'quiet' }
          : candidateFinding(candidate),
        choosable,
        chosen: choosable && chosen[hash.hash] === candidate.entry_id,
      }
    })
    return [{ source: hash.hash, number: index + 1, list }]
  })
}

export function uploadChoice(uploads: readonly UploadCandidates[]): {
  nzbs: Record<string, string>
  waits: string | null
} {
  const nzbs: Record<string, string> = {}
  const waiting: UploadCandidates[] = []
  for (const upload of uploads) {
    const item = upload.list.find(each => each.chosen)
    if (item) nzbs[upload.source] = item.candidate.entry_id
    else waiting.push(upload)
  }
  const named = (list: UploadCandidates[]) => list.map(({ number }) => `upload ${number}`).join(' and ')
  const without = waiting.filter(({ list }) => !list.some(item => item.choosable))
  return {
    nzbs,
    waits: without.length
      ? `This release cannot be downloaded from here yet: there is no NZB to choose for ${named(without)}.`
      : waiting.length
        ? `Choose an NZB for ${named(waiting)}.`
        : null,
  }
}

export function candidateConfirmText(candidate: UsenetCandidate, group: string): string {
  switch (candidate.proof) {
    case 'probable':
      return `Its file sizes match what SeaDex lists for ${group}, but the post hides its file names, so they could not be compared.`
    case 'size_only':
      return `Only its total size could be compared with what SeaDex lists for ${group}: the post is packed or hides its file names.`
    case 'unverified': {
      const names = namesMatched(candidate)
      return `Its sizes differ from the files SeaDex lists for ${group}${names ? `; ${names}` : ''}.`
    }
    case 'exact':
    case 'near_exact':
    case undefined:
      break
  }
  return candidate.sizes_known
    ? `Only ${candidate.files_matched} of ${candidate.files_expected} episode files match what SeaDex lists for ${group}.`
    : `The post does not list file sizes, so only names could be compared: ${candidate.names_matched} of ${candidate.files_expected} episode file names match what SeaDex lists.`
}

export function verifyProgressText(checks: number): string {
  return `Checking ${count(checks, 'release')} on Usenet. One NZB is fetched for each, and the review continues when ${checks === 1 ? 'the check is' : 'the checks are'} done.`
}

export function fetchesLeftText(usage: ProwlarrIndexerUsage): string {
  if (usage.paused_seconds) return `${usage.indexer}: paused for about ${aboutWait(usage.paused_seconds)}`
  if (usage.fetches_left === null) return `${usage.indexer}: no limit`
  if (usage.fetches_left > 0) return `${usage.indexer}: ${usage.fetches_left} left`
  return `${usage.indexer}: none left${usage.next_fetch_seconds ? `, next in about ${aboutWait(usage.next_fetch_seconds)}` : ''}`
}

export function usageText(usage: readonly ProwlarrIndexerUsage[] | undefined): string | null {
  return usage?.length ? `NZB checks left today: ${usage.map(fetchesLeftText).join(' · ')}` : null
}

export function nearExactNote(preflight: DownloadPreflight | null): string | null {
  const units = (preflight?.units || []).filter(unit => unit.status === 'new' && unit.proof === 'near_exact').length
  if (!units) return null
  return `${units === 1 ? '1 NZB is a near-exact match' : `${units} NZBs are near-exact matches`}: every file name matches and the sizes fit, but the post does not state exact sizes.`
}

export interface SweepProgress {
  label: string
  checked: number
  total: number
  detail: string
}

export function sweepProgress(usenet: UsenetPrefetchProgress): SweepProgress {
  const search = usenet.search
  if (search && (usenet.total === 0 || usenet.checked >= usenet.total))
    return {
      label: 'Searching Usenet indexers',
      checked: search.checked,
      total: search.total,
      detail: `Searching Prowlarr for ${count(search.total, 'release')}. No NZB is fetched.`,
    }
  return {
    label: 'Matching Usenet sources',
    checked: usenet.checked,
    total: usenet.total,
    detail: `Checking ${usenet.total} releases against the Usenet indexers.${search ? ` A Prowlarr search of ${count(search.total, 'release')} follows.` : ''}`,
  }
}

export const PROWLARR_SEARCH_LIMIT = { max: 10_000, fallback: 100 }
export const PROWLARR_FETCH_LIMIT = { max: 1_000, fallback: 20 }

export function limitValue(text: string, max: number): number {
  const value = Math.floor(Number(text))
  return Number.isFinite(value) && value > 0 ? Math.min(value, max) : 0
}

export function expectedSearchesText(status: ProwlarrSearchStatus): string {
  if (status.usenet_indexers === 0) return 'Prowlarr reports no Usenet indexer, so there is nothing to search.'
  if (!status.eligible_sources) return 'No release in the current library needs a Prowlarr search.'
  if (!status.pending_sources)
    return `All ${count(status.eligible_sources, 'release')} of the current library that Prowlarr can look for have recent search results.`
  const searches = count(status.pending_sources, 'search', 'searches')
  const where =
    status.usenet_indexers === null
      ? 'on each Usenet indexer in Prowlarr'
      : status.usenet_indexers > 1
        ? `on each of your ${status.usenet_indexers} Usenet indexers, about ${status.pending_sources * status.usenet_indexers} in total`
        : 'on your Usenet indexer'
  return `For the current library: about ${searches} ${where}. ${count(status.pending_sources, 'release')} of ${status.eligible_sources} still ${status.pending_sources === 1 ? 'needs' : 'need'} a search.`
}

export function sweepSummaryLines(summary: UsenetSearchSummary): string[] {
  const lines = [
    `${count(summary.searched, 'release')} searched: ${summary.with_candidates} with results, ${summary.without_candidates} without.`,
  ]
  if (summary.failed) lines.push(`${count(summary.failed, 'search', 'searches')} failed and will be tried again.`)
  if (summary.deferred)
    lines.push(
      `${count(summary.deferred, 'release')} left for later, because an indexer reached its daily search limit.`,
    )
  if (summary.queries.length)
    lines.push(`Searches sent: ${summary.queries.map(entry => `${entry.indexer} ${entry.count}`).join(' · ')}`)
  return lines
}
