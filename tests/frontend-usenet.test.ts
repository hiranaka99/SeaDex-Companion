import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ProwlarrSearchStatus, Release, UsenetSearchSummary } from '../shared/contracts.js'
import type { DownloadPreflight, PlannedUnit } from '../shared/download-contracts.js'
import type {
  UsenetAvailabilityResult,
  UsenetCandidate,
  UsenetHashAvailability,
  UsenetUnitState,
} from '../shared/usenet-contracts.js'
import { serviceOfField } from '../frontend/src/config-services.js'
import { browserSendRoutes } from '../frontend/src/send-routes.js'
import type { Config } from '../frontend/src/types.js'
import { DEFAULT_CONFIG, publicConfig } from '../server/config.js'
import {
  candidateChoosable,
  candidateConfirmText,
  candidateFacts,
  candidateFinding,
  candidatesIntro,
  checkBlockedReason,
  describeUsenet,
  expectedSearchesText,
  fetchesLeftText,
  limitValue,
  nearExactNote,
  proofLabel,
  reviewStatusLabel,
  sweepProgress,
  sweepSummaryLines,
  usageText,
  verifyProgressText,
} from '../frontend/src/usenet-review.js'

const LIMIT = 'Daily NZB check limit reached for Geek. Next check at 2026-11-27 14:00.'

const row = (
  key: string,
  aggregate: UsenetUnitState,
  changes: Partial<UsenetAvailabilityResult> = {},
  hash: Partial<UsenetHashAvailability> = {},
): UsenetAvailabilityResult => ({
  key,
  release: 0,
  identity: `identity:${key}`,
  hashes: [{ hash: 'files:' + 'a'.repeat(40), state: aggregate, provider: 'prowlarr', ...hash }],
  aggregate,
  checked_at: '',
  stale: false,
  refreshing: false,
  ...changes,
})

const candidate = (changes: Partial<UsenetCandidate> = {}): UsenetCandidate => ({
  entry_id: '7-abcdef',
  title: '[Group] Show (BD 1080p)',
  indexer: 'Geek',
  size: 2 * 1024 ** 3,
  info_url: 'https://indexer.invalid/details/1',
  files_matched: 0,
  names_matched: 0,
  files_expected: 12,
  sizes_known: false,
  checked: true,
  ...changes,
})

test('an unverified row says how many results wait and offers the check', () => {
  const unverified = row('show', 'unverified', { search: 'prowlarr' }, { candidate_count: 3 })
  const info = describeUsenet(unverified, true)!
  assert.equal(info.label, 'Possible copy on Usenet: 3 results, not checked yet')
  assert.equal(info.action, 'check')
  assert.equal(info.usable, false, 'An unchecked result is never offered as a download')
  assert.match(info.detail, /Check now fetches the best one/)
  assert.equal(
    describeUsenet(row('show', 'unverified', { search: 'prowlarr' }, { candidate_count: 1 }), true)!.label,
    'Possible copy on Usenet: 1 result, not checked yet',
  )
  assert.equal(
    describeUsenet({ ...unverified, refreshing: true }, true)!.label,
    'Checking Usenet results…',
    'A running check is named instead of the count',
  )
  assert.equal(reviewStatusLabel(unverified), 'Possible copy on Usenet: 3 results, not checked yet')
  assert.equal(describeUsenet(unverified, false)!.label, 'Usenet needs SABnzbd', 'Without SABnzbd nothing is offered')
})

test('the fetch-limit reason is shown as the server words it', () => {
  const limited = row('show', 'unverified', { search: 'prowlarr' }, { candidate_count: 2, error: LIMIT })
  assert.equal(checkBlockedReason(limited), LIMIT)
  assert.equal(describeUsenet(limited, true)!.detail, LIMIT)
  assert.equal(describeUsenet(limited, true)!.action, 'check')
  assert.equal(checkBlockedReason(row('show', 'unverified', { search: 'prowlarr' })), null)
  assert.equal(
    checkBlockedReason(row('show', 'no_match', { search: 'prowlarr' }, { error: 'Prowlarr found 2 possible NZBs.' })),
    null,
    'Only a check that could not run is a blocked check',
  )
})

test('an available Prowlarr copy is labelled by how it was proven', () => {
  const exact = row('show', 'available', { search: 'prowlarr' }, { proof: 'exact', total_bytes: 1024 ** 3 })
  const near = row('show', 'available', { search: 'prowlarr' }, { proof: 'near_exact' })
  assert.equal(describeUsenet(exact, true)!.label, 'On Usenet through Prowlarr: files match exactly · ~1.0 GB')
  assert.equal(describeUsenet(exact, true)!.usable, true)
  assert.equal(describeUsenet(near, true)!.label, 'On Usenet through Prowlarr: names and sizes match (near-exact)')
  assert.match(describeUsenet(near, true)!.detail, /whole upload/)
  assert.equal(reviewStatusLabel(exact), 'On Usenet through Prowlarr: files match exactly')
  assert.equal(reviewStatusLabel(near), 'On Usenet through Prowlarr: names and sizes match (near-exact)')
  assert.equal(
    reviewStatusLabel(exact, 'near_exact'),
    'On Usenet through Prowlarr: names and sizes match (near-exact)',
    'The proof of the planned NZB wins over the availability row',
  )
  assert.equal(proofLabel(undefined), 'Usenet copy found through Prowlarr')
  const hashLinked = row('show', 'available', {}, { provider: 'animetosho' })
  assert.equal(reviewStatusLabel(hashLinked), 'Usenet source found', 'A hash-linked NZB has no proof level')
  assert.equal(describeUsenet(hashLinked, true)!.label, 'Usenet source found on AnimeTosho')
})

test('review rows name a search that has not run yet', () => {
  assert.equal(reviewStatusLabel(row('show', 'not_checked', { search: 'prowlarr' })), 'Usenet: not searched yet')
  assert.equal(
    reviewStatusLabel(row('show', 'not_checked', { search: 'prowlarr', refreshing: true })),
    'Searching Prowlarr…',
  )
  assert.equal(
    reviewStatusLabel(row('show', 'no_match', { fallback: 'prowlarr' }, { provider: undefined })),
    'Not on the hash indexers; Prowlarr not searched yet',
  )
  assert.equal(reviewStatusLabel(row('show', 'no_match', { search: 'prowlarr' })), 'No Usenet match')
  assert.equal(reviewStatusLabel(row('show', 'not_checked', {}, { provider: undefined })), 'Usenet: not checked')
})

test('search candidates are worded by proof level, and only a checked one can be chosen', () => {
  assert.deepEqual(candidateFinding(candidate({ proof: 'probable' })), {
    text: 'File sizes match an obfuscated post',
    tone: 'plain',
  })
  assert.deepEqual(candidateFinding(candidate({ proof: 'size_only' })), {
    text: 'Only the total size could be compared (packed or obfuscated post)',
    tone: 'plain',
  })
  const differs = candidateFinding(candidate({ proof: 'unverified', names_matched: 3 }))
  assert.equal(differs.tone, 'warn', 'Differing sizes are a warning')
  assert.equal(differs.text, 'Sizes differ from the listed release; 3 of 12 episode file names match')
  assert.ok(candidateChoosable(candidate({ proof: 'probable' })))
  assert.ok(candidateChoosable(candidate({ proof: 'unverified' })), 'The person may still choose it after the warning')

  const unchecked = candidate({ checked: false })
  assert.deepEqual(candidateFinding(unchecked), { text: 'Not checked yet', tone: 'quiet' })
  assert.equal(candidateChoosable(unchecked), false, 'A search result nobody opened cannot be sent')

  const rejected = candidate({ proof: 'near_exact', rejected: true })
  assert.deepEqual(candidateFinding(rejected), {
    text: 'Not this release: the files downloaded from this post did not match it',
    tone: 'warn',
  })
  assert.equal(candidateChoosable(rejected), false)

  const unavailable = candidate({ checked: false, unavailable: 'Geek refused the download.' })
  assert.equal(candidateFinding(unavailable).text, 'Could not be checked: Geek refused the download.')
  assert.equal(candidateChoosable(unavailable), false)

  assert.equal(
    candidateFinding(candidate({ sizes_known: true, files_matched: 11 })).text,
    '11 of 12 episode files match by name and size',
    'A checked candidate without a proof level keeps its counts',
  )
  assert.match(candidatesIntro([candidate({ proof: 'probable' }), unchecked]), /you can still download it/)
  assert.match(candidatesIntro([unchecked]), /not checked yet/)
  assert.match(candidatesIntro([rejected, unavailable]), /None can be downloaded from here/)
})

test('candidate facts and the confirmation never carry a download reference', () => {
  const facts = candidateFacts(candidate({ files: 14, info_url: undefined }))
  assert.equal(facts, 'Geek · ~2.0 GB · 14 files · no indexer page available')
  assert.match(
    candidateConfirmText(candidate({ proof: 'probable' }), 'Group'),
    /file sizes match what SeaDex lists for Group/,
  )
  assert.match(
    candidateConfirmText(candidate({ proof: 'size_only' }), 'Group'),
    /Only its total size could be compared/,
  )
  assert.match(
    candidateConfirmText(candidate({ proof: 'unverified' }), 'Group'),
    /sizes differ from the files SeaDex lists/,
  )
})

const release = (changes: Partial<Release> = {}): Release => ({
  kind: 'best',
  releaseGroup: 'Group A',
  tracker: 'Nyaa',
  quality: '1080p',
  tags: [],
  size: 1000,
  info_hashes: ['a'.repeat(40)],
  torrent_available: true,
  ...changes,
})
const privateRelease = release({
  tracker: 'AB',
  info_hashes: [],
  torrent_available: false,
  private_sources: [{ id: 'files:' + 'b'.repeat(40), files: [{ name: '01.mkv', length: 500 }] }],
})
const USENET_CONFIG: Config = publicConfig({
  ...DEFAULT_CONFIG,
  download_mode: 'choose',
  sabnzbd_url: 'http://sab.test',
  sabnzbd_key: 'key',
})
const PROWLARR_CONFIG = publicConfig({
  ...DEFAULT_CONFIG,
  prowlarr_enabled: true,
  prowlarr_url: 'http://prowlarr.test',
  prowlarr_key: 'key',
})
test('bulk review searches Usenet only for releases the server may look up there', () => {
  const searched = (config: Config, release: Release) => browserSendRoutes(config).usenetSearchable(release)
  assert.equal(searched(USENET_CONFIG, release()), true, 'a public hash with a hash indexer enabled')
  const noIndexer = { ...USENET_CONFIG, animetosho_enabled: false, amenzb_enabled: false }
  assert.equal(searched(noIndexer, release()), false, 'a public hash with no hash indexer enabled')
  const usenetProwlarr: Config = {
    ...USENET_CONFIG,
    prowlarr_enabled: true,
    prowlarr_url: PROWLARR_CONFIG.prowlarr_url,
    prowlarr_key_configured: true,
    prowlarr_coverage: { trackers: [], usenet: true },
  }
  assert.equal(searched(usenetProwlarr, privateRelease), true, 'Prowlarr has a Usenet indexer')
  assert.equal(
    searched({ ...usenetProwlarr, prowlarr_coverage: { trackers: [], usenet: false } }, privateRelease),
    false,
  )
  assert.equal(searched({ ...usenetProwlarr, sabnzbd_url: '' }, privateRelease), false, 'no SABnzbd')
  assert.equal(searched({ ...USENET_CONFIG, download_mode: 'torrent_only' }, release()), false)
})

test('the review says what is being checked and what each indexer still allows', () => {
  assert.equal(
    verifyProgressText(1),
    'Checking 1 release on Usenet. One NZB is fetched for each, and the review continues when the check is done.',
  )
  assert.match(verifyProgressText(4), /^Checking 4 releases on Usenet\..*when the checks are done\.$/)
  assert.equal(fetchesLeftText({ indexer: 'Geek', fetches_left: 17 }), 'Geek: 17 left')
  assert.equal(fetchesLeftText({ indexer: 'Slug', fetches_left: null }), 'Slug: no limit')
  assert.equal(
    fetchesLeftText({ indexer: 'Dog', fetches_left: 0, next_fetch_seconds: 3 * 3600 }),
    'Dog: none left, next in about 3 h',
  )
  assert.equal(fetchesLeftText({ indexer: 'Dog', fetches_left: 0 }), 'Dog: none left')
  assert.equal(fetchesLeftText({ indexer: 'Cat', fetches_left: 5, paused_seconds: 300 }), 'Cat: paused for about 5 min')
  assert.equal(
    usageText([
      { indexer: 'Geek', fetches_left: 17 },
      { indexer: 'Slug', fetches_left: null },
    ]),
    'NZB checks left today: Geek: 17 left · Slug: no limit',
  )
  assert.equal(usageText([]), null)
  assert.equal(usageText(undefined), null)
})

const unit = (changes: Partial<PlannedUnit>): PlannedUnit => ({
  unit_id: 'usenet:files:a:anime',
  protocol: 'usenet',
  client: 'sabnzbd',
  source_hash: 'files:a',
  category: 'anime',
  status: 'new',
  whole_source: true,
  scope_expanded: false,
  size_bytes: 100,
  approximate: true,
  labels: ['Group'],
  selections: [{ key: 'show', release: 0 }],
  ...changes,
})

test('a plan that sends near-exact NZBs says so', () => {
  const preflight = {
    units: [
      unit({ provider: 'prowlarr', proof: 'near_exact' }),
      unit({ provider: 'prowlarr', proof: 'exact', selections: [{ key: 'exact', release: 1 }] }),
      unit({ provider: 'animetosho', selections: [{ key: 'hash', release: 0 }] }),
      unit({ provider: 'prowlarr', proof: 'near_exact', status: 'existing', selections: [{ key: 'old', release: 0 }] }),
    ],
  } as DownloadPreflight
  assert.equal(
    nearExactNote(preflight),
    '1 NZB is a near-exact match: every file name matches and the sizes fit, but the post does not state exact sizes.',
    'Only NZBs the batch would send are counted',
  )
  assert.equal(nearExactNote({ units: [unit({ provider: 'prowlarr', proof: 'exact' })] } as DownloadPreflight), null)
  assert.equal(nearExactNote(null), null)
})

test('the sidebar shows the search sweep once the hash lookups are done', () => {
  assert.deepEqual(sweepProgress({ running: true, checked: 3, total: 40 }), {
    label: 'Matching Usenet sources',
    checked: 3,
    total: 40,
    detail: 'Checking 40 releases against the Usenet indexers.',
  })
  assert.deepEqual(sweepProgress({ running: true, checked: 40, total: 40, search: { checked: 5, total: 12 } }), {
    label: 'Searching Usenet indexers',
    checked: 5,
    total: 12,
    detail: 'Searching Prowlarr for 12 releases. No NZB is fetched.',
  })
  assert.equal(
    sweepProgress({ running: true, checked: 0, total: 0, search: { checked: 0, total: 1 } }).label,
    'Searching Usenet indexers',
    'A library without hash lookups goes straight to the search',
  )
  assert.equal(
    sweepProgress({ running: true, checked: 3, total: 40, search: { checked: 0, total: 12 } }).detail,
    'Checking 40 releases against the Usenet indexers. A Prowlarr search of 12 releases follows.',
  )
})

test('the Prowlarr settings say what a background search costs and what the latest one found', () => {
  const status = (changes: Partial<ProwlarrSearchStatus>): ProwlarrSearchStatus => ({
    eligible_sources: 123,
    pending_sources: 40,
    usenet_indexers: 3,
    ...changes,
  })
  assert.equal(
    expectedSearchesText(status({})),
    'For the current library: about 40 searches on each of your 3 Usenet indexers, about 120 in total. 40 releases of 123 still need a search.',
  )
  assert.equal(
    expectedSearchesText(status({ pending_sources: 1, usenet_indexers: 1 })),
    'For the current library: about 1 search on your Usenet indexer. 1 release of 123 still needs a search.',
  )
  assert.equal(
    expectedSearchesText(status({ pending_sources: 0 })),
    'All 123 releases of the current library that Prowlarr can look for have recent search results.',
  )
  assert.equal(
    expectedSearchesText(status({ usenet_indexers: 0 })),
    'Prowlarr reports no Usenet indexer, so there is nothing to search.',
  )
  assert.equal(
    expectedSearchesText(status({ usenet_indexers: null })),
    'For the current library: about 40 searches on each Usenet indexer in Prowlarr. 40 releases of 123 still need a search.',
    'a list that was not read yet is not a Prowlarr without indexers',
  )
  assert.equal(
    expectedSearchesText(status({ eligible_sources: 0, pending_sources: 0 })),
    'No release in the current library needs a Prowlarr search.',
  )

  const summary: UsenetSearchSummary = {
    finished_at: '2026-11-26T10:00:00.000Z',
    searched: 120,
    with_candidates: 80,
    without_candidates: 38,
    failed: 2,
    deferred: 3,
    queries: [
      { indexer: 'Geek', count: 135 },
      { indexer: 'Slug', count: 131 },
    ],
  }
  assert.deepEqual(sweepSummaryLines(summary), [
    '120 releases searched: 80 with results, 38 without.',
    '2 searches failed and will be tried again.',
    '3 releases left for later, because an indexer reached its daily search limit.',
    'Searches sent: Geek 135 · Slug 131',
  ])
  assert.deepEqual(sweepSummaryLines({ ...summary, searched: 1, failed: 0, deferred: 0, queries: [] }), [
    '1 release searched: 80 with results, 38 without.',
  ])
})

test('limits are whole numbers within their range, and the limits keep the Prowlarr connection test', () => {
  assert.equal(limitValue('100', 10_000), 100)
  assert.equal(limitValue('20.9', 1_000), 20)
  assert.equal(limitValue('', 1_000), 0, 'An emptied field means no limit')
  assert.equal(limitValue('-5', 1_000), 0)
  assert.equal(limitValue('nonsense', 1_000), 0)
  assert.equal(limitValue('5000', 1_000), 1_000)
  assert.equal(serviceOfField('prowlarr_url'), 'prowlarr')
  assert.equal(serviceOfField('prowlarr_key'), 'prowlarr')
  for (const name of ['prowlarr_background_search', 'prowlarr_search_limit', 'prowlarr_fetch_limit'])
    assert.equal(serviceOfField(name), undefined, `${name} does not change how Prowlarr is reached`)
})

test('a release sent as two NZBs is labelled with the size of both', () => {
  const half = (id: string, size?: number): UsenetHashAvailability => ({
    hash: `files:${id.repeat(40)}`,
    state: 'available',
    provider: 'prowlarr',
    proof: 'exact',
    total_bytes: size,
  })
  const merged = (size?: number) =>
    row('show', 'available', { search: 'prowlarr', hashes: [half('a', 1024 ** 3), half('b', size)] })
  assert.equal(
    describeUsenet(merged(2 * 1024 ** 3), true)!.label,
    'On Usenet through Prowlarr: files match exactly · ~3.0 GB',
  )
  assert.equal(
    describeUsenet(merged(), true)!.label,
    'On Usenet through Prowlarr: files match exactly',
    'the size of one NZB is not given as that of both',
  )
})

test('a failed lookup names the indexers that failed, also when Prowlarr was searched for another torrent', () => {
  const failed = (provider: 'animetosho' | 'prowlarr'): UsenetHashAvailability => ({
    hash: 'b'.repeat(40),
    state: 'lookup_failed',
    provider,
    providers_failed: [provider],
    error: `${provider} did not answer`,
  })
  const searched: UsenetHashAvailability = { hash: 'a'.repeat(40), state: 'no_match', provider: 'prowlarr' }
  const described = (...hashes: UsenetHashAvailability[]) => {
    const { label, detail } = describeUsenet(row('show', 'lookup_failed', { search: 'prowlarr', hashes }), true)!
    return [label, detail]
  }
  assert.deepEqual(described(searched, failed('animetosho')), [
    'Usenet lookup failed',
    'AnimeTosho could not be reached. Retry in a moment.',
  ])
  assert.deepEqual(described(failed('prowlarr'), failed('animetosho')), [
    'Usenet lookup failed',
    'Prowlarr and AnimeTosho could not be reached. Retry in a moment.',
  ])
  assert.deepEqual(described(searched, failed('prowlarr')), [
    'Prowlarr search failed',
    'prowlarr did not answer. Search again in a moment.',
  ])
})
