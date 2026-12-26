import type { IgnoreKind, PartOutcome, PartRecord, ResultItem, SeaDexPartListing } from '../../shared/contracts.js'

export function resultItem(fields: Partial<ResultItem>): ResultItem {
  return {
    library_key: `${fields.arr || ''}:${fields.group_id ?? fields.anilist_id ?? fields.title ?? fields.key ?? ''}`,
    key: '',
    group_id: null,
    arr: '',
    title: '',
    season: null,
    status: 'missing',
    have: [],
    local_size: 0,
    best_group: null,
    best_size: 0,
    releases: [],
    url: null,
    notes: null,
    image: null,
    banner: null,
    anilist_id: null,
    arr_url: null,
    ...fields,
  }
}

/** As 3.6.3 or earlier saved it, without what only the next scan reads. */
export const withoutComparedFields = (result: ResultItem): ResultItem => ({
  ...result,
  ...(result.parts
    ? { parts: result.parts.map(({ seadex_listing: _listing, sonarr_episodes: _episodes, ...part }) => part) }
    : {}),
})

export interface PartFixture {
  key?: string
  outcome?: PartOutcome
  url?: string
  settled?: boolean
  ignored?: boolean
  ignoreKind?: IgnoreKind
  localSize?: number
  notes?: string
  seadexListing?: SeaDexPartListing
  holders?: string[]
  partialHolders?: string[]
  uncoveredEpisodes?: number[]
  sonarrEpisodes?: number[]
  anilistId?: number
}

export type SeasonFields = Omit<Partial<ResultItem>, 'parts'> & { parts?: PartFixture[] }

export function partRecord(part: PartFixture = {}, seasonSize?: number): PartRecord {
  const size = part.localSize ?? (part.key ? undefined : seasonSize)
  return {
    label: part.key ?? '',
    anilist_id: part.anilistId ?? null,
    ...(part.url ? { url: part.url } : {}),
    outcome: part.outcome ?? 'listed',
    settled: part.settled ?? false,
    holders: part.holders ?? [],
    partial_holders: part.partialHolders ?? part.holders ?? [],
    ...(part.uncoveredEpisodes ? { uncovered_episodes: part.uncoveredEpisodes } : {}),
    ...(part.sonarrEpisodes ? { sonarr_episodes: part.sonarrEpisodes } : {}),
    ...(size === undefined ? {} : { local_size: size }),
    ...(part.notes ? { notes: part.notes } : {}),
    ...(part.seadexListing ? { seadex_listing: part.seadexListing } : {}),
    ignored: part.ignored ?? false,
    ...(part.ignored && part.ignoreKind ? { ignore_kind: part.ignoreKind } : {}),
  }
}

export function seasonResult({ parts, ...fields }: SeasonFields): ResultItem {
  const result = resultItem({ anilist_id: 1, status: 'upgrade', ...fields })
  const tagged = [...new Set(result.releases.map(release => release.part || ''))].sort((left, right) =>
    left.localeCompare(right, undefined, { numeric: true }),
  )
  const fixtures: PartFixture[] = parts ?? (tagged.length ? tagged.map(key => ({ key })) : [{}])
  const records = fixtures.map(part => partRecord(part, result.local_size))
  return {
    ...result,
    have: fields.have ?? [...new Set(records.flatMap(part => part.partial_holders))],
    parts: records,
  }
}
