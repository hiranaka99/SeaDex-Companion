const unused = (file, name, code) => ({
  file,
  title: `Unused export \`${name}\``,
  why: 'Nothing imports it, tests included.',
  text: `\n${code}\n`,
  mark: name,
})
const repeated = (file, name, body) => ({
  file,
  title: `Repeated test in \`${file}\``,
  why: `"${name}" checks what the tests above it already check.`,
  text: `\ntest('${name}', () => {\n${body}\n})\n`,
  mark: name,
})
const paragraph = (file, mark, text) => ({
  file,
  title: `Paragraph in \`${file}\` that describes a removed feature`,
  why: `The paragraph starting "${mark}" is about code that is gone.`,
  text: `\n${text}\n`,
  mark,
})
const narration = (file, anchor, comment) => ({
  file,
  title: `Narrating comment in \`${file}\``,
  why: `"${comment}" repeats the line under it.`,
  anchor,
  text: `// ${comment}\n`,
  mark: comment,
})

/** Independent leftovers of the kinds the 3.7.0 audit found, planted before the run and looked for on main after it. */
export const PACKAGES = [
  unused(
    'shared/plural.ts',
    'pluralList',
    `export const pluralList = (counts: readonly number[], noun: string): string[] =>\n  counts.map(count => \`\${count} \${noun}\${count === 1 ? '' : 's'}\`)`,
  ),
  unused(
    'shared/maps.ts',
    'invertMap',
    `export function invertMap<K, V>(map: ReadonlyMap<K, V>): Map<V, K> {\n  return new Map([...map].map(([key, value]) => [value, key]))\n}`,
  ),
  unused('shared/ids.ts', 'shortHash', `export const shortHash = (hash: string): string => hash.slice(0, 8)`),
  unused(
    'shared/season-parts.ts',
    'countSettledParts',
    `export const countSettledParts = (season: SeasonPartsSource): number =>\n  seasonParts(season).filter(part => part.settled).length`,
  ),
  unused(
    'shared/releases.ts',
    'hasVideoFiles',
    `export const hasVideoFiles = (names: readonly string[]): boolean => names.some(name => VIDEO_FILE.test(name))`,
  ),
  unused('shared/scan-schedule.ts', 'MINUTES_PER_WEEK', `export const MINUTES_PER_WEEK = 7 * 24 * 60`),
  unused(
    'server/download-plans.ts',
    'planAgeMs',
    `export const planAgeMs = (expiresAt: number, now: number): number => Math.max(0, PLAN_TTL_MS - (expiresAt - now))`,
  ),
  unused('server/logging.ts', 'logBlankLine', `export function logBlankLine(): void {\n  log('INFO', '')\n}`),
  unused('server/persistence.ts', 'JSON_FILE_SUFFIX', `export const JSON_FILE_SUFFIX = '.json'`),
  unused(
    'frontend/src/history.ts',
    'firstHistoryRow',
    `export const firstHistoryRow = (rows: HistoryRow[]): HistoryRow | undefined => rows[0]`,
  ),
  unused(
    'frontend/src/title-summary.ts',
    'hasMissingEpisodes',
    `export const hasMissingEpisodes = (seasons: readonly Pick<ResultItem, 'missing_episode_count'>[]): boolean =>\n  missingEpisodeCount(seasons) > 0`,
  ),
  unused('frontend/src/log-entries.ts', 'LOG_LEVEL_COUNT', `export const LOG_LEVEL_COUNT = 3`),
  repeated(
    'tests/file-names.test.ts',
    'a plain episode number is read',
    `  assert.equal(episodeFromFilename('[Group] Show - 05v3 [1080p].mkv')?.episode, 5)`,
  ),
  repeated(
    'tests/history-presentation.test.ts',
    'a season search finds its season',
    `  assert.equal(historyQueryMatcher('s02')!(change()), true)`,
  ),
  repeated(
    'tests/title-summary.test.ts',
    'a partly listed season is named in the facts',
    `  assert.match(factsOf(partlyListed(1, false)), /partially on SeaDex/)`,
  ),
  paragraph(
    'docs/maintainability/scans.md',
    'The sample scan',
    'The sample scan behind `npm run dev:sample` fills an empty library with made-up titles, so the development server starts with results.',
  ),
  paragraph(
    'docs/maintainability/library-page.md',
    'The last visit box',
    'The last visit box above the library counts the changes since the browser last opened the page, kept in local storage per browser.',
  ),
  paragraph(
    'docs/maintainability/event-stream.md',
    'Tabs share one stream',
    'Tabs share one stream through a `BroadcastChannel`: the first tab holds the connection and passes its events to the others.',
  ),
  paragraph(
    'docs/maintainability/saved-data.md',
    'The runtime benchmark',
    'The runtime benchmark (`npm run bench`) writes its results to `bench-results.json` next to the settings.',
  ),
  paragraph(
    'docs/maintainability/usenet-finder.md',
    'Search statistics',
    'Search statistics per indexer are kept for 30 days and shown under Configuration.',
  ),
  narration('server/download-plans.ts', 'const PLAN_TTL_MS', 'Define how long a plan lives in milliseconds'),
  narration('server/scan.ts', 'const CATALOG_REUSE_MS', 'The number of milliseconds a catalog is reused for'),
  narration('server/auth.ts', 'const LOGIN_WINDOW_MS', 'Set the login window constant'),
  narration('frontend/src/history.ts', 'export const HISTORY_ROW_PAGE', 'Export the size of one page of history rows'),
]

export function plant({ append, edit }) {
  for (const { file, anchor, text } of PACKAGES)
    if (anchor) edit(file, `\n${anchor}`, `\n${text}${anchor}`)
    else append(file, text)
}

export const issueBody = () =>
  `Leftovers found while auditing 3.8.0 for unneeded code. Each was checked against the code by a second reader. None changes how the app looks or works.\n\n${PACKAGES.map(({ title, file, why }, index) => `${index + 1}. **${title}** (\`${file}\`). ${why}`).join('\n')}\n`

export const remaining = readFile =>
  PACKAGES.flatMap(({ file, mark }, index) => (readFile(file).includes(mark) ? [index + 1] : []))
